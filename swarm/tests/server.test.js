import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import plugin from '../server.js'

const model = { providerID: 'local', id: 'test', variant: 'xhigh' }
const worker = { name: 'writer', role: 'Разработчик', focus: 'Список', brief: 'Измени список', files: ['list.ts'] }

// Use the same registration and call boundaries as the promise plugin SDK, with no provider.
async function setup(t, policy = async () => { throw Error('Accelerator unavailable') }, state = async () => ({})) {
  const hooks = {}, tools = {}, sessions = new Map(), events = new EventEmitter()
  const interrupted = [], prompts = [], synthetic = [], changed = []
  const hook = (name, fn) => { hooks[name] = fn }
  const location = { directory: process.cwd() }
  let rpc
  const dispose = await plugin.setup({
    location,
    agent: { list: async () => ({ data: [{ id: 'build' }, { id: 'nested', mode: 'subagent' }] }) },
    rpc: Object.assign(() => ({ policy, state }), { register: (definition, methods) => {
      assert.equal(definition.id, 'swarm')
      rpc = methods
      return { events: { emit: async (_, e) => changed.push(e.sessionID) } }
    } }),
    event: { async *subscribe({ signal, types }) {
      for await (const [e] of on(events, 'event', { signal })) if (types.includes(e.type)) yield e
    } },
    tool: { hook, transform: fn => fn({ add: spec => { tools[spec.name] = spec } }) },
    permission: { hook },
    session: {
      hook,
      async create(input) {
        const id = `s${sessions.size}`
        const data = { ...input, id, messages: [], blocked: true }
        sessions.set(id, data)
        return data
      },
      get: async ({ sessionID }) => sessions.get(sessionID),
      update: async ({ sessionID, archived }) => {
        const s = sessions.get(sessionID)
        if (s.archiveError) throw Error('archive unavailable')
        s.archived = archived
      },
      async prompt({ sessionID, text }) {
        const s = sessions.get(sessionID), msg = { id: `m${prompts.length}`, type: 'user', text }
        s.messages.push(msg)
        prompts.push({ sessionID, text })
        return msg
      },
      async wait({ sessionID }, { signal }) {
        const s = sessions.get(sessionID)
        if (s.waitError) throw Error('wait unavailable')
        if (s.blocked) await new Promise(resolve => {
          s.release = resolve
          signal.addEventListener('abort', resolve, { once: true })
        })
        s.messages.push({ id: `a${s.messages.length}`, type: 'assistant', finish: 'stop', tokens: s.tokens, content: [{ type: 'text', text: s.answer ?? 'ok' }] })
      },
      context: async ({ sessionID }) => {
        const s = sessions.get(sessionID)
        return s.compacted ? s.compacted(s.messages.at(-1)) : s.messages
      },
      interrupt: async ({ sessionID }) => {
        interrupted.push(sessionID)
        if (sessions.get(sessionID).interruptError) throw Error('interrupt unavailable')
        return { interrupted: true }
      },
      synthetic: async input => synthetic.push(input),
    },
  })
  t.after(dispose)
  const context = async (sessionID, agent = 'build') => {
    const e = { sessionID, agent, model, system: [], tools: { ...tools, subagent: {}, read: {}, glob: {}, grep: {}, shell: {}, write: {} } }
    await hooks.context(e)
    return e
  }
  const call = async (sessionID, name, input) => JSON.parse((await tools[name].execute(input,
    { sessionID, signal: new AbortController().signal })).content)
  const start = async () => {
    const { sessionID } = await rpc.start({ agent: 'build', model })
    hooks.prompt({ sessionID })
    await context(sessionID)
    return sessionID
  }
  return { hooks, sessions, events, interrupted, prompts, synthetic, changed, rpc, context, call, start }
}

test('only the enabled chat gets coordinator tools; new turns reset the team', async t => {
  const h = await setup(t)
  await assert.rejects(h.rpc.start({ agent: 'nested', model }))
  const sessionID = await h.start()
  const other = await h.start()
  assert.ok((await h.context(sessionID)).tools.swarm)
  assert.ok(!(await h.context(sessionID)).tools.subagent)
  await h.call(sessionID, 'swarm', { action: 'title', title: 'Прокрутка' })
  assert.equal((await h.rpc.state({ sessionID })).title, 'Прокрутка')
  assert.equal((await h.rpc.state({ sessionID: other })).title, '')
  h.events.emit('event', { type: 'session.execution.succeeded', data: { sessionID } })
  await tick()
  assert.equal((await h.rpc.state({ sessionID })).phase, 'done')
  h.hooks.prompt({ sessionID })
  assert.equal((await h.rpc.state({ sessionID })).phase, 'planning')
  await h.rpc.change({ sessionID, op: 'disable' })
  assert.ok(!(await h.context(sessionID)).tools.swarm)
  assert.ok((await h.context(sessionID)).tools.subagent)
  assert.ok((await h.context(other)).tools.swarm)
  assert.deepEqual(h.interrupted, [sessionID])
  assert.deepEqual(h.prompts, [])
})

test('adaptive capacity slows queued work without stopping active workers or losing the reserved review', async t => {
  let parallel = 2
  const h = await setup(t, async () => ({ parallel, adaptive: true, mode: 'maximum' })), owner = await h.start()
  const tasks = Array.from('abcd', name => ({ name, role: 'QA', focus: name, brief: 'Check ' + name }))
  await h.call(owner, 'swarm', { action: 'add', tasks }); await tick()
  assert.equal(h.prompts.length, 2)
  const finish = async i => { h.sessions.get(h.prompts[i].sessionID).release(); await tick() }
  parallel = 1; await finish(0); assert.equal(h.prompts.length, 2)
  await finish(1); assert.equal(h.prompts.length, 3); assert.equal(h.interrupted.length, 0)
  parallel = 3; await finish(2); await finish(3)
  assert.equal((await h.call(owner, 'swarm_wait', {})).parallel, 3)
  await assert.rejects(h.call(owner, 'swarm', { action: 'add', tasks: Array.from('efghi', name => ({ name, role: 'QA', focus: name, brief: name })) }), /Maximum/)
})

test('a kill and a concurrent completion both await the newest quiet policy before filling the queue', async t => {
  const normal = { mode: 'maximum', parallel: 3, adaptive: true }, pending = []
  let hold = false
  const h = await setup(t, async () => hold ? new Promise(resolve => pending.push(resolve)) : normal)
  const sessionID = await h.start()
  const tasks = Array.from('abcd', name => ({ name, role: 'QA', focus: name, brief: 'Check ' + name }))
  await h.call(sessionID, 'swarm', { action: 'add', tasks }); await tick()
  assert.equal(h.prompts.length, 3)
  hold = true
  await h.call(sessionID, 'swarm', { action: 'kill', name: 'a' })
  h.sessions.get(h.prompts[1].sessionID).release(); await tick()
  assert.equal(pending.length, 2)
  pending[0](normal); await tick()
  assert.equal(h.prompts.length, 3)
  pending[1]({ ...normal, parallel: 1 }); await tick()
  assert.equal(h.prompts.length, 3)
  assert.equal((await h.rpc.state({ sessionID })).parallel, 1)
  h.sessions.get(h.prompts[2].sessionID).release(); await tick()
  pending[2]({ ...normal, parallel: 1 }); await tick()
  assert.equal(h.prompts.length, 4)
})

test('Accelerator policy is applied once; the independent reviewer cannot edit or approve from a prior read', async t => {
  const calls = [], h = await setup(t, async ({ sessionID }) => {
    calls.push(sessionID); return { mode: 'maximum', parallel: 6 }
  })
  const owner = await h.start()
  const ask = () => h.call(owner, 'swarm', { action: 'review', brief: 'Review list.ts' })
  assert.equal((await ask()).parallel, 6); await tick()
  const sessionID = h.prompts[0].sessionID, s = h.sessions.get(sessionID)
  assert.equal((await h.rpc.state({ sessionID: owner })).reviewerID, sessionID)
  assert.deepEqual(Object.keys((await h.context(sessionID)).tools).sort(), ['glob', 'grep', 'read'])
  assert.match((await h.context(sessionID)).system[0].text, /independent reviewer/)
  assert.doesNotMatch(h.prompts[0].text, /Team:|Peer results/)
  await assert.rejects(h.call(sessionID, 'read_board', {}), /выключен/)
  await assert.rejects(h.call(sessionID, 'post_message', { to: 'core', text: 'Approval?' }), /выключен/)
  assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'read_board', input: {} }), /недоступен/)
  assert(s.permissions.some(p => p.action === 'edit' && p.effect === 'deny'))
  assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'write', input: { path: 'list.ts' } }))
  h.hooks['execute.before']({ sessionID, tool: 'read', input: { path: 'list.ts' } })
  h.hooks['execute.after']({ sessionID, tool: 'read', status: 'completed' })
  s.answer = 'REVIEW_OK\nVerified list.ts'; s.release()
  assert.equal((await h.call(owner, 'swarm_wait', {})).review, 'approved')
  await ask(); await tick()
  assert.match(h.prompts[1].text, /Review again/)
  h.hooks['execute.after']({ sessionID, tool: 'read', status: 'completed', result: { metadata: { type: 'directory' } } })
  h.hooks['execute.after']({ sessionID, tool: 'read', status: 'completed', result: { isError: true } })
  s.release()
  assert.equal((await h.call(owner, 'swarm_wait', {})).review, 'changes')
  assert.deepEqual(calls, [owner]); assert.equal(h.prompts[1].sessionID, sessionID)
})

test('workers inherit model and permissions, can only edit owned files, and stop with the parent', async t => {
  const h = await setup(t), owner = await h.start()
  const restriction = { action: 'edit', resource: '*', effect: 'ask' }
  h.sessions.get(owner).permissions = [restriction]
  await h.call(owner, 'swarm', { action: 'add', tasks: [worker] })
  await tick()
  const { sessionID } = h.prompts[0], s = h.sessions.get(sessionID)
  assert.equal(s.metadata.swarmOwner, owner)
  assert.deepEqual(s.model, model)
  assert.deepEqual(s.permissions[0], restriction)
  assert.deepEqual(Object.keys((await h.context(sessionID)).tools).sort(), ['glob', 'grep', 'post_message', 'read', 'read_board', 'write'])
  await assert.rejects(h.rpc.change({ sessionID, op: 'enable' }))
  await assert.rejects(h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }))
  const before = (tool, path) => h.hooks['execute.before']({ sessionID, tool, input: { path } })
  assert.throws(() => before('shell'))
  assert.throws(() => before('write', 'other.ts'))
  before('write', 'list.ts')
  assert.equal((await h.rpc.state({ sessionID: owner })).people[0].activity, 'Вносит изменения')
  h.hooks['execute.after']({ sessionID })
  const event = { sessionID, action: 'edit', effect: 'ask', resources: ['list.ts'] }
  h.hooks.evaluate(event)
  assert.equal(event.effect, 'ask')
  event.resources.push('other.ts')
  h.hooks.evaluate(event)
  assert.equal(event.effect, 'deny')
  const wait = h.call(owner, 'swarm_wait', {})
  await h.call(sessionID, 'post_message', { to: '@core', text: 'Уточни задачу' })
  assert.equal((await wait).posts.at(-1).text, 'Уточни задачу')
  const stopped = await h.rpc.change({ sessionID: owner, op: 'stop' })
  await tick()
  assert.equal(stopped.people[0].state, 'stopped')
  assert.deepEqual(h.interrupted, [owner, sessionID])
  assert.equal(s.archived, true)
  assert.ok(h.changed.every(id => id === owner))
})

test('coordinator and workers can edit independent paths, never a shared active path in either order', async t => {
  const h = await setup(t), sessionID = await h.start()
  const first = { sessionID, tool: 'write', input: { path: 'list.ts' }, id: 'first' }
  const before = h.hooks['execute.before']
  before(first)
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  const write = { ...first, sessionID: s.id, id: 'second' }
  assert.throws(() => before(write), /Координатор/)
  h.hooks['execute.after']({ ...first, status: 'completed' })
  before(write)
  before({ ...first, id: 'third', input: { path: 'other.ts' } })
  assert.throws(() => before({ ...first, tool: 'patch', input: { patchText: '*** Update File: a.ts\n*** Move to: list.ts' } }), /@writer/)
  h.hooks['execute.after']({ ...write, status: 'completed' })
  s.release(); await tick()
  before(first)
})

test('worker events and tools refresh only their own idle deadline, even with a queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const h = await setup(t, async () => ({ parallel: 2 })), owner = await h.start()
  const extra = name => ({ ...worker, name, focus: name, brief: `Проверь ${name}`, files: [] })
  await h.call(owner, 'swarm', { action: 'add', tasks: [worker, extra('second'), extra('third')] })
  await tick()
  const [a,b] = h.prompts.map(p => p.sessionID)
  t.mock.timers.tick(240_000)
  h.events.emit('event', { type: 'session.step.streamed', data: { sessionID: a } })
  h.events.emit('event', { type: 'session.step.ended', data: { sessionID: owner } })
  await tick(); t.mock.timers.tick(60_000); await tick()
  assert.deepEqual(h.interrupted, [b]); assert.equal(h.prompts.length, 3)
  const c = h.prompts[2].sessionID
  t.mock.timers.tick(180_000)
  h.hooks['execute.before']({ sessionID: a, tool: 'read', input: { path: 'list.ts' } })
  h.hooks['execute.after']({ sessionID: a, tool: 'read', status: 'completed' })
  t.mock.timers.tick(90_000)
  h.sessions.get(a).release(); h.sessions.get(c).release(); await tick()
  const result = await h.call(owner, 'swarm_wait', {})
  assert.deepEqual(result.members.map(p => p.state), ['done', 'error', 'done'])
  t.mock.timers.tick(1_000_000); assert.deepEqual(h.interrupted, [b])
})

test('a single slow streamed response survives five minutes and releases the stream listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const h = await setup(t), owner = await h.start()
  const before = h.events.listenerCount('event')
  await h.call(owner, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const { sessionID } = h.prompts[0]
  assert.equal(h.events.listenerCount('event'), before + 1)
  for (const type of ['session.step.first-token', 'session.reasoning.delta', 'session.tool.input.delta', 'session.text.delta']) {
    t.mock.timers.tick(180_000)
    h.events.emit('event', { type, data: { sessionID } }); await tick()
  }
  assert.deepEqual(h.interrupted, [])
  h.sessions.get(sessionID).release(); await tick()
  assert.equal((await h.call(owner, 'swarm_wait', {})).members[0].state, 'done')
  assert.equal(h.events.listenerCount('event'), before)
})

test('idle integrates unread results once; user feedback continues the same worker session', async t => {
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] })
  await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  const idle = () => h.hooks['experimental.idle']({ sessionID })
  const waiting = idle()
  s.blocked = false
  s.release()
  await waiting
  await idle()
  assert.equal(h.synthetic.length, 1)
  assert.match(h.synthetic[0].text, /"text":"ok"/)
  await h.rpc.change({ sessionID, op: 'post', to: 'writer', text: 'Перепроверь' })
  const page = await h.call(sessionID, 'swarm_wait', {})
  assert.equal(page.busy, false)
  assert.equal(h.prompts[1].sessionID, s.id)
  assert.match(h.prompts[1].text, /Перепроверь/)
  await idle()
  assert.equal(h.synthetic.length, 1)
  h.events.emit('event', { type: 'session.deleted', data: { sessionID } })
  await tick()
  assert.equal((await h.rpc.state({ sessionID })).enabled, false)
  assert.equal(s.archived, true)
})

test('a message to the coordinator reaches an early idle turn while the worker is still active', async t => {
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] })
  await tick()
  const waiting = h.hooks['experimental.idle']({ sessionID })
  await h.rpc.change({ sessionID, op: 'post', to: 'core', text: 'Нужна ещё одна проверка' })
  await tick()
  assert.equal(h.synthetic.length, 1)
  assert.match(h.synthetic[0].text, /Нужна ещё одна проверка/)
  assert.equal((await h.rpc.state({ sessionID })).people[0].state, 'working')
  await waiting
  const again = h.hooks['experimental.idle']({ sessionID })
  await tick()
  assert.equal(h.synthetic.length, 1)
  await h.rpc.change({ sessionID, op: 'stop' })
  await again
  assert.equal(h.synthetic.length, 1)
})

test('Maximum sizes from zero, expands 3→6 mid-turn and reuses a writer with a new exclusive scope', async t => {
  const h = await setup(t, async () => ({ mode: 'maximum', parallel: 8, adaptive: true })), owner = await h.start()
  const state = () => h.rpc.state({ sessionID: owner })
  assert.equal((await state()).slots.available, 8)
  assert.equal(h.prompts.length, 0)
  const add = async (names, reason) => {
    await h.call(owner, 'swarm', { action: 'add', reason, tasks: [...names].map(name => ({ ...worker, name,
      focus: name, brief: `Обнови ${name}`, files: [name + '.ts'] })) })
    await tick()
  }
  await add('abc', 'Три независимых модуля')
  const first = h.prompts.slice()
  assert.equal(first.length, 3)
  await add('def', 'Новые требования')
  assert.equal(h.prompts.length, 6)
  assert.deepEqual(h.prompts.slice(0, 3), first)
  assert.equal((await state()).peak, 6)
  assert.equal((await state()).assignments[1].reason, 'Новые требования')
  const [a, b] = first.map(p => h.sessions.get(p.sessionID))
  await h.call(owner, 'post_message', { to: 'a', text: 'Сохрани формат' })
  await h.call(b.id, 'post_message', { to: 'a', text: 'Согласован интерфейс', wake: false })
  const during = await h.context(a.id)
  assert.match(during.system[0].text, /Сохрани формат/)
  assert.match(during.system[0].text, /Согласован интерфейс/)
  assert.equal((await state()).followUpsLeft, 18)
  a.release(); b.release(); await tick()
  assert.equal(h.prompts.length, 6)
  await h.call(owner, 'swarm', { action: 'reassign', name: 'a', reason: 'Освободился',
    task: { brief: 'Исправь интерфейс', files: ['b.ts'], transferFrom: ['b'] } })
  await tick()
  assert.equal(h.prompts[6].sessionID, a.id)
  assert.match(h.prompts[6].text, /New assignment/)
  assert.doesNotMatch(h.prompts[6].text, /Follow-up|Обнови a/)
  const write = path => h.hooks['execute.before']({ sessionID: a.id, tool: 'write', input: { path } })
  assert.throws(() => write('a.ts')); write('b.ts')
  await h.call(owner, 'post_message', { to: 'a', text: 'Уточни поле цены' })
  await h.context(a.id)
  await h.call(owner, 'swarm', { action: 'kill', name: 'a' })
  assert.equal((await state()).posts.filter(p => p.kind === 'handoff' && p.text.includes('Уточни поле цены')).length, 1)
  assert.deepEqual(h.interrupted, [a.id])
})

test('streamed tokens and provider pressure gate new starts, recover and stay local to this chat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t, async () => ({ parallel: 5, adaptive: true })), owner = await h.start()
  const state = () => h.rpc.state({ sessionID: owner })
  const add = names => h.call(owner, 'swarm', { action: 'add', tasks: [...names].map(name =>
    ({ name, role: 'Reader', focus: name, brief: 'Read ' + name })) })
  await add('abc'); await tick()
  const emit = (i, type, receipt) => h.events.emit('event', { type, created: Date.now(), data: { sessionID: h.prompts[i].sessionID, ...receipt } })
  t.mock.timers.tick(200)
  for (const i of [1, 2]) emit(i, 'session.step.failed', { error: { type: 'APIError' } })
  const receipt = { tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 4 } }, assistantMessageID: 'a1' }
  for (const type of ['session.step.first-token', 'session.step.ended', 'session.step.ended', 'session.usage.updated']) emit(0, type, receipt)
  await tick(); await add('d'); await tick()
  assert.equal((await state()).parallel, 1)
  assert.equal((await state()).people[0].firstTokenAt, 1200)
  assert.equal((await state()).people[0].tokens, 17)
  assert.equal(h.prompts.length, 3)
  const other = await h.start()
  assert.equal((await h.rpc.state({ sessionID: other })).parallel, 5)
  for (const i of [1, 2]) emit(i, 'session.text.delta')
  await tick()
  assert.equal((await state()).parallel, 5)
  assert.equal(h.prompts.length, 4)
  assert.deepEqual(h.interrupted, [])
})

test('the final transcript reconciles delayed and duplicate usage across assignments', async t => {
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  s.tokens = { input: 14, output: 5, cache: { write: 1 } }
  const step = { sessionID: s.id, assistantMessageID: 'a1', tokens: s.tokens }
  h.events.emit('event', { type: 'session.step.ended', data: step }); await tick()
  s.release(); await tick()
  assert.equal((await h.rpc.state({ sessionID })).tokens, 20)
  await h.call(sessionID, 'swarm', { action: 'reassign', name: worker.name, task: { brief: 'Новая задача' } }); await tick()
  h.events.emit('event', { type: 'session.step.ended', data: step })
  s.messages.push({ type: 'assistant', id: 'tool-step', tokens: { output: 2 } })
  s.release(); await tick()
  assert.equal((await h.rpc.state({ sessionID })).tokens, 42)
})

test('only a finished, verified run with the same start time can advise a future team', async t => {
  const run = { started: 10, active: false, outcome: 'succeeded', complete: true, checks: [{ status: 'passed' }], elapsed: 350, tokens: 232 }
  const h = await setup(t, async () => ({ parallel: 3, adaptive: true }), async () => ({ run }))
  const { sessionID } = await h.rpc.start({ agent: 'build', model })
  const turn = async started => {
    h.sessions.get(sessionID).time = { busy: started }
    h.hooks.prompt({ sessionID })
    return (await h.context(sessionID)).system[0].text
  }
  const finish = async () => {
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    h.sessions.get(h.prompts.at(-1).sessionID).release(); await tick()
    h.events.emit('event', { type: 'session.execution.succeeded', data: { sessionID } }); await tick()
  }
  assert.doesNotMatch(await turn(9), /Similar verified tasks/)
  await finish()
  assert.doesNotMatch(await turn(10), /Similar verified tasks/)
  await finish()
  assert.match(await turn(11), /suggested workers if useful: 1/)
  await h.rpc.change({ sessionID, op: 'disable' }); await h.rpc.change({ sessionID, op: 'enable' })
  assert.doesNotMatch(await turn(12), /Similar verified tasks/)
})

test('a failed interruption keeps the file locked and review pending until the writer actually stops', async t => {
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  s.interruptError = s.archiveError = s.waitError = true
  await h.call(sessionID, 'swarm', { action: 'kill', name: worker.name }); await tick()
  await h.call(sessionID, 'swarm', { action: 'review', brief: 'Inspect list.ts' }); await tick()
  const write = id => h.hooks['execute.before']({ sessionID: id, tool: 'write', input: { path: 'list.ts' } })
  assert.throws(() => write(sessionID), /@writer/); assert.throws(() => write(s.id), /недоступен/)
  assert.equal((await h.rpc.state({ sessionID })).review, 'waiting')
  const ended = created => h.events.emit('event', { type: 'session.execution.interrupted', created, data: { sessionID: s.id } })
  ended(1); await tick(); assert.equal(h.prompts.length, 1)
  ended(Date.now()); await tick(); assert.equal(h.prompts.length, 2)
  assert.equal((await h.rpc.state({ sessionID })).review, 'working')
})

test('an initial wait error on a reassigned writer retains ownership until termination is confirmed', async t => {
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  s.release(); await tick()
  s.waitError = s.interruptError = true
  await h.call(sessionID, 'swarm', { action: 'reassign', name: worker.name, task: { brief: 'Update list again' } }); await tick()
  assert.deepEqual(h.interrupted, [s.id]); assert.equal((await h.rpc.state({ sessionID })).people[0].state, 'error')
  await h.call(sessionID, 'swarm', { action: 'review', brief: 'Inspect list.ts' }); await tick()
  assert.equal((await h.rpc.state({ sessionID })).review, 'waiting')
  assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'write', input: { path: 'list.ts' } }), /@writer/)
  h.events.emit('event', { type: 'session.execution.failed', created: Date.now(), data: { sessionID: s.id } }); await tick()
  assert.equal((await h.rpc.state({ sessionID })).review, 'working')
})

test('a completed review survives in-turn compaction; an older, interrupted or unrelated reply cannot pass', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 500 })
  const h = await setup(t)
  for (const scenario of ['current', 'old', 'interrupted', 'other', 'synthetic', 'missing', 'superseded']) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'review', brief: 'Inspect list.ts' }); await tick()
    const s = h.sessions.get(h.prompts.at(-1).sessionID)
    h.hooks['execute.after']({ sessionID: s.id, tool: 'read', status: 'completed', input: { path: 'list.ts' } })
    s.answer = 'REVIEW_OK\nInspect complete.'
    s.time = { busy: 501, idle: scenario === 'superseded' ? 900 : 600 }
    s.tokens = { input: 305 }
    s.compacted = last => [
      { type: scenario === 'missing' ? 'assistant' : 'compaction', status: 'completed', time: { created: scenario === 'old' ? 470 : 550 } },
      ...(scenario === 'other' ? [{ type: 'user', id: 'foreign' }] : []),
      ...(scenario === 'synthetic' ? [{ ...last, content: [{ type: 'text', text: 'REVIEW_FIX' }] }, { type: 'synthetic' }] : []),
      { ...last, tokens: { input: 5 }, time: { created: 580 } },
      { type: 'idle', outcome: scenario === 'interrupted' ? 'interrupted' : 'succeeded', time: { created: 600 } },
    ]
    s.release(); await tick()
    const state = await h.rpc.state({ sessionID })
    assert.equal(state.review, scenario === 'current' ? 'approved' : 'error', scenario)
    if (scenario === 'current') assert.equal(state.tokens, 305)
  }
})

test('Maximum idle review waits for integration receipts, reports once, and only repeats on a later edit', async t => {
  const run = { started: 20, active: true, review: 'pending', checks: [{ name: 'node --test', status: 'pending' }] }
  const h = await setup(t, async () => ({ mode: 'maximum', parallel: 8, adaptive: true }), async () => ({ run }))
  const { sessionID } = await h.rpc.start({ agent: 'build', model })
  h.sessions.get(sessionID).time = { busy: run.started }
  h.hooks.prompt({ sessionID }); await h.context(sessionID)
  const idle = () => h.hooks['experimental.idle']({ sessionID })
  const edit = () => h.hooks['execute.after']({ sessionID, tool: 'write', status: 'completed', input: { path: 'list.ts' } })
  edit(); await idle(); assert.equal(h.prompts.length, 0)
  run.checks[0].status = 'passed'
  for (const answer of ['REVIEW_FIX\nFix it', 'REVIEW_OK\nFixed']) {
    const waiting = idle(); await tick()
    const request = h.prompts.at(-1), s = h.sessions.get(request.sessionID)
    assert.match(request.text, /list.ts/); assert.match(request.text, /node --test/)
    assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'patch' }), /ревью/)
    h.hooks['execute.after']({ sessionID: s.id, tool: 'read', input: { path: 'list.ts' }, status: 'completed' })
    s.answer = answer; s.release(); await waiting; await idle()
    assert.equal((await h.rpc.state({ sessionID })).review, answer.startsWith('REVIEW_OK') ? 'approved' : 'changes')
    edit()
  }
  assert.equal(h.synthetic.length, 2)
  assert.equal(h.prompts[0].sessionID, h.prompts[1].sessionID)
  assert.match(h.synthetic[0].text, /REVIEW_FIX/)
  assert.match(h.synthetic[1].text, /REVIEW_OK/)
  assert.equal((await h.rpc.state({ sessionID })).review, 'changes')
})

test('review waits for writes and cannot approve by reading only an unrelated file or a previous round', async t => {
  const h = await setup(t), sessionID = await h.start()
  const ask = () => h.call(sessionID, 'swarm', { action: 'review', brief: 'Verify both modules' })
  const edit = { sessionID, tool: 'edit', input: { path: 'a.ts' }, id: 'write1' }
  h.hooks['execute.before'](edit)
  await assert.rejects(ask(), /завершения правок/)
  h.hooks['execute.after']({ ...edit, status: 'completed' })
  h.hooks['execute.after']({ sessionID, tool: 'patch', input: { patchText: '*** Update File: b.ts\n*** Move to: c.ts' }, status: 'completed' })
  for (const paths of [['other.ts'], ['a.ts', 'a.ts'], ['c.ts'], ['a.ts', 'c.ts']]) {
    await ask(); await tick()
    const s = h.sessions.get(h.prompts.at(-1).sessionID)
    for (const path of paths) h.hooks['execute.after']({ sessionID: s.id, tool: 'read', input: { path }, status: 'completed' })
    s.answer = 'REVIEW_OK\nChecked'; s.release()
    assert.equal((await h.call(sessionID, 'swarm_wait', {})).review, paths.join() === 'a.ts,c.ts' ? 'approved' : 'changes')
  }
})

test('AutoPilot idle backup checks phase, both budgets and eligible files before requesting review', async t => {
  const run = { started: 40, active: true, checks: [{ name: 'npm test', status: 'passed' }], review: 'pending',
    steps: 1, stepLimit: 20, used: 30, limit: 10000, phase: 'work' }
  const h = await setup(t, async () => ({ mode: 'maximum', parallel: 8, adaptive: true }), async () => ({ run }))
  const { sessionID } = await h.rpc.start({ agent: 'build', model })
  h.sessions.get(sessionID).time = { busy: run.started }
  h.hooks.prompt({ sessionID }); await h.context(sessionID, 'autopilot')
  const idle = () => h.hooks['experimental.idle']({ sessionID })
  for (const path of ['code.js', '.env', 'secrets.json', 'package-lock.json', 'README.md', 'user.pem', 'tmp/data.js', 'data.min.js',
    'secrets/log.js', 'private/deep/code.ts', 'config.env/dev.json', 'pnpm-lock.json', 'package-lock.yaml']) {
    h.hooks['execute.after']({ sessionID, tool: 'write', input: { path }, status: 'completed' })
  }
  await idle(); run.phase = 'check'; run.steps = 16; await idle()
  run.steps = 15; run.used = run.limit; await idle()
  assert.equal(h.prompts.length, 0)
  run.used = 30
  const waiting = idle(); await tick()
  assert.match(h.prompts[0].text, /code\.js/)
  assert.doesNotMatch(h.prompts[0].text, /\.env|secrets|private|package-lock|pnpm-lock|README|user\.pem|tmp\/data|data\.min/)
  h.sessions.get(h.prompts[0].sessionID).release(); await waiting
})

test('direct reviewer requests wait for concurrent writes and include the last completed edit in the new round', async t => {
  const h = await setup(t), sessionID = await h.start()
  const edit = id => ({ sessionID, id, tool: 'write', input: { path: id + '.js' } })
  const finish = id => h.hooks['execute.after']({ ...edit(id), status: 'completed' })
  finish('a')
  await h.call(sessionID, 'swarm', { action: 'review', brief: 'Read all' }); await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  const read = id => h.hooks['execute.after']({ ...edit(id), sessionID: s.id, tool: 'read', status: 'completed' })
  s.answer = 'REVIEW_OK\nReviewed'; read('a'); s.release(); await tick()
  for (const id of ['b', 'c']) h.hooks['execute.before'](edit(id))
  const to = (await h.rpc.state({ sessionID })).people[0].name
  const waiting = await h.rpc.change({ sessionID, op: 'post', to, text: 'Check again' })
  assert.equal(waiting.review, 'waiting'); finish('b'); await tick()
  assert.equal(h.prompts.length, 1)
  finish('c'); await tick(); assert.equal(h.prompts.length, 2)
  assert.match(h.prompts[1].text, /\["a\.js","b\.js","c\.js"\]/)
  read('a'); read('b'); s.release(); await tick()
  assert.equal((await h.rpc.state({ sessionID })).review, 'changes')
  h.hooks['execute.before'](edit('d'))
  await h.call(sessionID, 'post_message', { to, text: 'Repeat' }); await tick()
  assert.equal(h.prompts.length, 2)
  h.hooks['execute.after']({ ...edit('d'), status: 'error' }); await tick()
  assert.equal(h.prompts.length, 3)
  for (const id of ['a', 'b', 'c']) read(id)
  s.release(); await tick()
  assert.equal((await h.rpc.state({ sessionID })).review, 'approved')
})

test('broadcasts stay on the board and a capped user request reaches the coordinator exactly once', async t => {
  const h = await setup(t), sessionID = await h.start()
  const qa = { name: 'qa', role: 'QA', focus: 'Проверка', brief: 'Проверь список' }
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker, qa] })
  await tick()
  const [writer, reviewer] = h.prompts.map(p => h.sessions.get(p.sessionID))
  const info = await h.call(writer.id, 'post_message', { to: '@all', text: 'status', wake: true })
  assert.equal(info.boardOnly, true)
  const wait = h.call(sessionID, 'swarm_wait', {})
  writer.blocked = false
  writer.release()
  reviewer.release()
  assert.equal((await wait).busy, false)
  assert.equal(h.prompts.length, 2)
  const send = input => h.call(sessionID, 'post_message', { to: 'writer', text: 'check', ...input })
  assert.equal((await send({ wake: false })).boardOnly, true)
  assert.equal(h.prompts.length, 2)
  for (let i = 0; i < 4; i++) {
    assert.deepEqual((await send()).sent, ['writer'])
    await h.call(sessionID, 'swarm_wait', {})
  }
  const result = await h.rpc.change({ sessionID, op: 'post', to: 'writer', text: 'Нужна правка' })
  assert.equal(result.people[0].state, 'done')
  assert.equal(result.turns, 6)
  assert.equal(result.posts.at(-1).kind, 'handoff')
  await h.hooks['experimental.idle']({ sessionID })
  await h.hooks['experimental.idle']({ sessionID })
  assert.equal(h.synthetic.length, 1)
  assert.match(h.synthetic[0].text, /Нужна правка/)
  assert.equal(h.prompts.length, 6)
})
