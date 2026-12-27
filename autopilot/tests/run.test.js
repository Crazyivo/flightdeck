import test from 'node:test'
import assert from 'node:assert/strict'
import { budgetSettings, restoreSettings, Run, total } from '../run.js'
import { grouped, parseTokens } from '../gui/budget.ts'

const start = () => new Run('root', 1000, budgetSettings('custom', 100_000))
const plan = run => run.advance({ action: 'plan', plan: ['Внести изменения', 'Запустить тесты'] })
const check = run => run.advance({ action: 'check' })
const pass = run => run.advance({ action: 'pass', note: 'Тесты прошли' })
const fail = run => run.advance({ action: 'fail', note: 'Ошибка теста' })
const shell = (run, exit) => run.observe({ tool: 'shell', status: 'completed', result: { metadata: { exit } } })

test('fixed presets and custom values stop at their exact shared token limit', () => {
  for (const [preset, custom, tokens] of [['million', undefined, 1_000_000], ['five', undefined, 5_000_000], ['custom', 4_321_987, 4_321_987]]) {
    const r = new Run('root', 1, budgetSettings(preset, custom))
    assert.equal(r.snapshot().limit, tokens)
    r.workers.add('w'); r.charge('m', 'root', { input: tokens - 1 }); assert(!r.final)
    r.charge('n', 'w', { cache: { read: 1 } }); assert.equal(r.phase, 'limit')
  }
})
test('one million by default; saved limits from 0.1.0 keep their exact value', () => {
  for (const value of [undefined, 'constructor', { preset: 'custom', custom: 0 }]) assert.deepEqual(restoreSettings(value), budgetSettings('million'))
  for (const [id, amount] of [['small', 100_000], ['normal', 500_000], ['large', 2_000_000]]) {
    assert.deepEqual(restoreSettings(id), budgetSettings('custom', amount))
  }
})
test('token field accepts grouped numbers and exact decimal millions', () => {
  for (const s of ['2500000', ' 2 500 000 ', grouped(2500000), '2,5 млн', '2.50МЛН.', '2.5M']) assert.equal(parseTokens(s), 2500000)
  assert.equal(parseTokens('1,000001 млн'), 1000001)
  assert.equal(parseTokens('0.000001m'), 1)
  for (const s of ['', '0', '-20', '1,5', '2 50', '1e8', '1.0000001m', 'NaN', '9999999999999999', '1 млн 5']) assert.equal(parseTokens(s), undefined)
})
test('one bounded plan per execution, no checking before a plan', () => {
  const r = start()
  assert.throws(() => check(r))
  for (const items of [null, [''], [], ['x'.repeat(121)], Array(7).fill('a')]) assert.throws(() => r.advance({ action: 'plan', plan: items }))
  plan(r); assert.equal(r.phase, 'work'); assert.throws(() => plan(r))
})
test('a check needs a fresh observation, then explicit evidence', () => {
  const r = start(); plan(r); shell(r, 0); check(r)
  assert.throws(() => pass(r))
  shell(r, 0); assert.throws(() => r.advance({ action: 'pass' }))
  pass(r); r.close('succeeded'); assert.equal(r.phase, 'passed'); assert.equal(r.active, false)
})
test('failed shell exit cannot be overridden by another successful tool', () => {
  const r = start(); plan(r); check(r); shell(r, 1); shell(r, 0)
  assert.throws(() => pass(r)); fail(r); assert.equal(r.phase, 'fix')
  check(r); assert.throws(() => pass(r)); shell(r, 0); pass(r); assert.equal(r.fixes, 1)
})
test('incomplete and background shell results cannot pass', () => {
  const r = start(); plan(r); check(r); shell(r, undefined)
  assert.throws(() => pass(r)); fail(r); check(r)
  r.observe({ tool: 'shell', status: 'completed', result: { metadata: { exit: 0, background: true } } })
  assert.throws(() => pass(r))
})
test('editing after verification invalidates evidence', () => {
  const r = start(); plan(r); check(r); shell(r, 0); r.observe({ tool: 'patch', status: 'completed' })
  assert.throws(() => pass(r))
})
test('a new assignment requires fresh integration checks and shares the original step budget', () => {
  for (const action of ['add', 'reassign', 'council', 'resume']) {
    const r = start(); plan(r); check(r); shell(r, 0)
    r.charge('first', 'root', { input: 10 })
    r.observe({ tool: 'swarm', input: { action }, status: 'completed' })
    assert(r.hasTeam); assert.equal(r.snapshot().stepLimit, 20); assert.equal(r.snapshot().steps, 1)
    assert.throws(() => pass(r), /нужна проверка/)
    shell(r, 0); pass(r)
  }
})
test('explicit tests require a fresh foreground command even without Accelerator', () => {
  for (const source of ['user', 'plan']) {
    const r = new Run('root', 1, budgetSettings(), {}, source === 'user' ? 'Fix the bug and run tests' : '')
    r.advance({ action: 'plan', plan: [source === 'plan' ? 'Запустить тесты' : 'Проверить'] })
    r.observe({ tool: 'patch', status: 'completed' })
    check(r); r.observe({ tool: 'read', status: 'completed' })
    assert.throws(() => pass(r), /shell/)
    shell(r, 0); pass(r)
  }
})
test('failed recheck exhausts the small repair budget', () => {
  const r = start(); plan(r); check(r); fail(r); check(r); fail(r)
  assert.equal(r.phase, 'failed'); assert.equal(r.remind(), false); assert.throws(() => check(r))
})

test('negative test instructions override a conflicting plan without suppressing separate requests', () => {
  for (const text of ['Не запускай тесты', 'Тесты не запускать', 'Без тестов', 'Do not run npm test', 'Skip tests', 'Don’t run tests',
    'Не запускай проверки', 'Ничего не запускай', 'Do not run anything', 'No checks']) {
    const r = new Run('root', 1, budgetSettings(), {}, text)
    plan(r); check(r); r.observe({ tool: 'read', status: 'completed' })
    assert(!r.needsTests, text); r.advance({ action: 'pass', note: 'Проверено чтением' })
  }
  for (const text of ['Как запустить тесты?', 'Explain npm test', 'Открой pytest.ini', 'Проверь test.js']) {
    assert(!new Run('root', 1, budgetSettings(), {}, text).needsTests, text)
  }
  for (const text of ['Не меняй тесты и запусти npm test', 'Do not edit tests but run tests', 'Прогнать тесты']) {
    assert(new Run('root', 1, budgetSettings(), {}, text).needsTests, text)
  }
})

test('AutoPilot rejects contradictory exit codes, interrupted checks and error results', () => {
  for (const result of [{ metadata: { exitCode: 0, exit: 1 } }, { metadata: { exit: 0, signal: 'SIGTERM' } },
    { metadata: { exit: 0, timedOut: true } }, { isError: true, metadata: { exit: 0 } }]) {
    const r = start(); plan(r); check(r); r.observe({ tool: 'shell', status: 'completed', result })
    assert.throws(() => pass(r))
  }
})
test('stop, failure and blocker prevent synthetic restarts', () => {
  for (const outcome of ['interrupted', 'failed', 'succeeded']) {
    const r = start(); plan(r); r.close(outcome); assert.equal(r.remind(), false)
    assert.equal(r.charge('late', 'root', { input: 400 }), false)
  }
  const r = start(); plan(r); r.advance({ action: 'blocked', note: 'Нужен ответ' }); assert.equal(r.remind(), false)
})
test('no reminders for an ordinary answer, denied tool or question', () => {
  const r = start(); assert.equal(r.remind(), false); plan(r); r.observe({ tool: 'question', status: 'completed' })
  assert.equal(r.remind(), false)
  const denied = start(); plan(denied); denied.observe({ tool: 'shell', status: 'error' }); assert.equal(denied.remind(), false)
})
test('at most two idle reminders for incomplete work', () => {
  const r = start(); plan(r); assert.deepEqual([r.remind(), r.remind(), r.remind()], [true, true, false])
  r.close('succeeded'); assert.equal(r.phase, 'incomplete')
})
test('token total matches Token Meter, including reasoning and both cache counters', () => {
  assert.equal(total({ input: 5, output: 7, reasoning: 11, cache: { read: 21, write: 6 } }), 50)
})
test('cumulative usage, late step receipts and duplicate events charge once', () => {
  const r = new Run('root', 1, budgetSettings(), { input: 2000 })
  r.charge('evt1', 'root', { input: 2100 }, false)
  r.charge('msg1', 'root', { input: 100 })
  r.charge('msg1', 'root', { input: 100 })
  r.charge('msg2', 'root', { input: 200 })
  r.charge('evt2', 'root', { input: 2350 }, false)
  assert.equal(r.used, 350); assert.equal(r.steps, 2)
})
test('only registered Swarm workers share the cap; costs remain separate', () => {
  const r = start(); r.workers.add('worker')
  assert.equal(r.charge('other1', 'other', { input: 1000 }), false)
  r.charge('msg', 'root', { input: 60000 }); r.charge('child', 'worker', { input: 40000 })
  assert.equal(r.team, 40000); assert.equal(r.phase, 'limit'); assert.equal(r.used, 100_000)
  r.close('interrupted'); assert.equal(r.phase, 'limit'); assert.equal(r.active, false)
})
test('step cap works without provider usage and no plan text is broadcast', () => {
  const r = start(); plan(r)
  for (let i = 0; i < r.limit.steps; i++) r.charge('m' + i, 'root')
  assert.equal(r.phase, 'limit'); assert.equal(r.snapshot().plan, undefined); assert.equal(r.snapshot().note, undefined)
})
