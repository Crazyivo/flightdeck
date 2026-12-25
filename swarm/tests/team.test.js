import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileKey, Team } from '../team.js'
import { checkPatch } from '../server.js'

const task = (name, after = [], files = []) => ({ name, role: 'Разработчик', focus: name, after, files, brief: `Проверь ${name}` })
const signal = new AbortController().signal
function team(execute = async (_, p) => p.name, timeout) {
  const room = new Team('test', { directory: process.cwd(), notify() {}, execute, timeout })
  room.begin()
  return room
}

test('independent work runs together, dependencies get actual answers', async () => {
  const runs = []
  const room = team(async (_, p, inputs) => {
    runs.push([p.name, inputs.map(x => x.text)])
    return p.name.toUpperCase()
  })
  room.add([task('qa', ['a', 'b']), task('a'), task('b')])
  assert.deepEqual(runs, [['a', []], ['b', []]])
  await room.wait(signal, 0, true)
  assert.deepEqual(runs[2], ['qa', ['A', 'B']])
  assert.equal(room.busy, false)
  assert.equal(room.posts.length, 6)
})

test('reject a bad batch atomically; allow dynamic expansion up to nine', async () => {
  const room = team()
  for (const batch of [[task('a'), task('A')], [task('all')], [task('bad', ['missing'])],
    [task('a', ['b']), task('b', ['a'])], [task('a', [], ['file']), task('b', [], ['./file'])]]) {
    assert.throws(() => room.add(batch))
    assert.equal(room.people.length, 0)
  }
  room.add([task('a')])
  room.add(Array.from('bcdefghi', id => task(id, ['a'])))
  assert.throws(() => room.add([task('j')]))
  await room.wait(signal, 0, true)
  assert.equal(room.read().more, true)
  assert.equal(room.read(12).posts.length, 6)
  assert.equal(room.read(18).more, false)
})

test('individual and group requests resume completed workers; pending requests merge', async () => {
  const calls = []
  const room = team(async (_, p, inputs) => {
    calls.push([p.name, ...inputs.map(x => x.text)])
    return 'result'
  })
  room.add([task('api'), task('web'), { ...task('qa'), role: 'QA' }])
  await room.wait(signal, 0, true)
  assert.deepEqual(room.post('qa', '@role:разработчик', 'fix'), ['api', 'web'])
  room.post('user', '@api', 'one')
  room.post('qa', 'api', 'two')
  await room.wait(signal, 0, true)
  assert.deepEqual(calls.slice(3), [['api', 'fix'], ['web', 'fix'], ['api', 'one', 'two']])
  assert.deepEqual(room.post('web', '@all', 'review'), ['api', 'qa', 'core'])
  assert.throws(() => room.post('web', '@web', 'self'))
  await room.wait(signal, 0, true)
  assert.equal(room.listeners.size, 0)
})

test('peer review loops are bounded and failures reach the board', async () => {
  const room = team(async (room, p) => {
    const other = p.name === 'a' ? 'b' : 'a'
    await Promise.resolve()
    if (room.people.find(q => q.name === other).state !== 'error') room.post(p.name, other, 'again')
    return 'ok'
  })
  room.add([task('a'), task('b')])
  await room.wait(signal, 0, true)
  assert.ok(room.turns <= 10)
  assert.ok(room.posts.some(p => p.kind === 'error' && p.to.includes('core')))
})

test('stop and kill wake waiters, cancel running work, and discard late results', async () => {
  const room = team(async (_, p, inputs, signal) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve('late'), { once: true })
  }))
  room.add([task('a'), task('b', ['a']), task('c')])
  const first = room.wait(signal), finished = room.wait(signal, 0, true)
  room.kill('a')
  await first
  assert.equal(room.people[1].state, 'error')
  assert.equal(room.busy, true)
  const abort = new AbortController()
  const cancelled = room.wait(abort.signal)
  abort.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  room.stop()
  await finished
  assert.equal(room.listeners.size, 0)
  assert.equal(room.posts.some(p => p.kind === 'result'), false)
  assert.throws(() => room.post('core', 'a', 'again'))
})

test('a worker timeout releases dependent tasks', async () => {
  const room = team(() => new Promise(() => {}), 8)
  room.add([task('task'), task('qa', ['task'])])
  await room.wait(signal, 0, true)
  assert.ok(room.people.every(p => p.state === 'error'))
  assert.equal(room.people[0].controller.signal.aborted, true)
})

test('wake a waiting coordinator for peer questions, but not unrelated traffic', async () => {
  const room = team((_, p, inputs, signal) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve('late'), { once: true })
  }))
  room.add([task('a'), task('b')])
  const waiting = room.wait(signal, room.posts.length, true, true)
  room.post('a', 'b', 'check your assumptions')
  assert.equal(room.listeners.size, 1)
  room.post('b', 'core', 'need a decision')
  await waiting
  assert.equal(room.busy, true)
  for (let i = 2; i < 80; i++) room.post('a', 'core', 'note')
  assert.throws(() => room.post('a', 'core', 'extra'))
  room.stop()
})

test('the global budget bounds independent follow-ups and failed workers can be replaced', async () => {
  const room = team()
  room.add(Array.from('abcdefghi', name => task(name)))
  for (let i = 0; i < 3; i++) {
    await room.wait(signal, 0, true)
    room.post('core', 'all', 'review')
  }
  assert.equal(room.turns, 27)
  assert.ok(room.people.every(p => p.state === 'error'))
  const next = team(async (_, p) => {
    if (p.name === 'first') throw Error('failed')
    return 'fixed'
  })
  next.add([task('first', [], ['data.txt'])])
  await next.wait(signal, 0, true)
  next.add([{ ...task('second', [], ['data.txt']), focus: 'first' }])
  await next.wait(signal, 0, true)
  assert.equal(next.people[1].state, 'done')
})

test('file ownership uses exact project paths for every patch operation', () => {
  const dir = process.cwd(), allowed = [fileKey(dir, 'gui/map.ts')]
  const change = body => checkPatch(dir, allowed, { patchText: `*** Begin Patch\n${body}\n*** End Patch` })
  change('*** Update File: gui/map.ts\n@@\n-old\n+new')
  for (const bad of ['../outside', '.git/config', '.opencode/agent', 'gui/*', 'gui/../gui/init.ts']) {
    assert.throws(() => change(`*** Update File: gui/map.ts\n*** Add File: ${bad}\n+no`))
  }
  assert.throws(() => change('*** Update File: gui/map.ts\n*** Move to: gui/init.ts'))
  assert.throws(() => change('unrecognized'))
})
