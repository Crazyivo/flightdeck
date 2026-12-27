import { test } from 'node:test'
import assert from 'node:assert/strict'
import { History, Load, Usage, diagnose, playing } from '../insights.js'
import { compact, outline, related } from '../context.js'
import { Task } from '../run.js'

test('load samples are lazy, rate limited and recover with hysteresis', () => {
  let n = 0, user = 0, idle = 0, free = 4096
  const load = new Load({ cpus() { n++; return [{ times: { user, idle } }] }, freemem: () => free, totalmem: () => 8192 })
  assert.equal(n, 0); assert.equal(load.sample(0), '')
  user += 94; idle += 6
  assert.equal(load.sample(800), ''); assert.equal(n, 1)
  assert.equal(load.sample(1000), 'cpu')
  user += 72; idle += 28; assert.equal(load.sample(2000), 'cpu')
  user += 40; idle += 60; assert.equal(load.sample(3000), '')
  free = 100; assert.equal(load.sample(4000), 'memory')
  free = 800; assert.equal(load.sample(5000), 'memory')
  free = 2000; assert.equal(load.sample(6000), '')
  assert(playing('только смотри у меня катка')); assert(!playing('Добавь экран игры'))
})

test('coordinator and worker token receipts do not double count cumulative and step events', () => {
  const usage = new Usage('owner', { input: 500 })
  usage.add('worker', { input: 0 })
  usage.record('owner', { input: 500 })
  assert.equal(usage.tokens, undefined)
  usage.record('other', { input: 10000 }, 'a')
  usage.record('owner', { input: 512 })
  usage.record('owner', { input: 7, output: 2, cache: { read: 2, write: 1 } }, 'a')
  usage.record('worker', { reasoning: 20 }, 'a')
  usage.record('worker', { reasoning: 20 }, 'a')
  usage.record('worker', { input: 12 })
  assert.equal(usage.tokens, 32)
  usage.record('owner', { input: 520 }); assert.equal(usage.tokens, 40)
})

test('performance summaries have bounded, separate mode samples and count only verifiable work', () => {
  const history = new History()
  for (let i = 0; i < 28; i++) history.save({ snapshot: () => ({ mode: 'fast', checks: [], fixes: 0, elapsed: i }) })
  for (const elapsed of [200, 100, 80, 120]) history.save({ snapshot: () => ({ mode: 'balanced', elapsed, fixes: 1,
    checks: ['npm test'], complete: elapsed < 200, tokens: elapsed === 200 ? undefined : elapsed * 2, hints: ['sensitive.js'] }) })
  assert.equal(history.rows.length, 30); assert.doesNotMatch(JSON.stringify(history), /sensitive|npm/)
  const [fast, balanced] = history.summary()
  assert.equal(fast.eligible, 0); assert.equal(fast.measured, 0)
  assert.deepEqual(balanced, { mode: 'balanced', elapsed: 110, fixes: 4, tokens: 200, count: 4, measured: 3, checked: 3, eligible: 4 })
})

test('error locations and assertion values are structured; no free text, credentials or outside paths', () => {
  const detail = diagnose([{ type: 'text', text: 'src/main.ts(7,14): error TS2315: private data' }], ['src/main.ts'], '.')
  assert.deepEqual(detail, { kind: 'TS2315', file: 'src/main.ts', line: 7 })
  assert.deepEqual(diagnose('AssertionError: do stuff\n  expected: 17\n  actual: 19\n    at f (C:\\app\\src\\main.ts:20:9)', ['src/main.ts'], 'C:\\app'),
    { kind: 'AssertionError', file: 'src/main.ts', line: 20, expected: '17', actual: '19' })
  assert.deepEqual(diagnose('ERR_ASSERTION\nExpected: "secret"\nActual: "api key"\n../hidden.js:8:1', ['main.ts'], '.'), { kind: 'ERR_ASSERTION' })
  assert.equal(diagnose('permission denied', [], '.'), undefined)
})

test('outline accepts numbered and ranged reads and keeps only identifiers and indexed local imports', () => {
  const files = ['cart.ts', 'rules.ts', 'cart.test.ts']
  const entry = outline('cart.ts', `Read file cart.ts, lines 21-25\n21: import { x } from './rules.js'\n22: import '../outside.js'\n23: export async function priceOrder() {\n24: const value = 'sensitive'\n25: export class Coupon {}`, files)
  assert.deepEqual(entry, { imports: ['rules.ts'], symbols: [{ symbol: 'priceOrder', line: 23 }, { symbol: 'Coupon', line: 25 }] })
  assert.deepEqual(outline('data.py', 'async def save_user():', [], 201).symbols, [{ symbol: 'save_user', line: 201 }])
  assert.deepEqual(outline('core.ts', 'const applyTax = (x) => x', [], 4).symbols, [{ symbol: 'applyTax', line: 4 }])
  assert.deepEqual(related('cart.ts', 'Покажи зависимости корзины', files, entry.imports, []), ['rules.ts'])
  assert.deepEqual(related('cart.ts', 'Покажи связанные файлы', files, [], [['cart.ts', 'rules.ts']]), ['rules.ts'])
  assert.deepEqual(related('cart.ts', 'Найди тесты корзины', files, entry.imports, []), ['cart.test.ts'])
  for (const text of ['Открой cart.ts и зависимости', 'Поправь корзину', 'Покажи @src/cart.ts и тесты', 'Запусти тесты', 'не трогай тесты', 'run tests', 'do not touch tests']) {
    assert.deepEqual(related('cart.ts', text, files, entry.imports, []), [])
  }
})

test('search compression requires a matching input and an actual receipt and never compresses shell evidence', () => {
  const messages = [], receipts = new Map(), body = 'x'.repeat(1000)
  for (const [id, name, pattern] of [['a', 'grep', 'x'], ['b', 'grep', 'x'], ['c', 'grep', 'y'], ['d', 'glob', 'x'],
    ['e', 'glob', 'x'], ['f', 'shell', 'x'], ['g', 'shell', 'x'], ['h', 'glob', 'x']]) {
    if (id !== 'h') receipts.set(id, { search: name })
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', name, input: { pattern }, id }] },
      { role: 'tool', content: [{ type: 'tool-result', name, id, result: { type: 'text', value: body } }] })
  }
  const stats = compact(messages, receipts)
  assert.equal(stats.repeats, 2); assert.equal(stats.present.size, 0)
  assert.match(messages[3].content[0].result.value, /Identical grep/)
  assert.match(messages[9].content[0].result.value, /Identical glob/)
  for (const i of [1, 5, 7, 11, 13, 15]) assert.equal(messages[i].content[0].result.value, body)
})

test('search compression keeps distinct results for the same input and collapses only the matching later result', () => {
  const receipts = new Map([['a', { search: 'grep' }], ['b', { search: 'grep' }], ['c', { search: 'grep' }]])
  const call = (id, value) => [{ role: 'assistant', content: [{ type: 'tool-call', name: 'grep', input: { pattern: 'x' }, id }] },
    { role: 'tool', content: [{ type: 'tool-result', name: 'grep', id, result: { type: 'text', value } }] }]
  const messages = [...call('a', 'first '.repeat(100)), ...call('b', 'second '.repeat(100)), ...call('c', 'first '.repeat(100))]
  assert.equal(compact(messages, receipts).repeats, 1)
  assert.equal(messages[3].content[0].result.value, 'second '.repeat(100))
  assert.match(messages[5].content[0].result.value, /Identical grep input and result as a above/)
})

test('only exact visible read duplicates within a turn collapse; history, calls, errors, native parts and other ranges survive', () => {
  const body = 'line of code\n'.repeat(100), receipts = new Map()
  const user = { role: 'user', content: [{ type: 'text', text: 'rules' }] }
  function read(id, key = 'a', value = body, extra = {}) {
    receipts.set(id, { file: 'cart.ts', key })
    return [{ role: 'assistant', content: [{ type: 'tool-call', id, name: 'read' }] },
      { role: 'tool', content: [{ type: 'tool-result', id, name: 'read', result: { type: 'text', value }, ...extra }] }]
  }
  const messages = [...read('past'), user, ...read('a'), ...read('b'), ...read('c', 'other-range'), ...read('d', 'a', body + 'changed'),
    ...read('e', 'a', body, { result: { type: 'error', value: body } }), ...read('f', 'a', body, { native: {} }), ...read('g', 'a', body, { running: true })]
  const history = messages.slice(), original = structuredClone(messages)
  const result = compact(messages, receipts)
  assert.equal(result.repeats, 1); assert(result.chars > 1000)
  assert.match(messages[6].content[0].result.value, /same file and range as a/)
  assert.deepEqual(history, original); messages[6] = history[6]; assert.deepEqual(messages, original)
  assert.equal(compact(messages.slice(5), receipts).repeats, 0)
  assert.equal(compact(messages, new Map()).repeats, 0)
})

test('Swarm capacity cannot widen foreground batches, including explicit extra checks in Fast', () => {
  const checks = { test: 'npm test', typecheck: 'npm run typecheck', lint: 'npm run lint' }
  for (const mode of ['fast', 'balanced', 'maximum']) {
    const task = new Task({ directory: process.cwd(), sessionID: 'x', mode, swarm: true, checks, hints: [], started: 10,
      query: 'npm test, npm run typecheck, npm run lint' })
    task.batch = Object.keys(checks)
    assert.deepEqual(task.pending, task.batch)
    assert.deepEqual(task.together, mode === 'fast' ? [] : ['npm test', 'npm run typecheck'])
    if (mode === 'fast') assert.match(task.guidance(), /one at a time/)
    task.pressure = 'memory'
    assert.deepEqual(task.together, [])
    assert.match(task.guidance(), /one at a time/)
    task.pressure = ''; task.request('Выполняй по очереди', true)
    assert.deepEqual(task.together, [])
    assert.deepEqual(task.pending, task.batch)
  }
})

test('batch planner retains all obligations and tracks true concurrent shell calls, including partial failure', () => {
  const checks = { test: 'npm test', typecheck: 'npm run typecheck', build: 'npm run build' }
  const task = new Task({ directory: process.cwd(), sessionID: 'x', mode: 'balanced', checks, hints: [], started: 10 })
  task.changed = true; task.update(checks); task.batch = ['test', 'typecheck']
  assert.deepEqual(task.together, ['npm test', 'npm run typecheck'])
  task.pressure = 'cpu'; assert.deepEqual(task.together, []); task.pressure = ''
  const calls = task.together.map((command, id) => ({ id, sessionID: 'x', tool: 'shell', input: { command }, status: 'completed' }))
  for (const c of calls) task.before(c, 20)
  assert.deepEqual(task.together, []); assert.throws(() => task.verify())
  task.after({ ...calls[0], result: { metadata: { exit: 0 } } }, 80)
  task.after({ ...calls[1], result: { metadata: { exit: 1 } } }, 100)
  assert.throws(() => task.verify()); assert.equal(task.peakChecks, 2); assert.equal(task.snapshot().times.tools, 80)
  assert.deepEqual(task.pending, ['typecheck', 'build']); assert.deepEqual(task.together, [])
})
