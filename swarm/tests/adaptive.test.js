import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Adaptive } from '../adaptive.js'

const model = Object.freeze({ providerID: 'a', id: 'b', variant: 'c' })
const room = Object.freeze({ sessionID: 'chat', model })
const run = { size: 3, durationMs: 1000, success: true, verified: true }
const empty = { parallel: 8, suggested: 0, samples: 0 }

test('only successful, verified tasks with numeric metrics inform the hint', () => {
  const a = new Adaptive()
  for (const invalid of [
    { success: false }, { verified: false }, { verified: 1 }, { success: undefined },
    { size: 0 }, { size: 10 }, { size: '3' }, { durationMs: 0 }, { durationMs: Infinity },
    { tokens: -1 }, { tokens: NaN }, { tokens: 'text' }, { shape: 'path' }, { shape: 256 },
  ]) a.record(room, { ...run, ...invalid })
  a.record({ sessionID: 'chat' }, run)
  a.record({ model }, run)
  assert.deepEqual(a.advise(room, 8), empty)
  const context = { ...room, get people() { throw Error('unexpected access to assignments') } }
  a.record(context, { ...run, get text() { throw Error('unexpected access to text') } })
  assert.deepEqual(a.advise(room, 8), { parallel: 8, suggested: 3, samples: 1 })
  assert.deepEqual(a.advise(room, 8, 'path'), empty)
  assert.deepEqual(new Adaptive().advise(room, 8), empty)
})

test('robust timings choose repeatable sizes; comparable speeds favor fewer tokens', () => {
  const a = new Adaptive()
  const save = (size, tokens, ...times) => {
    for (const durationMs of times) a.record(room, { ...run, size, tokens, durationMs })
  }
  save(2, 900, 1000, 1000, 90_000)
  save(5, 650, 1040, 1050)
  save(4, 1000, 300)
  assert.deepEqual(a.advise(room, 8), { parallel: 8, suggested: 5, samples: 6 })
  save(4, 1000, 500)
  assert.equal(a.advise(room, 8).suggested, 4)
  assert.equal(a.advise(room, 3).suggested, 2)
  assert.deepEqual(a.advise(room, 1), { parallel: 1, suggested: 1, samples: 7 })
  assert.equal(a.advise(room, 0).parallel, 0)
  assert.equal(a.advise(room, 8).parallel, 8)
})

test('pressure is shared across shapes only within the same chat, provider, model and variant', () => {
  const a = new Adaptive()
  a.record(room, { ...run, shape: 7 })
  for (let i = 0; i < 2; i++) a.observe(room, { concurrent: 3, failed: true })
  const next = { sessionID: room.sessionID, model: { ...model } }
  assert.deepEqual(a.advise(next, 8, 7), { parallel: 2, suggested: 2, samples: 1 })
  assert.deepEqual(a.advise(next, 8, 6), { parallel: 2, suggested: 0, samples: 0 })
  for (const other of [
    { ...room, sessionID: 'other' }, { ...room, model: { ...model, providerID: 'other' } },
    { ...room, model: { ...model, id: 'other' } }, { ...room, model: { ...model, variant: '' } },
    { ...room, model: { id: 'b' } },
  ]) assert.deepEqual(a.advise(other, 8, 7), empty)
})

test('parallel TTFT growth limits only new starts; three normal events restore current policy', () => {
  const a = new Adaptive()
  const token = (concurrent, ttftMs) => a.observe(room, { concurrent, ttftMs })
  token(1, 350); token(2, 400); token(3, 380)
  token(5, 4100)
  assert.equal(a.advise(room, 8).parallel, 8)
  token(4, 5000)
  assert.equal(a.advise(room, 8).parallel, 3)
  assert.equal(a.advise(room, 1).parallel, 1)
  token(3, 460); token(3, 390)
  for (let i = 0; i < 10; i++) assert.equal(a.advise(room, 8).parallel, 3)
  token(2, 410)
  assert.equal(a.advise(room, 5).parallel, 5)
  assert.equal(a.advise(room, 8).parallel, 8)
})

test('serial delays, stable slow models, noise and isolated errors do not block expansion', () => {
  const a = new Adaptive()
  for (const ttftMs of [250, 5000, 12_000]) a.observe(room, { concurrent: 1, ttftMs })
  for (const ttftMs of [5200, 5000, 6000]) a.observe(room, { concurrent: 6, ttftMs })
  a.observe(room, { concurrent: 5, failed: true })
  for (const ttftMs of [0, -1, '20000', Infinity, NaN, 5100, 5300]) a.observe(room, { concurrent: 5, ttftMs })
  a.observe(room, { concurrent: 5, failed: true })
  assert.deepEqual(a.advise(room, 8), empty)
  a.observe(room, { concurrent: 5, ttftMs: 5000 })
  a.observe(room, { concurrent: 5, failed: true })
  assert.equal(a.advise(room, 8).parallel, 4)
})

test('repeated provider errors without TTFT can reduce to one and recover without timers', () => {
  const a = new Adaptive()
  for (let i = 0; i < 4; i++) a.observe(room, { concurrent: 2, failed: true })
  assert.equal(a.advise(room, 8).parallel, 1)
  for (const ttftMs of [0, Infinity, '100', 100, 115]) a.observe(room, { concurrent: 1, ttftMs })
  assert.equal(a.advise(room, 8).parallel, 1)
  a.observe(room, { concurrent: 1, ttftMs: 95 })
  assert.deepEqual(a.advise(room, 8), empty)
})

test('history and scopes are bounded; eviction keeps recently used profiles', () => {
  const a = new Adaptive()
  a.record(room, { ...run, shape: 7 })
  for (let i = 0; i < 40; i++) a.record(room, run)
  assert.deepEqual(a.advise(room, 8, 7), empty)
  assert.equal(a.advise(room, 8).samples, 32)
  const chat = i => ({ ...room, sessionID: 'room-' + i })
  for (let i = 0; i < 63; i++) a.record(chat(i), run)
  assert.equal(a.advise(room, 8).samples, 32)
  a.record(chat(63), run)
  assert.deepEqual(a.advise(chat(0), 8), empty)
  assert.equal(a.advise(room, 8).samples, 32)
})

test('clear by session ID or room discards all its models and pressure without affecting other chats', () => {
  const a = new Adaptive()
  const variant = { ...room, model: { ...model, variant: 'd' } }
  const other = { ...room, sessionID: 'chat-2' }
  for (const r of [room, variant, other]) {
    a.record(r, run)
    for (let i = 0; i < 2; i++) a.observe(r, { concurrent: 4, failed: true })
  }
  a.clear(room.sessionID)
  assert.deepEqual(a.advise(room, 8), empty)
  assert.deepEqual(a.advise(variant, 8), empty)
  assert.deepEqual(a.advise(other, 8), { parallel: 3, suggested: 3, samples: 1 })
  a.clear(other)
  assert.deepEqual(a.advise(other, 8), empty)
})
