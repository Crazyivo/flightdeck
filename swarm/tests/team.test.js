import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { fileKey, RecoverableError, Team } from '../team.js'
import { checkPatch } from '../server.js'

const task = (name, after = [], files = []) => ({ name, role: 'Разработчик', focus: name, after, files, brief: `Проверь ${name}` })
const signal = new AbortController().signal
function team(execute = async (_, p) => p.name) {
  const room = new Team('test', { directory: process.cwd(), notify() {}, execute })
  room.begin()
  return room
}

test('a free reader researches the optional question without taking the owner’s files or changing dependencies', async () => {
  const owner = Promise.withResolvers()
  const room = team(async (_, p) => p.name === 'writer' ? owner.promise : p.brief)
  room.parallel = 2
  room.add([{ ...task('writer', [], ['cart.js']), assist: 'Find callers of cart' }, task('reader'), task('qa', ['writer'])])
  await tick()
  const [writer, helper, qa] = room.people
  assert.equal(helper.turns, 2); assert.equal(helper.helping, 'writer'); assert.deepEqual(helper.keys, [])
  assert.deepEqual(writer.keys, ['cart.js']); assert.equal(qa.turns, 0)
  assert(room.posts.some(p => p.kind === 'notice' && p.to.includes('writer') && p.text === writer.assist))
  owner.resolve('implemented'); await room.wait(signal, 0, true)
  assert.equal(qa.dependencies[0].text, 'implemented')
  assert.deepEqual(room.snapshot().progress, { total: 4, completed: 4 })
})

test('user-fixed effort cannot be raised on a stall or reset by automatic reuse', async () => {
  const room = team(); room.efforts = ['low','max']
  room.add([{ ...task('reader'), effort: 'low', effortLocked: true }])
  assert.throws(() => room.setEffort('reader', 'max', 'change'))
  await room.wait(signal, 0, true)
  assert.throws(() => room.reassign('reader', { brief: 'new', effort: 'max' }))
  room.reassign('reader', { brief: 'new' })
  room.interruptFailedRun(room.people[0], 'loop', true, 0, true)
  assert.equal(room.people[0].effort, 'low'); room.stop()
})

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

test('a live team expands from three to six, fills newly available slots and never interrupts earlier work', async t => {
  const gate = Promise.withResolvers(), started = []
  const room = team(async (_, p) => { started.push(p.name); await gate.promise; return p.name })
  t.after(() => room.stop())
  room.reserveReview = true
  room.parallel = 3
  assert.deepEqual(room.read().slots, { used: 0, limit: 8, available: 8, running: 0, free: 3, reserved: true })
  assert.equal(room.snapshot().reviewPending, true)
  room.add(Array.from('abc', n => task(n)))
  const original = room.people.map(p => p.controller)
  room.add(Array.from('def', n => task(n)), undefined, false, 'Три независимые проверки')
  assert.deepEqual(started, [...'abc'])
  room.parallel = 6
  assert.deepEqual(started, [...'abcdef'])
  assert.ok(original.every((c, i) => c === room.people[i].controller && !c.signal.aborted))
  room.parallel = 1
  assert.deepEqual(room.snapshot().slots, { used: 6, limit: 8, available: 2, running: 6, free: 0, reserved: true })
  room.parallel = 8
  room.add([task('g'), { ...task('h'), reason: 'Остались два модуля' }])
  assert.deepEqual(started, [...'abcdefgh'])
  assert.throws(() => room.add([task('i')]), /Maximum/)
  const snap = room.snapshot()
  assert.equal(snap.peak, 8); assert.equal(snap.slots.available, 0)
  assert.deepEqual(snap.assignments.map(a => [a.kind, a.names.join(''), a.reason]),
    [['add', 'abc', ''], ['expand', 'def', 'Три независимые проверки'], ['expand', 'gh', 'Остались два модуля']])
  gate.resolve(); await room.wait(signal, 0, true)
  assert.equal(room.read().peak, 8); assert.equal(room.read().slots.running, 0)
  assert.equal(room.slots.available, 0); assert.equal(room.slots.free, 8)
  assert.equal(room.turns, 8); assert.equal(room.followUpsLeft, 18)
})

test('snapshots round-trip through JSON while queued, running, completed and reassigned, preserving zero timestamps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers())
  const room = team((room, p) => { p.tokens += 11; return gates[room.turns - 1].promise })
  const snapshot = () => {
    const value = room.snapshot()
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)))
    return value
  }
  room.parallel = 1
  room.add([task('a'), task('b')])
  const [a, b] = room.people, stale = a.progress
  const [running, waiting] = snapshot().people
  assert.equal(running.state, 'working'); assert.equal(running.startedAt, 0)
  assert.equal(waiting.state, 'waiting'); assert.equal(waiting.queuedAt, 0)
  assert.equal(a.queuedAt, 0); assert.equal(a.startedAt, 0); assert.equal(a.concurrent, 1)
  assert.equal(b.queuedAt, 0); assert.equal(b.startedAt, undefined); assert.equal(b.tokens, 0)
  assert.equal(a.progress(), false); assert.equal(a.firstTokenAt, undefined)
  t.mock.timers.tick(20); assert.equal(a.progress(true), true)
  assert.equal(snapshot().people[0].firstTokenAt, 20)
  t.mock.timers.tick(30); assert.equal(a.progress(true), false)
  gates[0].resolve('first'); await room.wait(signal)
  const prior = snapshot().people[0]
  assert.equal(prior.firstTokenAt, 20); assert.equal(prior.endedAt, 50)
  assert.equal(prior.tokens, 11); assert.equal(prior.turns, 1); assert.equal(b.startedAt, 50)
  t.mock.timers.tick(10); room.reassign('a', { brief: 'Новый этап' })
  assert.equal(snapshot().people[0].state, 'waiting')
  assert.equal(a.queuedAt, 60); assert.equal(a.startedAt, undefined); assert.equal(a.endedAt, undefined)
  t.mock.timers.tick(10); gates[1].resolve('second'); await room.wait(signal)
  assert.equal(snapshot().people[0].state, 'working')
  assert.equal(stale(true), false); assert.equal(a.firstTokenAt, undefined)
  assert.equal(a.startedAt, 70); assert.equal(a.progress(true), true)
  t.mock.timers.tick(10); gates[2].resolve('third'); await room.wait(signal, 0, true)
  const last = snapshot().people[0]
  assert.equal(last.state, 'done')
  assert.equal(last.tokens, 22); assert.equal(last.turns, 2); assert.equal(last.assignmentTurn, 2)
  assert.equal(room.snapshot().tokens, 33)
  assert.equal(last.firstTokenAt, 70); assert.equal(last.endedAt, 80); assert.equal(prior.endedAt, 50)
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

test('the final reviewer is isolated from worker messages, role requests and coordinator broadcasts', async () => {
  const room = team()
  room.add([task('author')]); await room.wait(signal, 0, true)
  room.review('Check output'); await room.wait(signal, 0, true)
  const reviewer = room.reviewer
  for (const target of [reviewer.name, 'role:' + reviewer.role]) {
    assert.throws(() => room.post('author', target, 'peer message'), /Нет доступных/)
  }
  assert.deepEqual(room.post('author', 'all', 'notice').sent, ['core'])
  assert.deepEqual(room.post('core', 'all', 'follow up').sent, ['author'])
  await room.wait(signal, 0, true)
  assert.equal(reviewer.turns, 1)
  room.post('user', reviewer.name, 'Review this case too'); await room.wait(signal, 0, true)
  assert.equal(reviewer.turns, 2)
})

test('review runs alone even in a growing team, queued requests survive and new writes invalidate approval', async t => {
  const gate = Promise.withResolvers(), runs = []
  const room = team(async (room, p, inputs) => {
    runs.push([p.name, room.running, ...inputs.map(x => x.text)])
    if (p !== room.reviewer) return 'done'
    p.inspected = true
    await gate.promise
    return 'REVIEW_OK\nChecked'
  })
  t.after(() => room.stop())
  room.needsReview = true
  assert.equal(room.read().reviewPending, true)
  room.reserveReview = true
  room.review('Inspect')
  const id = room.reviewer.name
  assert.equal(room.snapshot().reviewPending, false); assert.equal(room.slots.used, 0); assert.equal(room.slots.free, 0)
  room.add([task('author', [], ['code.js'])]); room.post('core', 'author', 'note')
  assert.deepEqual(runs, [[id, 1]])
  gate.resolve(); await room.wait(signal, 0, true)
  assert.deepEqual(runs[1], ['author', 1, 'note']); assert.equal(room.reviewState, 'changes')
  assert.throws(() => room.reassign(id, { brief: 'new' }))
  assert.throws(() => room.reassign('author', { brief: 'new', after: [id] }))
  assert.throws(() => room.add([task('peer', [id])]))
  assert.throws(() => room.post(id, 'author', 'secret'))
  room.review('Check again'); await room.wait(signal, 0, true)
  assert.equal(room.reviewState, 'approved')
  room.reassign('author', { brief: 'Adjust the code' })
  assert.equal(room.reviewState, 'changes')
  room.post('user', id, 'Check the latest version')
  assert.equal(room.reviewer.state, 'waiting')
  await room.wait(signal, 0, true)
  assert.equal(room.reviewState, 'approved'); assert.equal(room.peak, 1)
  assert.deepEqual(runs.at(-1), [id, 1, 'Check the latest version'])
})

test('review requests wait for both active writes and cancelled writers to settle', async t => {
  const writer = Promise.withResolvers(), reviews = []
  const room = team((room, p, inputs) => {
    if (p !== room.reviewer) return writer.promise
    reviews.push(inputs.map(x => x.text))
    p.inspected = true
    return 'REVIEW_OK\nChecked'
  })
  t.after(() => room.stop())
  room.review('Initial review'); await room.wait(signal, 0, true)
  room.add([task('writer', [], ['code.js'])])
  room.writes = new Map([['edit', 'code.js']])
  room.post('user', room.reviewer.name, 'New review')
  room.kill('writer')
  room.writes.clear(); room.schedule()
  assert.equal(room.reviewer.state, 'waiting'); assert.deepEqual(reviews, [[]])
  writer.resolve('discard'); await room.wait(signal, 0, true)
  assert.deepEqual(reviews, [[], ['New review']]); assert.equal(room.reviewState, 'approved')
  room.writes.set('edit', 'code.js')
  room.post('core', room.reviewer.name, 'After edit')
  assert.equal(room.reviewer.state, 'waiting'); assert.equal(room.reviewer.turns, 2)
  room.writes.clear(); room.schedule(); await room.wait(signal, 0, true)
  assert.deepEqual(reviews.at(-1), ['After edit'])
})

test('a stuck cancelled writer blocks review with a bounded wait and no extra turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const room = team(() => new Promise(() => {}))
  room.add([task('writer', [], ['code.js'])])
  room.kill('writer'); room.review('Review code.js')
  assert.equal(room.reviewer.state, 'waiting')
  t.mock.timers.tick(300_000); await room.wait(signal, 0, true)
  assert.equal(room.reviewState, 'error'); assert.equal(room.turns, 1)
  assert.match(room.posts.at(-1).text, /подтвердить остановку/)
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

test('reassignment validates the whole graph and transfers only declared files in one commit', async () => {
  const calls = []
  const room = team(async (_, p, inputs) => {
    p.sessionID ??= `session:${p.name}`
    calls.push([p.name, p.brief, inputs.map(post => post.text)])
    return p.name + p.turns
  })
  room.add([task('worker', [], ['old.js']), task('a', [], ['a.js', 'keep.js']), task('b', [], ['b.js']),
    task('qa', ['worker']), task('report', ['qa'])])
  assert.throws(() => room.reassign('worker', { brief: 'busy' }))
  await room.wait(signal, 0, true)
  const [worker, a, b] = room.people, { controller, sessionID } = worker
  const before = room.snapshot(), update = { brief: 'Объедини модули', focus: 'Интеграция', files: ['./a.js', 'b.js'],
    transferFrom: ['a', 'b'], after: ['a', 'b'], reason: 'Оба модуля готовы' }
  for (const invalid of [
    { transferFrom: [] }, { transferFrom: ['a'] }, { transferFrom: ['a', 'b', 'qa'] }, { transferFrom: ['a', 'a'] },
    { files: ['a.js', 'b.js', './b.js'] }, { files: ['a.js', '../outside'] }, { name: 'new' }, { reason: 'x'.repeat(301) },
    { after: ['missing'] }, { after: ['worker'] }, { after: ['report'] }, { focus: 'qa' },
  ]) {
    assert.throws(() => room.reassign('worker', { ...update, ...invalid }))
    assert.deepEqual(room.snapshot(), before)
  }
  assert.throws(() => room.reassign('qa', { brief: 'write', files: ['new.js'] }), /чтения/)
  assert.throws(() => room.reassign('qa', update), /чтения/)
  assert.throws(() => room.reassign('worker', { brief: 'ПРОВЕРЬ   worker!', focus: 'another' }), /уже/)
  assert.deepEqual(room.snapshot(), before)
  room.reassign('worker', update)
  assert.equal(room.people[0], worker); assert.equal(worker.controller, controller); assert.equal(worker.sessionID, sessionID)
  assert.deepEqual(a.files, ['keep.js']); assert.deepEqual(a.keys, ['keep.js'])
  assert.deepEqual(b.files, []); assert.deepEqual(b.keys, [])
  assert.deepEqual(worker.files, update.files); assert.deepEqual(worker.keys, ['a.js', 'b.js'])
  assert.equal(worker.result, undefined); assert.equal(room.followUpsLeft, 17)
  assert.deepEqual(calls.at(-1), ['worker', update.brief, ['a1', 'b1']])
  await room.wait(signal, 0, true)
  assert.equal(worker.result.text, 'worker2')
  const { assignments } = room.snapshot()
  assert.equal(assignments[1].kind, 'reassign'); assert.equal(assignments[1].reason, update.reason)
  assert.deepEqual(assignments[1].transferFrom, ['a', 'b'])
  assert.deepEqual(assignments[0].tasks[1].files, ['a.js', 'keep.js'])
  room.post('core', 'a', 'check'); await room.wait(signal, 0, true)
  assert.throws(() => checkPatch(process.cwd(), a.keys, { patchText: '*** Update File: a.js' }))
  assert.equal(room.slots.used, 5); assert.equal(room.slots.limit, 9)
})

test('reused workers wait for real results, including new work behind them in the roster', async t => {
  const gate = Promise.withResolvers(), runs = []
  const room = team(async (_, p, inputs) => {
    runs.push([p.name, ...inputs.map(x => x.text)])
    if (p.name === 'source') await gate.promise
    return `${p.name}:${p.turns}`
  })
  t.after(() => room.stop())
  room.add([task('a', [], ['a.js']), task('b')]); await room.wait(signal, 0, true)
  room.add([task('source', [], ['source.js'])])
  const take = { brief: 'Transfer', files: ['source.js'], transferFrom: ['source'] }
  assert.throws(() => room.reassign('a', take))
  room.reassign('b', { brief: 'Use source', after: ['source'] })
  room.reassign('a', { brief: 'Use b', after: ['b'] })
  room.post('core', 'a', 'Additional constraint')
  assert.equal(room.followUpsLeft, 16); assert.equal(runs.length, 3)
  assert.throws(() => room.add([{ ...task('copy', ['source']), brief: 'use   source!' }]), /@b/)
  gate.resolve(); await room.wait(signal, 0, true)
  assert.deepEqual(runs.slice(3), [['b', 'source:1'], ['a', 'b:2', 'Additional constraint']])
  assert.equal(room.followUpsLeft, 16)
  room.kill('source')
  assert.throws(() => room.reassign('a', take))
  assert.throws(() => room.reassign('a', { ...take, transferFrom: [] }))
})

test('a waiting dependency keeps the original assignment when its worker is reused, busy or failed', async t => {
  for (const outcome of ['success', 'failure', 'running']) {
    const first = Promise.withResolvers(), second = Promise.withResolvers(), c = Promise.withResolvers(), runs = []
    const room = team((_, p, inputs) => {
      if (p.name === 'a') return p.assignmentTurn === 1 ? first.promise : second.promise
      if (p.name === 'c') return c.promise
      runs.push([p.name, ...inputs.map(x => x.text)])
      return p.name
    })
    t.after(() => room.stop())
    room.add([task('b', ['a', 'c']), task('a', [], ['a.js']), task('c')])
    first.resolve('original'); await room.wait(signal)
    assert.throws(() => room.reassign('a', { brief: 'Cycle', after: ['b'] }), /циклическая/)
    room.reassign('a', { brief: 'Unrelated task' })
    room.add([task('d', ['a'])])
    const state = id => room.people.find(p => p.name === id).state
    if (outcome !== 'running') {
      if (outcome === 'failure') second.reject(Error('failed'))
      else second.resolve('replacement')
      await room.wait(signal)
      assert.equal(state('b'), 'waiting')
    }
    c.resolve('other source')
    if (outcome === 'running') {
      await room.wait(signal)
      assert.deepEqual(runs, [['b', 'original', 'other source']])
      assert.equal(state('a'), 'working'); assert.equal(state('d'), 'waiting')
      second.resolve('replacement')
    }
    await room.wait(signal, 0, true)
    assert.equal(state('b'), 'done')
    assert.deepEqual(runs.filter(([name]) => name === 'b'), [['b', 'original', 'other source']])
    assert.equal(state('d'), outcome === 'failure' ? 'error' : 'done')
    assert.deepEqual(runs.filter(([name]) => name === 'd'), outcome === 'failure' ? [] : [['d', 'replacement']])
  }
})

test('failed new dependencies propagate through earlier assignments without spending their reserved turns', async () => {
  const room = team(async (_, p) => {
    if (p.name === 'source') throw Error('failed')
    return p.name
  })
  room.add([task('a'), task('b')]); await room.wait(signal, 0, true)
  room.add([task('source')])
  room.reassign('b', { brief: 'Wait', after: ['source'] })
  room.reassign('a', { brief: 'Wait', after: ['b'] })
  await room.wait(signal, 0, true)
  assert.ok(room.people.every(p => p.state === 'error' && p.endedAt !== undefined && p.turns === 1))
  assert.equal(room.followUpsLeft, 18); assert.equal(room.turns, 3)
  assert.throws(() => room.reassign('b', { brief: 'Failed target' }))
})

test('reassignments share the original per-worker and team budgets, even while queued', async () => {
  const room = team()
  room.add(Array.from('abcdefghi', n => task(n))); await room.wait(signal, 0, true)
  room.post('core', 'all', 'round two'); await room.wait(signal, 0, true)
  for (const n of 'abcdefgh') room.reassign(n, { brief: 'Third pass ' + n })
  room.reassign('i', { brief: 'Third pass i', after: ['h'] })
  assert.equal(room.followUpsLeft, 0); assert.equal(room.people.at(-1).state, 'waiting')
  assert.deepEqual(room.post('core', 'i', 'note'), { sent: ['i'] })
  assert.deepEqual(room.post('core', 'a', 'more').deferred, ['a'])
  await room.wait(signal, 0, true)
  assert.equal(room.turns, 27); assert.equal(room.followUpsLeft, 0)
  assert.throws(() => room.reassign('i', { brief: 'too many' }), /лимит/)
  const one = team()
  one.add([task('a')])
  for (let i = 0; i < 4; i++) {
    await one.wait(signal, 0, true)
    one.reassign('a', { brief: `new ${i}` })
  }
  await one.wait(signal, 0, true)
  assert.equal(one.turns, 5); assert.throws(() => one.reassign('a', { brief: 'sixth' }), /лимит/)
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

test('kill and timeout refresh a shrinking 3→1 limit before dispatch, even if another worker finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const interrupt of ['kill', 'timeout']) {
    const gates = { a: Promise.withResolvers(), b: Promise.withResolvers(), c: Promise.withResolvers() }
    const policy = Promise.withResolvers(), starts = [], calls = []
    const room = team((_, p, inputs, signal) => {
      starts.push(p.name)
      if (p.name === 'd') return 'last'
      signal.addEventListener('abort', () => gates[p.name].resolve('late'), { once: true })
      return gates[p.name].promise
    })
    t.after(() => room.stop())
    let refreshed
    room.host.refresh = current => {
      calls.push(current.sessionID)
      refreshed = policy.promise.then(n => { current.parallel = n })
      return refreshed
    }
    room.parallel = 3
    room.add(Array.from('abcd', n => task(n)))
    assert.deepEqual(starts, [...'abc']); assert.deepEqual(calls, [])
    if (interrupt === 'kill') room.kill('a')
    else {
      t.mock.timers.tick(240_000); room.people[1].progress(); room.people[2].progress()
      t.mock.timers.tick(60_000)
    }
    assert.deepEqual(calls, ['test']); assert.deepEqual(starts, [...'abc'])
    assert.equal(room.slots.running, 2); assert.equal(room.slots.free, 0)
    room.post('core', 'd', 'Keep waiting')
    gates.b.resolve('b'); await room.wait(signal)
    assert.equal(room.slots.running, 1); assert.deepEqual(starts, [...'abc'])
    policy.resolve(1); await refreshed
    assert.equal(room.parallel, 1); assert.equal(room.people[3].state, 'waiting')
    if (interrupt === 'timeout') room.kill('a')
    gates.c.resolve('c'); await room.wait(signal, 0, true)
    assert.deepEqual(starts, [...'abcd']); assert.deepEqual(calls, ['test'])
    assert.equal(room.people[3].state, 'done'); assert.equal(room.peak, 3)
  }
})

test('interrupt dispatch is synchronous without refresh and recovers from an unavailable policy', async () => {
  for (const refresh of [undefined, async () => { throw Error('offline') }]) {
    const room = team((_, p) => p.name === 'a' ? new Promise(() => {}) : 'ok')
    room.host.refresh = refresh
    room.parallel = 1
    room.add([task('a'), task('b')])
    room.kill('a')
    assert.equal(room.people[1].state, refresh ? 'waiting' : 'working')
    await room.wait(signal, 0, true)
    assert.equal(room.people[1].result.text, 'ok')
  }
})

test('unconfirmed termination keeps the lock, then fails dependents without overlapping runs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const gate = Promise.withResolvers(), room = team(() => gate.promise)
  room.add([task('task', [], ['x.js']), task('qa', ['task'])])
  t.mock.timers.tick(300_000)
  assert.equal(room.busy, true); assert.equal(room.people[0].state, 'waiting')
  t.mock.timers.tick(300_000)
  await room.wait(signal, 0, true)
  assert.ok(room.people.every(p => p.state === 'error'))
  assert.equal(room.people[0].controller.signal.aborted, true)
  assert.match(room.posts[2].text, /За 5 минут/)
  assert.match(room.posts[3].text, /подтвердить остановку/)
  assert.throws(() => room.add([task('new', [], ['x.js'])]), /уже есть/)
  gate.resolve('late'); await tick(); t.mock.timers.tick(60_000)
  assert.equal(room.turns, 1); assert.equal(room.followUpsLeft, 18)
})

test('active work can finish after five minutes without buying extra turns or keeping stale timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let finish
  const room = team(() => new Promise(resolve => { finish = resolve }))
  room.add([task('a'), task('b')])
  const [a, b] = room.people
  const stale = a.progress
  t.mock.timers.tick(240_000); a.progress()
  t.mock.timers.tick(120_000)
  assert.equal(a.state, 'working'); assert.equal(b.state, 'waiting')
  // b got the last resolver. Stop this team to exercise cancellation as well.
  room.stop(); finish('late')
  assert.equal(a.progress, undefined)
  const second = team(() => new Promise(resolve => { finish = resolve }))
  second.add([task('c')])
  const [c] = second.people
  t.mock.timers.tick(290_000); c.progress(); t.mock.timers.tick(120_000)
  finish('done'); await second.wait(signal, 0, true)
  assert.equal(c.state, 'done'); assert.equal(c.turns, 1); assert.equal(second.followUpsLeft, 18)
  stale(); t.mock.timers.tick(1_000_000)
  assert.equal(second.posts.length, 2); assert.equal(c.progress, undefined)
})

test('two active writers survive 15 minutes; a loop with no file progress stalls at 45', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const finished = Promise.withResolvers(), room = team((_, p) => p.name === 'writer' ? new Promise(() => {}) : finished.promise)
  t.after(() => room.stop())
  room.add([task('writer', [], ['src/cart.js']), task('other', [], ['src/other.js'])])
  const [p, other] = room.people
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(240_000); p.progress(); other.progress() }
  assert.equal(room.running, 2); assert.equal(room.turns, 2)
  finished.resolve('done'); await tick(); assert.equal(other.state, 'done')
  for (let i = 4; i < 11; i++) { t.mock.timers.tick(240_000); p.progress() }
  t.mock.timers.tick(60_000)
  assert.equal(p.state, 'waiting'); assert(p.controller.signal.aborted)
  assert.match(room.posts.at(-1).text, /45 минут.*Автоповтор/)
  assert.equal(room.turns, 2); assert.equal(room.followUpsLeft, 17)
})

test('recovery keeps the original dependency, prompt and delivered requests, and waits for old writes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const gate = Promise.withResolvers(), calls = []
  const room = team((room, p, inputs) => {
    calls.push([p.name, ...inputs.map(x => x.text)])
    if (p.name === 'source') return p.turns === 1 ? 'original' : 'replacement'
    if (p.name === 'writer' && p.turns === 1) return gate.promise
    return 'integrated'
  })
  t.after(() => room.stop())
  room.add([task('source'), task('writer', ['source'], ['file.js']), task('qa', ['writer'])])
  room.post('user', 'writer', 'prompt'); await tick()
  const p = room.people[1], stale = p.progress
  room.post('core', 'writer', 'delivered'); p.delivered.push(...p.inbox.splice(0))
  room.post('user', 'writer', 'queued')
  assert.equal(room.followUpsLeft, 17)
  t.mock.timers.tick(300_000)
  assert.equal(room.followUpsLeft, 17); assert.equal(p.state, 'waiting')
  room.reassign('source', { brief: 'Another assignment' }); await tick()
  room.post('user', 'writer', 'during recovery')
  assert.throws(() => room.add([task('other', [], ['file.js'])]), /уже есть/)
  t.mock.timers.tick(10_000); assert.equal(calls.length, 3)
  gate.resolve('discard this'); await tick(); t.mock.timers.tick(4_999)
  assert.equal(calls.length, 3); assert.equal(stale(true), false)
  t.mock.timers.tick(1); await room.wait(signal, 0, true)
  assert.deepEqual(calls.slice(3), [['writer', 'original', 'prompt', 'delivered', 'queued', 'during recovery'], ['qa', 'integrated']])
  assert.equal(room.turns, 5); assert.equal(room.followUpsLeft, 16)
  assert(room.people.every(o => o.state === 'done'))
  assert(!room.posts.some(o => ['error', 'handoff'].includes(o.kind) || o.text === 'discard this'))
})

test('two bounded retries, then one handoff and one terminal failure for each affected assignment', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const room = team(async () => { throw new RecoverableError('offline') })
  room.add([task('a'), task('b', ['a'])]); room.post('user', 'a', 'please finish'); await tick()
  for (const delay of [5000, 20000]) {
    const before = room.turns
    t.mock.timers.tick(delay - 1); assert.equal(room.turns, before)
    t.mock.timers.tick(1); await tick(); assert.equal(room.turns, before + 1)
  }
  assert.equal(room.busy, false); assert.equal(room.turns, 3); assert.equal(room.followUpsLeft, 16)
  assert.deepEqual(room.people.map(p => p.state), ['error', 'error'])
  assert.equal(room.posts.filter(o => o.kind === 'handoff').length, 1)
  assert.equal(room.posts.filter(o => o.kind === 'error').length, 2)
  assert.match(room.posts.find(o => o.kind === 'error').text, /лимит повторов/i)
  t.mock.timers.tick(1_000_000); assert.equal(room.turns, 3)
})

test('kill and stop cancel pending retries; no new execution after a cancelled backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const cancel of [room => room.kill('a'), room => room.stop()]) {
    const room = team(async () => '')
    room.add([task('a')]); await tick(); assert.equal(room.followUpsLeft, 17)
    cancel(room); t.mock.timers.tick(500_000); await tick()
    assert.equal(room.turns, 1); assert.equal(room.people[0].state, 'stopped')
    assert.equal(room.followUpsLeft, 18)
  }
})

test('concurrent recovery respects queued turns, total and per-worker caps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const room = team(async (_, p) => p.turns === 3 ? '' : 'done')
  room.add(Array.from('abcdefghi', n => task(n))); await tick()
  room.post('core', 'all', 'second'); await tick()
  for (const name of 'abcdefgh') room.post('user', name, 'third')
  await tick()
  assert.equal(room.followUpsLeft, 0); assert.equal(room.turns, 26)
  assert.equal(room.people.filter(p => p.state === 'waiting').length, 1)
  t.mock.timers.tick(5000); await tick(); assert.equal(room.turns, 27)
  assert.equal(room.followUpsLeft, 0); assert.equal(room.busy, false)
  const one = team(async (_, p) => p.turns >= 4 ? '' : 'done')
  one.add([task('writer')]); await tick()
  for (let i = 0; i < 3; i++) { one.post('user', 'writer', 'new'); await tick() }
  t.mock.timers.tick(5000); await tick()
  assert.equal(one.turns, 5); assert.equal(one.people[0].state, 'error')
  assert.equal(one.followUpsLeft, 14)
})

test('direct requests reach the coordinator once when a restart is unsafe', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const room = team(() => new Promise(() => {}))
  room.add([task('writer'), task('other')])
  room.post('user', 'writer', 'queued request')
  room.post('core', 'all', 'everyone')
  t.mock.timers.tick(300_000); t.mock.timers.tick(300_000)
  assert.deepEqual(room.post('core', '@writer', 'late request'), { sent: [], deferred: ['writer'], forwardedTo: 'core' })
  const forwarded = room.posts.filter(p => p.kind === 'handoff')
  assert.deepEqual(forwarded.map(p => [p.from, p.to, p.text.split('\n').at(-1)]),
    [['user', ['core'], 'queued request'], ['core', ['core'], 'late request']])
  assert.equal(room.turns, 2); assert.equal(room.followUpsLeft, 18); assert.equal(room.busy, false)
  assert.throws(() => room.post('user', 'typo', 'not a worker'))
})

test('a one-person broadcast or role message is not a duplicate direct request on timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const room = team(() => new Promise(() => {}))
  room.add([task('writer')])
  room.post('core', 'all', 'broadcast')
  room.post('core', 'role:Разработчик', 'group')
  room.post('user', '@writer', 'direct')
  t.mock.timers.tick(300_000); t.mock.timers.tick(300_000)
  const forwards = room.posts.filter(p => p.kind === 'handoff')
  assert.equal(forwards.length, 1); assert.match(forwards[0].text, /direct$/)
  assert.equal(room.turns, 1); assert.equal(room.followUpsLeft, 18)
})

test('in-turn requests merge after delivery and are handed off once on failure or cancellation', async () => {
  for (const kill of [true, false]) {
    const gate = Promise.withResolvers(), room = team(() => gate.promise)
    room.add([task('writer')])
    room.post('core', 'writer', 'first')
    room.post('core', 'all', 'group')
    const p = room.people[0]
    p.delivered.push(...p.inbox.splice(0))
    assert.equal(room.followUpsLeft, 18)
    assert.deepEqual(room.post('core', 'writer', 'first'), { sent: ['writer'], merged: true })
    room.post('user', 'writer', 'second')
    if (kill) room.kill('writer')
    gate.reject(Error('failure')); await room.wait(signal, 0, true)
    assert.deepEqual(room.posts.filter(p => p.kind === 'handoff').map(p => p.text.split('\n').at(-1)), ['first', 'second'])
    assert.equal(room.followUpsLeft, 18); assert.equal(p.delivered.length, 0); assert.equal(p.inbox.length, 0)
  }
})

test('a synchronous failure hands off the direct request removed by schedule exactly once', async () => {
  const runs = []
  const room = team((_, p, inputs) => {
    if (p.name === 'source') return 'answer'
    runs.push(inputs.map(post => post.text))
    throw Error('prompt failed')
  })
  room.add([task('source'), { ...task('writer', ['source']), role: 'Writer' }])
  room.post('core', 'writer', 'one request')
  assert.deepEqual(room.post('core', '@writer', 'one request'), { sent: ['writer'], merged: true })
  room.post('core', 'role:writer', 'group request')
  await room.wait(signal, 0, true)
  room.kill('writer')
  assert.deepEqual(runs, [['answer', 'one request', 'group request']])
  assert.deepEqual(room.posts.filter(p => p.kind === 'handoff').map(p => [p.to, p.deferred, p.text.split('\n').at(-1)]),
    [[['core'], ['writer'], 'one request']])
  assert.equal(room.messages, 2); assert.equal(room.turns, 2); assert.equal(room.followUpsLeft, 18)
})

test('an interrupted follow-up returns its prompt once, excluding successful earlier requests and late results', async () => {
  const gate = Promise.withResolvers(), runs = []
  const room = team((_, p, inputs) => {
    runs.push(inputs.map(x => x.text))
    return p.turns === 3 ? gate.promise : 'done'
  })
  room.add([task('writer')]); await room.wait(signal, 0, true)
  room.post('core', 'writer', 'completed'); await room.wait(signal, 0, true)
  room.post('user', 'writer', 'unfinished')
  assert.deepEqual(runs, [[], ['completed'], ['unfinished']])
  assert.deepEqual(room.people[0].delivered, [])
  room.kill('writer'); gate.resolve('late'); await gate.promise
  assert.deepEqual(room.posts.filter(p => p.kind === 'handoff').map(p => [p.from, p.to, p.text.split('\n').at(-1)]),
    [['user', ['core'], 'unfinished']])
  assert.equal(room.people[0].state, 'stopped'); assert.equal(room.turns, 3); assert.equal(room.followUpsLeft, 16)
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

test('only a successful replacement can transfer a failed owner’s paths', async () => {
  const room = team(async (_, p) => {
    if (p.name === 'failed') throw Error('failed')
    return p.name
  })
  room.add([task('failed', [], ['file.js']), task('helper', [], ['helper.js'])])
  await room.wait(signal, 0, true)
  const update = { brief: 'Integration', files: ['file.js'] }
  assert.throws(() => room.reassign('helper', update))
  assert.throws(() => room.reassign('helper', { ...update, transferFrom: ['failed'] }))
  room.add([task('replacement', [], ['file.js'])]); await room.wait(signal, 0, true)
  room.reassign('helper', { ...update, transferFrom: ['replacement'] }); await room.wait(signal, 0, true)
  assert.deepEqual(room.people.map(p => p.keys), [[], ['file.js'], []])
  assert.deepEqual(room.snapshot().assignments[0].tasks[0].files, ['file.js'])
})

test('duplicate pending requests merge by sender; after delivery a fresh review still runs', async () => {
  const gate = Promise.withResolvers(), inputs = []
  const room = team(async (_, p, batch) => { inputs.push(batch.map(x => x.from)); await gate.promise; return 'done' })
  room.add([task('a')])
  assert.throws(() => room.add([{ ...task('a'), name: 'other', focus: 'other' }]), /@a/)
  room.post('core', 'a', 'check')
  assert.deepEqual(room.post('core', '@a', 'check'), { sent: ['a'], merged: true })
  room.post('user', 'a', 'check'); room.post('user', 'a', 'check')
  assert.equal(room.messages, 3); assert.equal(room.snapshot().merged, 1)
  gate.resolve(); await room.wait(signal, 0, true)
  room.post('core', 'a', 'check'); await room.wait(signal, 0, true)
  assert.deepEqual(inputs, [[], ['core', 'user', 'user'], ['core']])
  assert.equal(room.turns, 3)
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
