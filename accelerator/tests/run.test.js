import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Task, checkName, modes } from '../run.js'

const checks = { test: 'npm test', typecheck: 'npm run typecheck', build: 'npm run build', lint: 'npm run lint' }
const task = (fields = {}) => new Task({ sessionID: 'main', started: 100, mode: 'balanced', directory: process.cwd(),
  query: '', hints: [], checks, ...fields })
const event = (tool, input, fields) => ({ tool, input, sessionID: 'main', id: tool, status: 'completed', result: { metadata: { exitCode: 0 } }, ...fields })
function call(run, tool, input, fields) {
  const e = event(tool, input, fields)
  run.before(e); run.after(e)
}
const shell = (run, command, fields) => call(run, 'shell', { command }, fields)

test('Swarm capacity varies independently of path budgets and recovers after pressure', () => {
  for (const [mode, parallel, hints] of [['fast', 3, 3], ['balanced', 5, 6], ['maximum', 8, 10]]) {
    const run = task({ mode, swarm: true })
    assert.equal(modes[mode].hints, hints)
    assert.equal(run.snapshot().parallel, parallel)
    for (const reason of ['quiet', 'game', 'cpu', 'memory']) {
      run.pressure = reason
      assert.equal(run.parallel, 1)
      run.pressure = ''
      assert.equal(run.parallel, parallel)
    }
  }
})

test('only confirmed resume restores source inspection and invalidates checks made before continuation', () => {
  const run = task({ mode: 'maximum', query: 'Run tests' })
  const result = { metadata: { swarmResumeFiles: ['cart.js', '../outside.js', '.env', 'readme.md', 'cart.js'] } }
  shell(run, checks.test)
  call(run, 'swarm', { action: 'status' }, { result })
  call(run, 'swarm', { action: 'resume' }, { result, status: 'error' })
  assert(!run.changed); assert(run.passed.has('test'))
  call(run, 'swarm', { action: 'resume' }, { result })
  assert(run.needsReview); assert.equal(run.reviewFiles.size, 1); assert(!run.reviewedBy('reviewer'))
  assert.deepEqual(run.pending, Object.keys(checks))
  call(run, 'swarm', { action: 'review' })
  call(run, 'read', { path: 'cart.js' }, { sessionID: 'reviewer' })
  assert(run.reviewedBy('reviewer'))
})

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
    assert.throws(() => run.verify(), /npm test|недоступна/)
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

test('ordinary filenames, explanations and user prohibitions do not become required checks', () => {
  for (const query of ['Build a cart', 'read spec.test.js', 'Открой pytest.ini', 'Как запустить тесты?', 'Explain npm test',
    'do not run npm test', 'Тесты не запускай', 'не надо запускать тесты', 'skip tests', 'Без тестов']) {
    assert.deepEqual(task({ query }).pending, [], query)
  }
  for (const query of ['Тесты не запускай, проверь типы', 'Не запускай `npm test`, но проверь типы',
    'Skip tests but run typecheck', 'Do not run tests and run typecheck']) {
    const run = task({ query, mode: 'fast' })
    call(run, 'autopilot', { action: 'plan', plan: ['run tests'] })
    call(run, 'edit', { path: 'a.js' })
    assert.deepEqual(run.pending, ['typecheck'], query)
    assert.doesNotMatch(run.guidance(), /npm test/)
  }
  const blocked = task({ query: 'Не запускай тесты', checks: { test: 'npm test' } })
  call(blocked, 'edit', { path: 'a.js' })
  assert(blocked.manual); assert.throws(() => blocked.verify()); assert.doesNotMatch(blocked.guidance(), /pytest|npm test/)
  assert.deepEqual(task({ query: 'Не меняй тесты и запусти npm test' }).pending, ['test'])
  for (const query of ['Не запускай проверки', 'Ничего не запускай', 'Do not run anything', 'No checks']) {
    const r = task({ query, mode: 'maximum' }); call(r, 'edit', { path: 'a.js' })
    assert(r.manual, query); assert.deepEqual(r.pending, [], query)
  }
  const types = task({ query: 'Без проверки типов. Запусти тесты.' })
  call(types, 'edit', { path: 'a.js' }); assert.deepEqual(types.pending, ['test', 'build'])
})

test('a denied check stays visible but never prompts for a retry or reproduces error details', () => {
  const run = task({ query: 'Run tests' })
  shell(run, 'npm test', { status: 'error', error: { message: 'private refusal details' }, result: undefined })
  assert.throws(() => run.verify(), /blocked/)
  assert.doesNotMatch(run.guidance(), /npm test|private/)
  assert.match(run.guidance(), /Never retry/)
  assert.deepEqual(run.snapshot().checks, [{ name: 'npm test', status: 'failed' }])
  assert(!run.complete)
})

test('a permission denial during a concurrent edit suppresses retries on the new revision', () => {
  const run = task({ mode: 'fast' })
  const denied = event('shell', { command: 'npm test' }, { status: 'error', result: undefined })
  run.before(denied)
  call(run, 'edit', { path: 'cart.js' }, { sessionID: 'worker' })
  run.after(denied)
  assert.throws(() => run.verify(), /blocked/)
  assert.doesNotMatch(run.guidance(), /npm test/)
  assert.match(run.guidance(), /Never retry/)
})

test('even overlapping successful runs cannot clear a failed runner, a fresh retry can', () => {
  for (const order of ['success', 'failure']) {
    const run = task(), good = event('shell', { command: 'npm test' }, { id: 'a' })
    const bad = event('shell', { command: 'npm run test' }, { id: 'b', result: { metadata: { exit: 1 } } })
    run.before(good); run.before(bad)
    run.after(order === 'success' ? good : bad); assert.throws(() => run.verify(), /Дождись/)
    run.after(order === 'success' ? bad : good)
    assert.equal(run.snapshot().checks[0].status, 'failed'); assert.throws(() => run.verify(), /npm test/)
    shell(run, 'npm   run test'); run.verify(); assert(run.complete)
  }
})

test('a different test runner or a manifest change never hides an earlier failure', () => {
  const run = task({ checks: {}, query: 'Run tests' })
  shell(run, 'pytest', { result: { metadata: { exit: 2 } } })
  shell(run, 'node --test'); assert.throws(() => run.verify(), /pytest/)
  call(run, 'write', { path: 'package.json' }); run.update({ test: 'npm test' })
  assert.match(run.guidance(), /Pending: pytest/)
  shell(run, 'pytest'); assert.throws(() => run.verify(), /npm test/)
  shell(run, 'npm test'); assert(run.complete)
  run.outcome = 'interrupted'; assert(!run.complete)
})

test('reject ambiguous shell metadata and runs started outside the root', () => {
  for (const metadata of [{ exit: 0, code: 1 }, { exit: 0, signal: 'SIGTERM' }, { exit: 0, timedOut: true },
    { exit: 0, aborted: true }, { exit: 0, cwd: 'subdir' }]) {
    const run = task({ query: 'npm test' })
    shell(run, 'npm test', { result: { metadata } }); assert(!run.complete); assert.throws(() => run.verify())
  }
  const run = task({ query: 'npm test' })
  call(run, 'shell', { command: 'npm test', cwd: 'other' }); assert.throws(() => run.verify())
  assert.equal(checkName('npm test\n', checks), undefined)
})
