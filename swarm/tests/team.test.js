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

test('parallel limits queue excess work and preserve dependencies and follow-up budgets', async () => {
  for (const parallel of [1, 3, 6]) {
    let active = 0, peak = 0
    const room = team(async (_, p, inputs) => {
      peak = Math.max(peak, ++active)
      if (p.name === 'qa' && p.turns === 1) assert.deepEqual(inputs.map(i => i.text), ['a', 'h'])
      await Promise.resolve(); active--; return p.name
    })
    room.parallel = parallel
    room.add([task('qa', ['a', 'h']), ...Array.from('abcdefgh', n => task(n))])
    await room.wait(signal, 0, true)
    room.post('core', 'all', 'again'); await room.wait(signal, 0, true)
    assert.equal(peak, parallel); assert.equal(room.turns, 18); assert.equal(room.followUpsLeft, 9)
    assert(room.people.every(p => p.state === 'done'))
  }
})

test('Maximum reserves one read-only reviewer, requires a fresh inspection, and limits retries', async () => {
  const room = team(async (_, p) => {
    if (p.turns !== 2) p.inspected = true
    return ['REVIEW_FIX\nMissing case', 'REVIEW_OK\nNo fresh read', 'REVIEW_OK', 'REVIEW_OK\nChecked', 'REVIEW_OK\nAgain'][p.turns - 1]
  })
  room.reserveReview = true
  assert.throws(() => room.add(Array.from('abcdefghi', n => task(n))), /Maximum/)
  room.add(Array.from('abcdefgh', n => task(n))); assert.throws(() => room.review('cart'), /swarm_wait/)
  await room.wait(signal, 0, true)
  for (const verdict of ['changes', 'changes', 'changes', 'approved', 'approved']) {
    room.review('cart'); await room.wait(signal, 0, true)
    assert.equal(room.read().review, verdict); assert.deepEqual(room.reviewer.files, [])
  }
  assert.equal(room.people.length, 9); assert.equal(room.turns, 13); assert.equal(room.followUpsLeft, 14)
  assert.throws(() => room.review('again'), /недоступно/)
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
  assert.deepEqual(room.post('qa', '@role:разработчик', 'fix'), { sent: ['api', 'web'] })
  room.post('user', '@api', 'one')
  room.post('qa', 'api', 'two')
  await room.wait(signal, 0, true)
  assert.deepEqual(calls.slice(3), [['api', 'fix'], ['web', 'fix'], ['api', 'one', 'two']])
  assert.deepEqual(room.post('web', '@all', 'review'), { sent: ['api', 'qa', 'core'], boardOnly: true })
  assert.deepEqual(room.post('core', 'api', 'FYI', false), { sent: ['api'], boardOnly: true })
  assert.equal(room.busy, false)
  assert.equal(calls.length, 6)
  assert.throws(() => room.post('web', '@web', 'self'))
  await room.wait(signal, 0, true)
  assert.equal(room.listeners.size, 0)
})

test('peer review loops hand unanswered requests to the coordinator without losing results', async () => {
  const room = team(async (room, p) => {
    const other = p.name === 'a' ? 'b' : 'a'
    await Promise.resolve()
    room.post(p.name, other, 'again')
    return 'ok'
  })
  room.add([task('a'), task('b')])
  await room.wait(signal, 0, true)
  assert.equal(room.turns, 10)
  assert.ok(room.people.every(p => p.state === 'done' && p.result.text === 'ok' && !p.inbox.length))
  assert.ok(!room.posts.some(p => p.kind === 'error'))
  assert.ok(room.posts.some(p => p.kind === 'handoff' && p.to.includes('core') && p.text.includes('again')))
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

test('nine successful workers stay done when the coordinator runs out of follow-ups', async () => {
  const room = team()
  room.add(Array.from('abcdefghi', name => task(name)))
  for (let i = 0; i < 2; i++) {
    await room.wait(signal, 0, true)
    room.post('core', 'all', 'review')
  }
  await room.wait(signal, 0, true)
  const cursor = room.posts.length
  const receipt = room.post('core', 'all', 'check integration')
  assert.equal(room.turns, 27)
  assert.equal(room.read().followUpsLeft, 0)
  assert.equal(room.busy, false)
  assert.deepEqual(receipt, { sent: [], deferred: Array.from('abcdefghi'), forwardedTo: 'core' })
  assert.ok(room.people.every(p => p.state === 'done' && p.result.text === p.name && !p.inbox.length))
  const page = room.read(cursor)
  assert.equal(page.posts.length, 1)
  assert.equal(page.posts[0].kind, 'handoff')
  assert.match(page.posts[0].text, /check integration/)
})

test('the last follow-up can merge pending messages without starving late initial assignments', async () => {
  const calls = []
  let release
  const room = team(async (_, p, inputs) => {
    calls.push([p.name, ...inputs.map(x => x.text)])
    if (p.name === 'a' && p.turns === 4) await new Promise(resolve => { release = resolve })
    return p.name
  })
  room.add(Array.from('abcde', n => task(n)))
  await room.wait(signal, 0, true)
  for (let i = 0; i < 2; i++) {
    room.post('core', 'all', 'round ' + i)
    await room.wait(signal, 0, true)
  }
  room.post('core', 'all', 'round 2')
  // a is still working, b and c consume the next two slots, one remains.
  room.post('core', 'b', 'verify')
  room.post('core', 'c', 'verify')
  assert.equal(room.followUpsLeft, 1)
  room.post('user', 'a', 'last')
  assert.equal(room.followUpsLeft, 0)
  assert.deepEqual(room.post('user', 'a', 'merged'), { sent: ['a'] })
  const wait = room.wait(signal, room.posts.length, true, true)
  assert.deepEqual(room.post('user', 'd', 'also check'), { sent: [], deferred: ['d'], forwardedTo: 'core' })
  await wait
  assert.equal(room.busy, true)
  room.add(Array.from('fghi', n => task(n, ['a'])))
  room.post('user', 'i', 'first turn note')
  release()
  await room.wait(signal, 0, true)
  assert.equal(room.turns, 27)
  assert.ok(room.people.every(p => p.state === 'done' && p.turns <= 5))
  assert.deepEqual(calls.filter(([n]) => n === 'a').at(-1), ['a', 'last', 'merged'])
  assert.deepEqual(calls.at(-1), ['i', 'a', 'first turn note'])
})

test('an exhausted worker remains a valid dependency while other workers can still respond', async () => {
  const room = team(async (_, p, inputs) => p.name === 'qa' ? inputs[0].text : p.name + p.turns)
  room.add([task('a')])
  for (let i = 0; i < 4; i++) {
    await room.wait(signal, 0, true)
    room.post('core', 'a', 'check')
  }
  await room.wait(signal, 0, true)
  room.add([task('b')])
  await room.wait(signal, 0, true)
  assert.deepEqual(room.post('user', 'all', 'verify'), { sent: ['b'], deferred: ['a'], forwardedTo: 'core' })
  room.add([task('qa', ['a'])])
  await room.wait(signal, 0, true)
  assert.deepEqual(room.people.map(p => p.result.text), ['a5', 'b2', 'a5'])
  assert.ok(room.people.every(p => p.state === 'done'))
})

test('failed workers can be replaced', async () => {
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
