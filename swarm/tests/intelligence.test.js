import { test } from 'node:test'
import assert from 'node:assert/strict'
import { availableEfforts, budgetOf, chooseEffort, profileKey, repeating, strategyRows } from '../intelligence.js'
import { Checkpoints, capture, restore } from '../checkpoint.js'
import { Team } from '../team.js'

const model = { providerID: 'local', id: 'test', variant: 'xhigh' }

test('only the exact model’s available reasoning variants are eligible; unsupported requests inherit chat settings', async () => {
  const data = [{ ...model, providerID: 'other', variants: [{ id: 'low' }] }, { ...model, variants: [
    { id: 'custom' }, { id: 'max', body: { reasoning: { effort: 'max' } } }, { id: 'low', settings: { reasoningEffort: 'medium' } },
    { id: 'high', body: { reasoning_effort: 'high' } }, { id: 'medium' }] }]
  const efforts = await availableEfforts({ model: { list: async () => ({ data }) } }, model)
  assert.deepEqual(efforts, ['medium', 'high', 'max'])
  assert.deepEqual(await availableEfforts({ model: { list: async () => { throw Error('offline') } } }, model), [])
  const room = { model, efforts }, p = { keys: [] }
  assert.equal(chooseEffort(room, p, 'low').effort, 'xhigh')
  assert.equal(chooseEffort(room, p).effort, 'medium')
  assert.equal(chooseEffort(room, { keys: ['f'] }).effort, 'high')
  assert.equal(chooseEffort(room, p, undefined, '', true).effort, 'max')
  assert.equal(chooseEffort({ ...room, model: { ...model, variant: 'custom' } }, p).effort, 'custom')
  assert.equal(chooseEffort({ ...room, model: { ...model, variant: 'default' } }, p).effort, 'medium')
})

test('budget thresholds use both counters from this turn, including the last four steps', () => {
  const run = { active: true, started: 1, used: 849, limit: 1000, steps: 55, stepLimit: 60 }
  assert.equal(budgetOf(run, 2), undefined); assert.equal(budgetOf({ ...run, active: false }, 1), undefined)
  assert.deepEqual(budgetOf(run, 1), { tokens: 151, reserve: 150, steps: 5, restricted: false, reviewBlocked: false })
  assert(budgetOf({ ...run, steps: 56 }, 1).restricted); assert(budgetOf({ ...run, steps: 59 }, 1).reviewBlocked)
  assert(budgetOf({ ...run, used: 850 }, 1).restricted); assert(budgetOf({ ...run, used: 970 }, 1).reviewBlocked)
})

test('only identical short read cycles trigger recovery; changing pages, results and successful edits reset it', () => {
  const w = {}, call = (offset, content) => repeating(w, 'read', { path: 'code.js', offset }, { content }, false)
  for (let i = 0; i < 20; i++) assert(!call(i, 'same'))
  for (let i = 0; i < 20; i++) assert(!call(1, String(i)))
  for (let i = 0; i < 7; i++) assert(!call(i % 2, 'v'))
  assert(call(1, 'v')); assert(!repeating(w, 'write', {}, {}, true)); assert(!call(0, 'v'))
  for (let i = 0; i < 20; i++) assert(!call(0, undefined))
})

test('strategy records are bounded, numeric and isolated by project, model and variant', () => {
  const key = profileKey('one', model)
  assert.notEqual(key, profileKey('two', model)); assert.notEqual(key, profileKey('one', { ...model, variant: 'max' }))
  assert.notEqual(key, profileKey('one', { ...model, providerID: 'remote' }))
  const row = { shape: 7, size: 3, writers: 1, deep: 2, tokens: 4, durationMs: 45 }
  assert.deepEqual(strategyRows([{ ...row, brief: 'private' }, { ...row, writers: 4 }, { ...row, tokens: -1 }]), [row])
  assert.equal(strategyRows(Array(50).fill(row)).length, 32)
})

test('checkpoint writes and deletion are serialized, and another folder cannot see the board', async () => {
  const gate = Promise.withResolvers(), rows = new Map()
  const store = { async set(k, value) { await gate.promise; rows.set(k, value) }, get: async k => rows.get(k), remove: async k => rows.delete(k) }
  const a = new Checkpoints(store, 'one'), b = new Checkpoints(store, 'two')
  const point = { format: 1, board: { sessionID: 'chat', phase: 'paused', people: [], posts: [] }, model, pending: [] }
  const writing = a.write('chat', point); gate.resolve(); await writing
  assert.deepEqual(await a.read('chat'), point); assert.equal(await b.read('chat'), undefined)
  await Promise.all([a.write('chat', point), a.write('chat')]); await a.flush(); assert.equal(rows.size, 0)
})

test('checkpoint restore rejects bad counters, duplicate file owners, path changes and cycles before scheduling', async () => {
  const create = () => {
    const room = new Team('chat', { directory: process.cwd(), notify() {}, execute: async () => 'ok' })
    Object.assign(room, { model, agent: 'build', edited: new Set() }); room.begin(); return room
  }
  const team = create()
  team.add(['a', 'b'].map(name => ({ name, role: 'role', focus: name, brief: name, files: [name + '.ts'] })))
  const point = capture(team); team.stop()
  for (const mutate of [s => { s.messages = 81 }, s => { s.board.turns = 28 }, s => { s.pending[0].retries = 3 },
    s => { s.board.people[1].files = ['a.ts'] }, s => { s.board.people[0].files = ['../external.ts'] },
    s => { s.pending[0].sources = [{ name: 'a', turn: 1 }] }]) {
    const next = create(), data = structuredClone(point); mutate(data)
    assert.throws(() => restore(next, data)); assert.equal(next.people.length, 0); assert.equal(next.turns, 0)
  }
})
