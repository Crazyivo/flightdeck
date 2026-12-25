import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Discovery } from '../discovery.js'
import { Task } from '../run.js'

const directory = process.cwd()
const read = (file, status = 'completed') => ({ tool: 'read', input: { path: file }, status })

test('discovery tracks distinct observed files without exposing paths, search terms or tool output', () => {
  const d = new Discovery(directory, 10)
  d.offer(['src/cart.ts', 'src/cart.ts', 'src/other.ts'])
  d.observe({ tool: 'glob', status: 'error' }, 16)
  d.observe({ tool: 'grep', status: 'completed', input: { pattern: 'private term' } }, 20)
  d.observe(read('src/cart.ts', 'error'), 23)
  for (const name of [undefined, '.', 'src', '../other.js', '.env.js', 'node_modules/a.js', 'private/data.ts']) d.observe(read(name), 28)
  d.observe({ ...read('folder.ts'), result: { metadata: { type: 'directory' } } }, 30)
  assert.deepEqual(d.snapshot(), { reads: 0, searches: 2, hintCount: 2, hintHits: 0 })
  d.observe(read(path.resolve(directory, 'src/cart.ts')), 40)
  d.observe(read('src/../src/cart.ts'), 60)
  d.observe(read('src/unrelated.ts'), 65)
  d.offer(['src/unrelated.ts', 'src/cart.ts'])
  assert(d.has('src/cart.ts'))
  assert.deepEqual(d.snapshot(), { reads: 2, searches: 2, firstReadMs: 30, hintCount: 2, hintHits: 1 })
})

test('task snapshots exclude worker reads, omitted hints and duplicate callbacks', () => {
  const task = new Task({ sessionID: 'main', started: 200, directory, query: 'read src/cart.ts',
    hints: ['src/cart.ts', 'src/other.ts'], checks: {}, mode: 'balanced' })
  task.discovery.offer(['src/other.ts'])
  const call = (sessionID, file, now) => {
    const event = { ...read(file), id: 'call', sessionID }
    task.before(event, now); task.after(event, now); task.after(event, now + 1)
  }
  call('worker', 'src/other.ts', 201)
  assert.equal(task.snapshot().reads, 0)
  call('main', 'src/cart.ts', 220)
  assert.equal(task.snapshot().hintHits, 0)
  call('main', 'src/other.ts', 230)
  const snapshot = task.snapshot()
  assert.equal(snapshot.reads, 2); assert.equal(snapshot.firstReadMs, 20)
  assert.equal(snapshot.hintCount, 1); assert.equal(snapshot.hintHits, 1)
  assert(!snapshot.complete)
})

test('closing releases paths but keeps all panel metrics and ignores late events', () => {
  const d = new Discovery(directory, 10)
  d.offer(['src/cart.ts']); d.observe(read('src/cart.ts'), 26)
  const metrics = d.snapshot()
  d.close(); d.close()
  assert(!d.has('src/cart.ts'))
  d.offer(['src/other.ts']); d.observe(read('src/other.ts'), 30); d.observe({ tool: 'grep' }, 31)
  assert.deepEqual(d.snapshot(), metrics)
})
