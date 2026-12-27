import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createReview, parseBatch, runReview, snapshot } from '../review.js'
import plugin from '../server.js'
import { localFeed } from '../engine.js'

const model = { providerID: 'offline', id: 'test', variant: 'high' }
const make = count => createReview({ count, model, idea: 'Библиотека инструментов для жителей дома' })
const rows = Array.from({ length: 25 }, (_, i) => [`Имя ${i}`, `Описание ${i}`, ['yes', 'maybe', 'no'][i % 3],
  `Мнение ${i}`, `Проверка ${i}`, i >= 15 ? 2 : 0])
const answer = { text: JSON.stringify(rows) }
const identity = async job => ({ people: job.people, engine: 'test' })
const options = (generate, control = new AbortController()) => ({ generate, simulate: identity, changed() {}, signal: control.signal })

test('one generation = 25 profiles, IDs and replies aligned, malformed batches rejected whole', () => {
  const data = parseBatch('```json\n' + answer.text + '\n```', 1)
  assert.equal(data.length, 25); assert.equal(data[15].id, 41); assert.equal(data[15].reply, 27)
  const change = (i, x) => rows.with(3, rows[3].with(i, x))
  for (const bad of [rows.slice(1), [...rows, rows[0]], change(0, ' '), change(2, 'agree'), change(3, rows[2][3]),
    change(5, 1), change(5, '0'), rows.with(24, rows[24].with(5, 16))]) assert.throws(() => parseBatch(JSON.stringify(bad), 0))
  for (const count of [0, 26, 1025, 25.5, '25']) assert.throws(() => make(count))
})

test('1000 / 25 = 40 calls; two concurrent chats share eight slots, no report generation', async () => {
  let active = 0, peak = 0
  const opts = options(async input => {
    assert.deepEqual(input.model, model)
    peak = Math.max(peak, ++active); await tick(); active--
    return answer
  })
  const jobs = [make(1000), make(250)]
  await Promise.all(jobs.map(j => runReview(j, opts)))
  assert.equal(peak, 8)
  assert.deepEqual(jobs.map(j => [j.calls, j.people.length, j.stage]), [[40, 1000, 'done'], [10, 250, 'done']])
  assert.equal(new Set(jobs[0].people.map(p => p.id)).size, 1000)
  const page = snapshot(jobs[0], { page: 500, filter: 'no' })
  assert.equal(page.page, 31); assert.equal(page.totals.no, 320); assert.ok(page.rows.every(p => p.stance === 'no'))
})

test('cancel aborts running calls and removes waiting groups in a second chat', async () => {
  const a = new AbortController(), b = new AbortController(), first = make(500), second = make(250)
  const wait = (_, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const one = runReview(first, options(wait, a)), two = runReview(second, options(wait, b))
  b.abort(); await two; a.abort(); await one
  assert.deepEqual([first.stage, first.calls, second.stage, second.calls], ['stopped', 8, 'stopped', 0])
})

test('a failure is visible; explicit resume only regenerates the missing batch', async () => {
  const job = make(50)
  await runReview(job, options(async ({ prompt }) => prompt.includes('Группа №2.') ? { text: '[]' } : answer))
  assert.deepEqual([job.stage, job.calls, job.people.length], ['failed', 2, 25])
  await runReview(job, options(async ({ prompt }) => { assert.ok(prompt.includes('Группа №2.')); return answer }))
  assert.deepEqual([job.stage, job.calls, job.people.length], ['done', 3, 50])
})

test('portable feed orders replies, keeps unopposed posts, and checks references', () => {
  const people = parseBatch(answer.text, 0)
  const feed = localFeed(people)
  assert.equal(feed.engine, 'MiroFish / JS')
  assert.deepEqual(feed.people.map(p => p.id), [2, ...people.slice(15).map(p => p.id), 1, ...people.slice(2, 15).map(p => p.id)])
  assert.equal(feed.people[0].replies, 10)
  assert.equal(feed.people.at(-1).replies, 0)
  assert.throws(() => localFeed(people.filter(p => p.id !== 2)), /parent/)
})

test('RPC: configured feed, isolation, stale start, persisted feed and deletion', { timeout: 210000 }, async t => {
  const db = new Map(), complete = Promise.withResolvers(), folder = process.cwd()
  let rpc, calls = 0
  const sessionID = 'sessionA'
  const stop = await plugin.setup({
    location: { directory: folder }, session: { hook: async () => {}, get: async ({ sessionID: id }) => ({ id, location: { directory: id === 'other' ? folder + '/other' : folder } }) },
    storage: { get: async k => db.get(k), set: async (k, v) => { db.set(k, v); complete.resolve(v) }, remove: async k => db.delete(k) },
    event: { async *subscribe() {} }, rpc: { register: async (def, methods) => {
      assert.equal(def.id, 'mirofish'); rpc = methods; return { events: { emit: async () => {} }, dispose: async () => {} }
    } }, experimental: { generate: { text: async () => { calls++; return answer } } },
  })
  t.after(stop)
  const input = { sessionID, previous: '', model, count: 25, idea: 'Нужна ли доставка?' }
  await assert.rejects(rpc.state({ sessionID: 'other' }))
  const [started, stale] = await Promise.all([rpc.start(input), rpc.start(input)])
  assert.ok(stale.message); assert.equal(stale.review.id, started.review.id)
  assert.equal((await rpc.state({ sessionID: 'sessionB' })).review, null)
  const saved = await complete.promise
  const usage = await rpc.usage({})
  assert.equal(usage.rows[0].output, answer.text.length)
  assert.equal(usage.rows[0].calls, 1)
  assert.ok(usage.rows[0].input > input.idea.length)
  assert.ok(!JSON.stringify(usage).includes(input.idea))
  assert.equal(calls, 1)
  assert.equal(saved.engine, process.env.MIROFISH_BACKEND ? 'MiroFish / OASIS' : 'MiroFish / JS'); assert.equal(saved.stage, 'done')
  assert.deepEqual(saved.people.map(p => [p.id, p.reply, p.replies]), localFeed(parseBatch(answer.text, 0)).people.map(p => [p.id, p.reply, p.replies]))
  const { review } = await rpc.state({ sessionID })
  assert.equal(review.done, 25); assert.equal(review.rows[0].id, 2); assert.equal(review.rows[0].replies, 10)
  assert.equal(review.rows[1].parent, 'Имя 1'); assert.equal(review.rows[1].content, 'Мнение 15')
  assert.equal((await rpc.clear({ sessionID, jobID: review.id })).review, null)
  assert.equal(db.size, 0)
})
