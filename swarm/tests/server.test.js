import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import plugin from '../server.js'

const model = { providerID: 'local', id: 'test', variant: 'xhigh' }
const worker = { name: 'writer', role: 'Разработчик', focus: 'Список', brief: 'Измени список', files: ['list.ts'] }

// Use the same registration and call boundaries as the promise plugin SDK, with no provider.
async function setup(t, policy = async () => { throw Error('Accelerator unavailable') }) {
  const hooks = {}, tools = {}, sessions = new Map(), events = new EventEmitter()
  const interrupted = [], prompts = [], synthetic = [], changed = []
  const hook = (name, fn) => { hooks[name] = fn }
  const location = { directory: process.cwd() }
  let rpc
  const dispose = await plugin.setup({
    location,
    agent: { list: async () => ({ data: [{ id: 'build' }, { id: 'nested', mode: 'subagent' }] }) },
    rpc: Object.assign(() => ({ policy }), { register: (definition, methods) => {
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
      update: async ({ sessionID, archived }) => { sessions.get(sessionID).archived = archived },
      async prompt({ sessionID, text }) {
        const s = sessions.get(sessionID), msg = { id: `m${prompts.length}`, type: 'user', text }
        s.messages.push(msg)
        prompts.push({ sessionID, text })
        return msg
      },
      async wait({ sessionID }, { signal }) {
        const s = sessions.get(sessionID)
        if (s.blocked) await new Promise(resolve => {
          s.release = resolve
          signal.addEventListener('abort', resolve, { once: true })
        })
        s.messages.push({ id: `a${s.messages.length}`, type: 'assistant', finish: 'stop', content: [{ type: 'text', text: s.answer ?? 'ok' }] })
      },
      context: async ({ sessionID }) => sessions.get(sessionID).messages,
      interrupt: async ({ sessionID }) => interrupted.push(sessionID),
      synthetic: async input => synthetic.push(input),
    },
  })
  t.after(dispose)
  const context = sessionID => {
    const e = { sessionID, agent: 'build', model, system: [], tools: { ...tools, subagent: {}, read: {}, glob: {}, grep: {}, shell: {}, write: {} } }
    hooks.context(e)
    return e
  }
  const call = async (sessionID, name, input) => JSON.parse((await tools[name].execute(input,
    { sessionID, signal: new AbortController().signal })).content)
  const start = async () => {
    const { sessionID } = await rpc.start({ agent: 'build', model })
    hooks.prompt({ sessionID })
    context(sessionID)
    return sessionID
  }
  return { hooks, sessions, events, interrupted, prompts, synthetic, changed, rpc, context, call, start }
}

test('only the enabled chat gets coordinator tools; new turns reset the team', async t => {
  const h = await setup(t)
  await assert.rejects(h.rpc.start({ agent: 'nested', model }))
  const sessionID = await h.start()
  const other = await h.start()
  assert.ok(h.context(sessionID).tools.swarm)
  assert.ok(!h.context(sessionID).tools.subagent)
  await h.call(sessionID, 'swarm', { action: 'title', title: 'Прокрутка' })
  assert.equal((await h.rpc.state({ sessionID })).title, 'Прокрутка')
  assert.equal((await h.rpc.state({ sessionID: other })).title, '')
  h.events.emit('event', { type: 'session.execution.succeeded', data: { sessionID } })
  await tick()
  assert.equal((await h.rpc.state({ sessionID })).phase, 'done')
  h.hooks.prompt({ sessionID })
  assert.equal((await h.rpc.state({ sessionID })).phase, 'planning')
  await h.rpc.change({ sessionID, op: 'disable' })
  assert.ok(!h.context(sessionID).tools.swarm)
  assert.ok(h.context(sessionID).tools.subagent)
  assert.ok(h.context(other).tools.swarm)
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

test('Accelerator policy is applied once; the independent reviewer cannot edit or approve from a prior read', async t => {
  const calls = [], h = await setup(t, async ({ sessionID }) => {
    calls.push(sessionID); return { mode: 'maximum', parallel: 6 }
  })
  const owner = await h.start()
  const ask = () => h.call(owner, 'swarm', { action: 'review', brief: 'Review list.ts' })
  assert.equal((await ask()).parallel, 6); await tick()
  const sessionID = h.prompts[0].sessionID, s = h.sessions.get(sessionID)
  assert.equal((await h.rpc.state({ sessionID: owner })).reviewerID, sessionID)
  assert.deepEqual(Object.keys(h.context(sessionID).tools).sort(), ['glob', 'grep', 'read'])
  assert.match(h.context(sessionID).system[0].text, /independent reviewer/)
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
  assert.deepEqual(Object.keys(h.context(sessionID).tools).sort(), ['glob', 'grep', 'post_message', 'read', 'read_board', 'write'])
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
