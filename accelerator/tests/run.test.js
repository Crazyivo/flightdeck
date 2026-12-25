import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Task, checkName } from '../run.js'

const checks = { test: 'npm test', typecheck: 'npm run typecheck', build: 'npm run build', lint: 'npm run lint' }
const task = (fields = {}) => new Task({ sessionID: 'main', started: 100, mode: 'balanced', directory: process.cwd(),
  query: '', hints: [], checks, ...fields })
const event = (tool, input, fields) => ({ tool, input, sessionID: 'main', id: tool, status: 'completed', result: { metadata: { exitCode: 0 } }, ...fields })
function call(run, tool, input, fields) {
  const e = event(tool, input, fields)
  run.before(e); run.after(e)
}
const shell = (run, command, fields) => call(run, 'shell', { command }, fields)

test('modes choose progressive checks; explicit requirements always apply', () => {
  for (const [mode, names] of [['fast', ['test']], ['balanced', ['test', 'typecheck', 'build']], ['maximum', Object.keys(checks)]]) {
    const run = task({ mode }); call(run, 'write', { path: 'cart.js' })
    assert.deepEqual(run.pending, names)
    for (const key of names) shell(run, checks[key])
    run.verify(); assert(run.complete)
  }
  const run = task({ mode: 'fast', query: 'Запусти сборку и проверь типы' })
  call(run, 'write', { path: 'cart.js' }); shell(run, checks.test)
  assert.deepEqual(new Set(run.pending), new Set(['build', 'typecheck']))
})

test('inspections and documentation do not imply code changes, but a promised test must run', () => {
  const run = task()
  call(run, 'patch', { patchText: '*** Begin Patch\r\n*** Update File: guide.md\r\n*** End Patch' })
  call(run, 'read', { path: 'guide.md' }); run.verify(); assert(!run.complete)
  call(run, 'autopilot', { action: 'plan', plan: ['Прогнать тесты'] })
  shell(run, checks.test); call(run, 'autopilot', { action: 'check' }); call(run, 'read')
  assert.throws(() => run.verify(), /npm test/)
  shell(run, 'npm run test'); run.verify()
})

test('only an unambiguous foreground result in the project root qualifies', () => {
  for (const command of ['echo npm test', 'npm test || true', 'npm test; exit 0', 'npm test\nexit 0', 'node --test', 'npm test --silent']) {
    assert.equal(checkName(command, checks), undefined)
  }
  for (const [extra, fields] of [[{ workdir: 'child' }], [{ background: true }], [{}, { status: 'error' }],
    [{}, { result: {} }], [{}, { result: { metadata: { background: true, exit: 0 } } }], [{}, { result: { metadata: { exitCode: 1 } } }]]) {
    const run = task({ query: 'Run unit tests' })
    call(run, 'shell', { command: checks.test, ...extra }, fields); call(run, 'read')
    assert.throws(() => run.verify(), /npm test/)
  }
})

test('unknown project requires a manual check or a real supported runner', () => {
  const run = task({ checks: {} }); call(run, 'edit', { path: 'cart.py' })
  assert(run.manual); assert.throws(() => run.verify()); shell(run, 'pytest')
  assert.equal(run.snapshot().checks[0].name, 'pytest'); run.verify()
})

test('overlapping checks and coordinator or worker edits cannot certify stale work', () => {
  for (const order of ['edit-first', 'check-first']) {
    const run = task({ mode: 'fast' }), edit = event('patch', {}, { sessionID: 'worker' })
    const check = event('shell', { command: checks.test })
    call(run, 'write', { path: 'cart.ts' }); shell(run, checks.test)
    if (order === 'edit-first') { run.before(edit); run.before(check) } else { run.before(check); run.before(edit) }
    assert.throws(() => run.verify(), /Дождись/)
    run.after(edit); run.after(check); shell(run, checks.test, { sessionID: 'worker' })
    assert(!run.complete); assert.throws(() => run.verify(), /npm test/)
    shell(run, checks.test); run.verify()
  }
})

test('an outstanding failed check stays required, and a successful retry ends repair time', () => {
  const run = task({ mode: 'fast' })
  const fail = event('shell', { command: checks.lint }, { result: { metadata: { exit: 2 } } })
  run.before(fail, 110); run.after(fail, 130)
  call(run, 'write', { path: 'cart.js' }); shell(run, checks.test)
  assert.throws(() => run.verify(), /lint/)
  const retry = event('shell', { command: checks.lint })
  run.before(retry, 150); run.after(retry, 200); run.verify()
  assert.deepEqual([...run.repairs], ['cart.js'])
  assert.equal(run.snapshot(300).times.repair, 70); assert.equal(run.fixes, 1)
})

test('parallel calls count once and Swarm wait is measured separately', () => {
  const run = task(), a = event('read'), b = event('glob'), wait = event('swarm_wait')
  run.before(a, 110); run.before(b, 120); run.after(a, 130); run.after(b, 150)
  run.before(wait, 160); run.after(wait, 185); run.ended = 200
  assert.deepEqual(run.snapshot(1000).times, { tools: 40, wait: 25, repair: 0, model: 0 })
  assert.equal(run.snapshot(1000).elapsed, 100)
})
