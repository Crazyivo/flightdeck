import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import plugin from '../server.js'

const model = { providerID: 'local', id: 'test', variant: 'xhigh' }
const worker = { name: 'writer', role: 'Разработчик', focus: 'Список', brief: 'Измени список', files: ['list.ts'] }
const reader = { name: 'reader', role: 'Аналитик', focus: 'Схема', brief: 'Сверь схему' }
const variants = ['low', 'medium', 'high', 'xhigh', 'max']
const catalog = { list: async () => ({ data: [{ ...model, variants: variants.map(id => ({ id, settings: { reasoningEffort: id } })) }] }) }
function store() {
  const rows = new Map()
  return { rows, get: async k => structuredClone(rows.get(k)), set: async (k, value) => rows.set(k, structuredClone(value)), remove: async k => rows.delete(k) }
}

// Use the same registration and call boundaries as the promise plugin SDK, with no provider.
async function setup(t, policy = async () => { throw Error('Accelerator unavailable') }, state = async () => ({}), options = {}) {
  const hooks = {}, tools = {}, sessions = options.sessions ?? new Map(), events = new EventEmitter()
  const interrupted = [], prompts = [], synthetic = [], changed = []
  const hook = (name, fn) => { hooks[name] = fn }
  const location = { directory: process.cwd() }
  let rpc
  const dispose = await plugin.setup({
    location, storage: options.storage, model: options.model,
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
      async switchModel({ sessionID, model }) { sessions.get(sessionID).model = model },
      async prompt({ sessionID, text, id }) {
        const s = sessions.get(sessionID), msg = { id: id ?? `m${prompts.length}`, type: 'user', text }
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
      context: async ({ sessionID }, { signal } = {}) => {
        const s = sessions.get(sessionID)
        if (s.stuckContext) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        if (s.contextError) throw s.contextError
        return s.compacted ? s.compacted(s.messages.at(-1)) : s.messages
      },
      interrupt: async ({ sessionID }) => {
        interrupted.push(sessionID)
        if (sessions.get(sessionID).stuckInterrupt) return new Promise(() => {})
        if (sessions.get(sessionID).interruptError) throw Error('interrupt unavailable')
        if (!sessions.get(sessionID).slowStop) sessions.get(sessionID).blocked = false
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
  return { hooks, sessions, events, interrupted, prompts, synthetic, changed, rpc, context, call, start, dispose }
}

test('individual effort, instructions and changes are scoped to a worker and its primary steps', async t => {
  const h = await setup(t, undefined, undefined, { model: catalog }), id = await h.start()
  const send = input => h.call(id, 'swarm', input)
  const result = await send({ action: 'add', tasks: [{ ...worker, instructions: 'Trace the data flow', criteria: 'Keep labels', effort: 'low', effortReason: 'Small change' }, reader] })
  assert.deepEqual(result.efforts, variants); await tick()
  const [writer, analyst] = h.prompts.map(p => h.sessions.get(p.sessionID))
  assert.equal(writer.model.variant, 'low'); assert.equal(analyst.model.variant, 'medium')
  const ctx = await h.context(writer.id)
  assert.match(ctx.system[0].text, /Trace the data flow.*Keep labels/)
  assert(ctx.tools.write && !ctx.tools.shell && !ctx.tools.swarm && !ctx.tools.subagent)
  const pending = await send({ action: 'effort', name: 'writer', effort: 'max', reason: 'Hard integration' })
  assert.equal(pending.members[0].nextEffort, 'max')
  const resolve = (sessionID, kind, selected = model) => {
    const event = { sessionID, kind, model: selected }
    h.hooks['experimental.model.resolve'](event)
    return event.model.variant
  }
  for (const type of ['title', 'generate', 'compaction']) assert.equal(resolve(writer.id, type, writer.model), 'low')
  assert.equal(resolve(writer.id, 'primary', { ...model, providerID: 'different' }), 'xhigh')
  assert.equal(resolve(id, 'primary'), 'xhigh'); assert.equal(resolve(analyst.id, 'primary'), 'medium')
  assert.equal(resolve(writer.id, 'primary'), 'max'); assert.equal(resolve(writer.id, 'primary'), 'max')
  assert.equal((await send({ action: 'status' })).members[0].effortReason, 'Hard integration')
  writer.release(); analyst.release(); await tick()
  await send({ action: 'reassign', name: 'reader', task: { brief: 'Verify calls', effort: 'high' } }); await tick()
  assert.equal(h.prompts.at(-1).sessionID, analyst.id); assert.equal(analyst.model.variant, 'high')
  assert.equal(h.sessions.get(id).model.variant, 'xhigh'); assert.equal(model.variant, 'xhigh')
})

test('council and reviewer have isolated read-only inputs, cross-checks wait for their file owner', async t => {
  const h = await setup(t, undefined, undefined, { model: catalog }), id = await h.start()
  const send = input => h.call(id, 'swarm', input)
  const tasks = [reader, { ...reader, name: 'second', focus: 'Стоимость', brief: 'Оцени стоимость' }]
  await assert.rejects(send({ action: 'council', tasks: [reader] }), /два или три/)
  await assert.rejects(send({ action: 'council', tasks: [worker, reader] }), /независимые/)
  await send({ action: 'add', tasks: [worker, { ...reader, name: 'qa', focus: 'Контракт', checkFor: 'writer' }], requirements: ['Сохранить подписи'] }); await tick()
  assert.equal(h.prompts.length, 1)
  const writer = h.sessions.get(h.prompts[0].sessionID)
  assert((await h.call(writer.id, 'post_message', { to: 'memory', text: 'shared only here' })).saved)
  assert((await h.call(id, 'post_message', { to: '@memory', text: 'Shared only here.' })).merged)
  writer.answer = 'implemented labels'; writer.release(); await tick()
  assert.match(h.prompts[1].text, /implemented labels/)
  const qa = h.sessions.get(h.prompts[1].sessionID), qaCtx = await h.context(qa.id)
  assert.match(qaCtx.system[0].text, /shared only here/); assert.match(qaCtx.system[0].text, /Cross-check/)
  assert(!qaCtx.tools.write); qa.release(); await tick()
  await send({ action: 'council', tasks }); await tick()
  const isolated = async p => {
    const event = await h.context(p.sessionID), s = h.sessions.get(p.sessionID)
    assert.deepEqual(Object.keys(event.tools).sort(), ['glob', 'grep', 'read'])
    assert.equal(s.model.variant, 'max')
    assert.doesNotMatch(event.system[0].text + p.text, /shared only here|implemented labels/)
    await assert.rejects(h.call(s.id, 'post_message', { to: 'memory', text: 'attempt' }))
    assert.throws(() => h.hooks['execute.before']({ sessionID: s.id, tool: 'write', input: { path: 'list.ts' } }))
    s.release()
  }
  await assert.rejects(h.call(id, 'post_message', { to: 'reader', text: 'bias' }))
  await Promise.all(h.prompts.slice(2).map(isolated)); await tick()
  await send({ action: 'review', brief: 'Read list.ts' }); await tick()
  assert.match(h.prompts[4].text, /Сохранить подписи/); await isolated(h.prompts[4])
})

test('disk pause keeps pending requests, file locks, dependencies, effort and turn counts until explicit confirmation', async t => {
  const storage = store(), sessions = new Map(), options = { storage, sessions, model: catalog }
  const h = await setup(t, undefined, undefined, options)
  const { sessionID } = await h.rpc.start({ agent: 'build', model }), owner = sessions.get(sessionID)
  owner.time = { busy: 10 }; h.hooks.prompt({ sessionID }); await h.context(sessionID)
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [reader, { ...worker, after: ['reader'], files: ['package.json'] },
    { ...reader, name: 'qa', focus: 'Контракт', checkFor: 'writer' }], requirements: ['Keep API'] }); await tick()
  const first = sessions.get(h.prompts[0].sessionID); first.answer = 'original schema'; first.release(); await tick()
  const old = sessions.get(h.prompts[1].sessionID)
  await h.call(sessionID, 'post_message', { to: 'writer', text: 'unanswered request' })
  await h.call(sessionID, 'swarm', { action: 'effort', name: 'writer', effort: 'max', reason: 'API' })
  await h.context(old.id)
  const change = (host, op) => host.rpc.change({ sessionID, op })
  const paused = await change(h, 'pause'); await tick()
  assert.equal(paused.phase, 'paused'); assert.deepEqual(paused.people.map(p => p.state), ['done','waiting','waiting'])
  assert(h.interrupted.includes(sessionID) && h.interrupted.includes(old.id))
  await h.dispose(); assert.equal(storage.rows.size, 1)
  const next = await setup(t, undefined, undefined, options)
  assert.equal((await next.rpc.state({ sessionID })).phase, 'paused'); assert.deepEqual(next.prompts, [])
  owner.time.idle = 11; old.time = { busy: 12 }
  assert.match((await change(next, 'resume')).error, /остановка/)
  old.time.idle = 13; owner.model = { ...model, id: 'other' }
  assert.match((await change(next, 'resume')).error, /модель/); assert.deepEqual(next.prompts, [])
  owner.model = model; await change(next, 'resume'); owner.time.busy = 15
  const event = { sessionID, model, agent: 'build', messages: [{ role: 'user', id: owner.messages.at(-1).id }], tools: {}, system: [] }
  await next.hooks.context(event); assert.match(event.system[0].text, /Resume.*Keep API/)
  const edit = id => next.hooks['execute.before']({ sessionID: id, tool: 'write', input: { path: 'package.json' } })
  assert.throws(() => edit(sessionID), /resume/); assert.equal(next.prompts.length, 1)
  for (const action of ['check', 'pass']) assert.throws(() => next.hooks['execute.before']({ sessionID, tool: 'autopilot', input: { action } }), /resume/)
  await next.call(sessionID, 'swarm', { action: 'resume' }); await tick()
  const resumed = sessions.get(next.prompts[1].sessionID)
  assert.notEqual(resumed.id, old.id); assert.equal(resumed.model.variant, 'max')
  assert.match(next.prompts[1].text, /original schema.*unanswered request/)
  assert.throws(() => edit(sessionID), /writer/); assert.throws(() => edit(resumed.id), /read/)
  next.hooks['execute.after']({ sessionID: resumed.id, tool: 'read', input: { path: 'package.json' }, status: 'completed' })
  edit(resumed.id); resumed.answer = 'new schema'; resumed.release(); await tick()
  assert.match(next.prompts[2].text, /new schema/); sessions.get(next.prompts[2].sessionID).release(); await tick()
  const done = await next.rpc.state({ sessionID }); assert.deepEqual(done.people.map(p => p.turns), [1,2,1]); assert.equal(done.followUpsLeft, 17)
  assert.equal(done.requirements[0].status, 'pending'); assert.equal(done.progress.completed, 3)
  next.events.emit('event', { type: 'session.execution.succeeded', data: { sessionID } }); await tick(); assert.equal(storage.rows.size, 0)
})

test('automatic checkpoint after plugin unload stays paused, a rejected permission is never replayed', async t => {
  const options = { storage: store(), sessions: new Map() }, h = await setup(t, undefined, undefined, options)
  const sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [reader, worker] }); await tick()
  h.hooks.evaluate({ sessionID: h.prompts[1].sessionID, action: 'edit', resources: ['list.ts'], effect: 'deny', source: { type: 'tool' } })
  await h.dispose()
  const next = await setup(t, undefined, undefined, options), board = await next.rpc.state({ sessionID })
  assert.equal(board.phase, 'paused'); assert.deepEqual(board.people.map(p => p.state), ['waiting','error'])
  assert.deepEqual(next.prompts, []); await next.rpc.change({ sessionID, op: 'disable' }); await tick()
  assert.equal((await next.rpc.state({ sessionID })).enabled, false); assert.equal(options.storage.rows.size, 0)
})

test('a stalled reader escalates once per loop, accepts a change of approach and never extends its retry budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 500 })
  const h = await setup(t, undefined, undefined, { model: catalog }), id = await h.start()
  const send = input => h.call(id, 'swarm', input)
  await send({ action: 'add', tasks: [{ ...reader, effort: 'low' }] }); await tick()
  const loop = async () => {
    const sessionID = h.prompts.at(-1).sessionID
    for (let i = 0; i < 6; i++) h.hooks['execute.after']({ sessionID, tool: 'grep', input: { pattern: 'same' }, result: { content: 'same' }, status: 'completed' })
    await tick()
  }
  await loop(); t.mock.timers.tick(5000); await tick()
  assert.equal(h.sessions.get(h.prompts[1].sessionID).model.variant, 'medium')
  await loop(); assert((await send({ action: 'status' })).members[0].replaceable)
  await send({ action: 'redirect', name: 'reader', task: { role: 'Architect', instructions: 'Trace imports', effort: 'xhigh' }, reason: 'Unblock lookup' })
  t.mock.timers.tick(20_000); await tick()
  const changed = h.sessions.get(h.prompts[2].sessionID)
  assert.equal(changed.model.variant, 'xhigh'); assert.match((await h.context(changed.id)).system[0].text, /Architect.*Trace imports/)
  await loop(); t.mock.timers.tick(30_000); await tick()
  assert.equal(h.prompts.length, 3); assert.equal((await send({ action: 'status' })).members[0].state, 'error')
})

test('two Maximum teams share nine provider slots, release fairly and slow new launches after 429', async t => {
  const policy = async () => ({ mode: 'maximum', parallel: 8 })
  const h = await setup(t, policy), second = await setup(t, policy)
  const a = await h.start(), b = await second.start()
  const tasks = Array.from('abcdefgh', name => ({ ...reader, name, brief: name, focus: name }))
  await h.call(a, 'swarm', { action: 'add', tasks }); await tick()
  await second.call(b, 'swarm', { action: 'add', tasks }); await tick()
  assert.equal(h.prompts.length, 8); assert.equal(second.prompts.length, 1)
  const state = () => second.rpc.state({ sessionID: b })
  assert.match((await state()).people[1].waiting, /провайдера/)
  const release = async i => { h.sessions.get(h.prompts[i].sessionID).release(); await tick() }
  await release(0); assert.equal(second.prompts.length, 2)
  h.events.emit('event', { type: 'session.step.failed', created: Date.now(), data: { sessionID: h.prompts[1].sessionID, error: { status: 429 } } }); await tick()
  await release(1); assert.equal(second.prompts.length, 2)
  await release(2); assert.equal(second.prompts.length, 3)
  await release(3); assert.equal(second.prompts.length, 5)
  assert.equal((await state()).slots.running, 5)
  await second.rpc.change({ sessionID: b, op: 'stop' }); await release(4)
  assert.equal(second.prompts.length, 5)
})

test('AutoPilot reserves the last 15% for review and corrections and requires evidence after every edit', async t => {
  const run = { started: 10, active: true, phase: 'work', steps: 2, stepLimit: 20, used: 84, limit: 100 }
  const h = await setup(t, undefined, async () => ({ run }))
  const { sessionID } = await h.rpc.start({ agent: 'build', model })
  Object.assign(h.sessions.get(sessionID), { agent: 'autopilot', time: { busy: 10 } })
  h.hooks.prompt({ sessionID }); await h.context(sessionID, 'autopilot')
  const send = input => h.call(sessionID, 'swarm', input)
  const assess = () => send({ action: 'assess', results: [{ status: 'passed', evidence: 'unit tests' }] })
  const pass = () => h.hooks['execute.before']({ sessionID, tool: 'autopilot', input: { action: 'pass' } })
  await send({ action: 'add', tasks: [worker], requirements: ['Labels'] }); await tick()
  await assert.rejects(assess()); h.sessions.get(h.prompts[0].sessionID).release(); await tick()
  await assert.rejects(send({ action: 'requirements', requirements: ['New'] }))
  assert.throws(pass, /assess/); await assess(); pass()
  h.hooks['execute.after']({ sessionID, tool: 'write', input: { path: 'list.ts' }, status: 'completed' })
  assert.throws(pass, /assess/)
  run.used = 85; await assert.rejects(send({ action: 'add', tasks: [reader] }), /бюджета/)
  run.phase = 'fix'; await assert.rejects(send({ action: 'add', tasks: [reader] }), /бюджета/)
  await send({ action: 'reassign', name: 'writer', task: { brief: 'Fix labels' } }); await tick()
  h.sessions.get(h.prompts[1].sessionID).release(); await tick()
  run.phase = 'check'; run.used = 97; const review = () => send({ action: 'review', brief: 'Inspect list' })
  await assert.rejects(review(), /бюджета/); run.used = 96; await review(); await tick()
  assert.equal(h.prompts.length, 3)
})

test('project strategies carry only verified numeric measurements to another chat on the same model', async t => {
  const storage = store(), run = { started: 17, active: false, outcome: 'succeeded', complete: true, checks: [{ status: 'passed' }], elapsed: 101, tokens: 501 }
  const h = await setup(t, undefined, async () => ({ run }), { storage, model: catalog })
  const { sessionID } = await h.rpc.start({ agent: 'build', model })
  h.sessions.get(sessionID).time = { busy: 17 }; h.hooks.prompt({ sessionID }); await h.context(sessionID)
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [{ ...worker, effort: 'max' }] }); await tick()
  await h.call(sessionID, 'post_message', { to: 'memory', text: 'do not share this' })
  h.sessions.get(h.prompts[0].sessionID).release(); await tick()
  h.events.emit('event', { type: 'session.execution.succeeded', data: { sessionID } }); await tick()
  assert.deepEqual([...storage.rows.values()], [[{ shape: 0, size: 1, durationMs: 101, tokens: 501, writers: 1, deep: 1 }]])
  const next = await setup(t, undefined, undefined, { storage }), chat = await next.start()
  const text = (await next.context(chat)).system[0].text
  assert.match(text, /Verified similar tasks in this project: 1/); assert.doesNotMatch(text, /do not share this|list\.ts/)
})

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

test('a full team survives steering and does not block a queued Maximum command in the next turn', async t => {
  const h = await setup(t, async () => ({ mode: 'fast', parallel: 3, adaptive: true }))
  const sessionID = await h.start(), chat = h.sessions.get(sessionID)
  chat.time = { busy: 10 }
  const state = () => h.rpc.state({ sessionID })
  const deliver = async id => {
    const e = { sessionID, agent: 'build', model, messages: [{ role: 'user', id }], tools: { swarm: {} }, system: [] }
    await h.hooks.context(e)
    return e.system.map(p => p.text).join(' ')
  }
  const tasks = Array.from('abcdefghi', name => ({ name, role: 'QA', focus: name, brief: 'Check ' + name }))
  await h.call(sessionID, 'swarm', { action: 'add', tasks }); await tick()
  for (const messageID of ['queued', 'steer']) assert((await h.rpc.request({ sessionID, messageID })).accepted)
  assert.equal((await state()).parallel, 3)
  assert.match(await deliver('steer'), /independent review is unavailable/)
  const full = await state()
  assert.equal(full.slots.available, 0); assert.equal(full.slots.used, 9); assert.equal(full.parallel, 8)
  assert.deepEqual(h.interrupted, [])
  h.events.emit('event', { type: 'session.execution.interrupted', created: 20, data: { sessionID } })
  await tick()
  chat.time = { busy: 30, idle: 20 }
  assert.doesNotMatch(await deliver('queued'), /independent review is unavailable/)
  const next = await state()
  assert.equal(next.slots.used, 0); assert(next.slots.reserved); assert.equal(next.parallel, 8)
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
  assert.equal(h.prompts.length, 4)
  const restarted = h.prompts[3]
  assert.notEqual(restarted.sessionID, b); assert.match(restarted.text, /@second.*\nRecovery attempt 1/)
  h.sessions.get(restarted.sessionID).release()
  const result = await h.call(owner, 'swarm_wait', {})
  assert.deepEqual(result.members.map(p => p.state), ['done', 'done', 'done'])
  assert.equal(result.members[1].turns, 2)
  t.mock.timers.tick(1_000_000); assert.deepEqual(h.interrupted, [b])
})

test('ongoing file progress and an edit at the boundary keep a long assignment alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 })
  const h = await setup(t), owner = await h.start()
  await h.call(owner, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const { sessionID } = h.prompts[0], input = { path: 'list.ts' }
  const read = () => h.hooks['execute.after']({ sessionID, input, tool: 'read', status: 'completed' })
  read()
  for (let i = 0; i < 11; i++) { t.mock.timers.tick(240_000); read() }
  h.hooks['execute.before']({ sessionID, input, tool: 'edit' })
  t.mock.timers.tick(90_000)
  h.hooks['execute.after']({ sessionID, input, tool: 'edit', status: 'completed' })
  for (let i = 0; i < 8; i++) { t.mock.timers.tick(240_000); read() }
  assert.deepEqual(h.interrupted, [])
  h.sessions.get(sessionID).release(); await tick()
  assert.equal((await h.rpc.state({ sessionID: owner })).people[0].state, 'done')
})

test('simultaneous timeouts wait independently for idle, keep file locks and release a shared dependent once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 })
  const h = await setup(t), sessionID = await h.start()
  const names = ['left', 'right'], tasks = names.map(name => ({ ...worker, name, focus: name, files: [name + '.ts'] }))
  tasks.push({ name: 'qa', role: 'QA', focus: 'both', brief: 'Verify both', after: names })
  await h.call(sessionID, 'swarm', { action: 'add', tasks }); await tick()
  const [left, right] = h.prompts.map(p => h.sessions.get(p.sessionID))
  left.slowStop = true
  t.mock.timers.tick(300_000); await tick()
  assert.deepEqual(h.interrupted, [left.id, right.id])
  const state = () => h.rpc.state({ sessionID })
  assert.deepEqual((await state()).people.map(p => p.recovery?.stopping), [true, false, undefined])
  t.mock.timers.tick(5000); await tick(); assert.equal(h.prompts.length, 3)
  const next = h.sessions.get(h.prompts[2].sessionID)
  assert.match(h.prompts[2].text, /@right/); assert.notEqual(next.id, right.id)
  assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'edit', input: { path: 'left.ts' } }), /@left/)
  next.answer = 'right finished'; next.release(); await tick()
  left.release(); await tick(); t.mock.timers.tick(5000); await tick()
  assert.equal(h.prompts.length, 4); assert.match(h.prompts[3].text, /@left/)
  const last = h.sessions.get(h.prompts[3].sessionID)
  assert.notEqual(last.id, left.id); last.answer = 'left finished'; last.release(); await tick()
  assert.equal(h.prompts.length, 5); assert.match(h.prompts[4].text, /left finished.*right finished/)
  h.sessions.get(h.prompts[4].sessionID).release(); await tick()
  const final = await state()
  assert.equal(final.followUpsLeft, 16); assert.equal(final.turns, 5)
  assert(final.people.every(p => p.state === 'done' && !p.recovery))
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
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 })
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const s = h.sessions.get(h.prompts[0].sessionID)
  s.release(); await tick()
  s.waitError = s.interruptError = true
  await h.call(sessionID, 'swarm', { action: 'reassign', name: worker.name, task: { brief: 'Update list again' } }); await tick()
  assert.deepEqual(h.interrupted, [s.id]); assert.equal((await h.rpc.state({ sessionID })).people[0].state, 'waiting')
  await assert.rejects(h.call(sessionID, 'swarm', { action: 'review', brief: 'Inspect list.ts' }), /swarm_wait/)
  t.mock.timers.tick(10_000); await tick(); assert.equal(h.prompts.length, 2)
  assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'write', input: { path: 'list.ts' } }), /@writer/)
  h.events.emit('event', { type: 'session.execution.failed', created: Date.now(), data: { sessionID: s.id } }); await tick()
  t.mock.timers.tick(5000); await tick(); assert.equal(h.prompts.length, 3)
  assert.notEqual(h.prompts[2].sessionID, s.id); assert.match(h.prompts[2].text, /Recovery attempt 1.*\nNew assignment/)
  assert.match(h.prompts[2].text, /Update list again/)
  h.sessions.get(h.prompts[2].sessionID).release(); await tick()
  await h.call(sessionID, 'swarm', { action: 'review', brief: 'Inspect list.ts' }); await tick()
  assert.equal((await h.rpc.state({ sessionID })).review, 'working')
})

test('retry reopens a fresh worker, preserves inputs, counts both sessions and requires a fresh read before editing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t), sessionID = await h.start(), path = 'package.json'
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [{ ...worker, files: [path] }] }); await tick()
  const old = h.sessions.get(h.prompts[0].sessionID)
  await h.call(sessionID, 'post_message', { to: 'writer', text: 'Preserve timing' })
  await h.call(sessionID, 'post_message', { to: 'writer', text: 'Shared API changed', wake: false })
  assert.match((await h.context(old.id)).system[0].text, /Shared API changed/)
  h.events.emit('event', { type: 'session.usage.updated', data: { sessionID: old.id, tokens: { input: 90 } } })
  await tick(); t.mock.timers.tick(300_000); await tick()
  assert.equal(old.archived, true); assert.deepEqual(h.interrupted, [old.id])
  const status = () => h.rpc.state({ sessionID })
  assert.equal((await status()).people[0].state, 'waiting')
  assert.throws(() => h.hooks['execute.before']({ sessionID, tool: 'edit', input: { path } }), /@writer/)
  t.mock.timers.tick(5000); await tick()
  const { sessionID: id, text } = h.prompts[1], s = h.sessions.get(id)
  assert.notEqual(id, old.id); assert.equal(s.metadata.swarmOwner, sessionID)
  assert.match(text, /Recovery attempt 1/); assert.match(text, /Preserve timing/); assert.doesNotMatch(text, /Follow-up/)
  assert.match((await h.context(id)).system[0].text, /Shared API changed/)
  const edit = () => h.hooks['execute.before']({ sessionID: id, tool: 'patch', input: { patchText: `*** Update File: ${path}` } })
  assert.throws(edit, /read/)
  const read = status => h.hooks['execute.after']({ sessionID: id, tool: 'read', input: { path }, status })
  read('error'); assert.throws(edit, /read/); read('completed'); edit()
  assert.throws(() => h.hooks['execute.before']({ sessionID: id, tool: 'edit', input: { path: 'other.ts' } }), /принадлежит/)
  s.tokens = { input: 14 }; s.release(); await tick()
  const state = await status()
  assert.equal(state.people[0].state, 'done'); assert.equal(state.tokens, 104); assert.equal(state.turns, 2)
  assert.deepEqual(state.posts.map(p => p.kind), ['brief', 'message', 'notice', 'notice', 'result'])
})

test('a stalled transcript read can be cancelled; recovery keeps the last completed answer and pending follow-up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t), sessionID = await h.start()
  await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
  const first = h.sessions.get(h.prompts[0].sessionID)
  first.answer = 'Saved draft'; first.release(); await tick()
  await h.call(sessionID, 'post_message', { to: 'writer', text: 'Finish draft' }); await tick()
  first.stuckContext = true; first.release(); await tick()
  t.mock.timers.tick(300_000); await tick(); t.mock.timers.tick(5000); await tick()
  assert.equal(h.prompts.length, 3)
  const retry = h.prompts.at(-1)
  assert.notEqual(retry.sessionID, first.id)
  assert.match(retry.text, /Recovery attempt 1.*\nFollow-up:/)
  assert.match(retry.text, /Saved draft/); assert.match(retry.text, /Finish draft/)
  h.sessions.get(retry.sessionID).release(); await tick()
  assert.equal((await h.rpc.state({ sessionID })).people[0].state, 'done')
})

test('a temporary context error respects the final provider delay and cannot override a permanent error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t)
  for (const status of [401, 429]) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    const id = h.prompts.at(-1).sessionID, count = h.prompts.length
    h.sessions.get(id).contextError = Error('Connection reset')
    h.events.emit('event', { type: 'session.execution.failed', created: Date.now(), data: { sessionID: id, error: { status, retryAfterMs: 20_000 } } })
    await tick(); t.mock.timers.tick(19_999); await tick(); assert.equal(h.prompts.length, count)
    t.mock.timers.tick(1); await tick(); assert.equal(h.prompts.length, count + Number(status === 429))
    if (status === 429) { h.sessions.get(h.prompts.at(-1).sessionID).release(); await tick() }
    assert.equal((await h.rpc.state({ sessionID })).people[0].state, status === 429 ? 'done' : 'error')
  }
})

test('OpenCode empty-output continuations can finish normally or recover without accepting foreign input', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t)
  const continuation = { type: 'synthetic', text: 'Your previous response had no visible output. Continue and produce a visible response.' }
  const empty = { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: '  ' }] }
  const failure = { type: 'idle', outcome: 'failed', error: { type: 'empty-response', message: 'Response remained empty after two continuations' } }
  for (const scenario of ['continued', 'exhausted', 'other', 'superseded']) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    const s = h.sessions.get(h.prompts.at(-1).sessionID), count = h.prompts.length
    s.compacted = last => {
      const first = [s.messages[0], { ...empty, id: 'one' }, continuation]
      if (scenario === 'continued') return [...first, last, { type: 'idle', outcome: 'succeeded' }]
      const middle = scenario === 'other' ? { type: 'synthetic', text: 'Unrelated' } : scenario === 'superseded' ? { type: 'user' } : continuation
      return [...first, { ...empty, id: 'two' }, middle, { ...empty, id: 'three' }, failure]
    }
    s.release(); await tick(); t.mock.timers.tick(5000); await tick()
    if (scenario === 'exhausted') {
      assert.equal(h.prompts.length, count + 1)
      assert.match(h.prompts.at(-1).text, /Recovery attempt 1/)
      h.sessions.get(h.prompts.at(-1).sessionID).release(); await tick()
    } else assert.equal(h.prompts.length, count)
    assert.equal((await h.rpc.state({ sessionID })).people[0].state, ['continued', 'exhausted'].includes(scenario) ? 'done' : 'error')
  }
})

test('direct interruption of a worker with a pending wait and parent cancellation during backoff prevent retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t)
  for (const target of ['worker', 'parent']) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    const id = h.prompts.at(-1).sessionID, count = h.prompts.length
    if (target === 'parent') { t.mock.timers.tick(300_000); await tick() }
    h.events.emit('event', { type: 'session.execution.interrupted', created: Date.now(), data: { sessionID: target === 'parent' ? sessionID : id } })
    await tick(); t.mock.timers.tick(600_000); await tick()
    assert.equal((await h.rpc.state({ sessionID })).people[0].state, 'stopped')
    assert.equal(h.prompts.length, count)
  }
})

test('permission rejection, a pending prompt or a denied tool prevents automatic resubmission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t)
  for (const reply of ['reject', 'pending', 'deny', 'error', 'transcript', 'once']) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    const s = h.sessions.get(h.prompts.at(-1).sessionID), count = h.prompts.length
    const event = (type, data) => h.events.emit('event', { type: 'permission.' + type, created: Date.now(), data: { sessionID: s.id, ...data } })
    if (reply === 'deny') h.hooks.evaluate({ sessionID: s.id, action: 'edit', resources: ['list.ts'], source: { type: 'tool' }, effect: 'deny' })
    else if (reply === 'error') h.hooks['execute.after']({ sessionID: s.id, tool: 'read', status: 'error', error: Error('Permission denied') })
    else if (reply === 'transcript') s.messages.push({ type: 'assistant', id: 'refusal', content: [
      { type: 'tool', state: { status: 'error', error: { type: 'PermissionRejected' } } },
    ] })
    else {
      event('asked', { id: 'permission' })
      if (reply !== 'pending') event('replied', { requestID: 'permission', reply })
    }
    await tick()
    if (reply === 'pending') t.mock.timers.tick(300_000)
    else { s.answer = ''; s.release() }
    await tick(); t.mock.timers.tick(5000); await tick()
    assert.equal(h.prompts.length, count + Number(reply === 'once'))
    if (reply === 'once') { h.sessions.get(h.prompts.at(-1).sessionID).release(); await tick() }
    const state = await h.rpc.state({ sessionID })
    assert.equal(state.people[0].state, reply === 'once' ? 'done' : 'error')
    if (reply !== 'once') assert.match(state.posts.at(-1).text, /Доступ/)
  }
})

test('execution events unblock a stuck wait, retry inactivity and respect the provider decision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t)
  for (const [reason, error, delay] of [
    ['inactivity', undefined, 5000], ['user'], ['shutdown'], ['superseded'],
    [undefined, { status: 503, retryAfterMs: 12_000 }, 12_000], [undefined, { status: 403 }],
  ]) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    const count = h.prompts.length, id = h.prompts.at(-1).sessionID
    const type = 'session.execution.' + (reason ? 'interrupted' : 'failed')
    h.events.emit('event', { type, created: Date.now(), data: { sessionID: id, reason, error } }); await tick()
    const state = await h.rpc.state({ sessionID })
    assert.equal(state.retryLimit, 2)
    assert.equal(state.people[0].state, delay ? 'waiting' : reason ? 'stopped' : 'error')
    t.mock.timers.tick((delay ?? 360_000) - 1); await tick(); assert.equal(h.prompts.length, count)
    if (delay) {
      t.mock.timers.tick(1); await tick()
      assert.equal(h.prompts.length, count + 1); assert.notEqual(h.prompts.at(-1).sessionID, id)
      h.sessions.get(h.prompts.at(-1).sessionID).release(); await tick()
      assert.equal((await h.rpc.state({ sessionID })).people[0].state, 'done')
    }
    assert.deepEqual(h.interrupted, [])
  }
})

test('a final failure during cancellation can veto or delay a retry even when interrupt never answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const h = await setup(t)
  for (const status of [401, 429]) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    const count = h.prompts.length, id = h.prompts.at(-1).sessionID
    h.sessions.get(id).stuckInterrupt = true
    t.mock.timers.tick(300_000); await tick()
    assert.equal((await h.rpc.state({ sessionID })).people[0].recovery.stopping, true)
    const step = { sessionID: id, assistantMessageID: 'failed-step', tokens: { output: 8, input: 12 } }
    for (const type of ['session.step.failed', 'session.step.failed', 'session.usage.updated']) {
      h.events.emit('event', { type, created: Date.now(), data: step })
    }
    h.events.emit('event', { type: 'session.execution.failed', created: Date.now(), data: { sessionID: id, error: { status, retryAfterMs: 12_000 } } })
    await tick(); t.mock.timers.tick(11_999); await tick()
    assert.equal(h.prompts.length, count)
    t.mock.timers.tick(1); await tick()
    assert.equal(h.prompts.length, count + Number(status === 429))
    if (status === 429) { h.sessions.get(h.prompts.at(-1).sessionID).release(); await tick() }
    assert.equal((await h.rpc.state({ sessionID })).people[0].state, status === 429 ? 'done' : 'error')
    assert.equal((await h.rpc.state({ sessionID })).tokens, 20)
  }
})

test('temporary provider failure respects retry-after and quiet mode; permanent failures and interruptions stay terminal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  let parallel = 2
  const h = await setup(t, async () => ({ mode: 'maximum', parallel, adaptive: true }))
  const owner = await h.start()
  await h.call(owner, 'swarm', { action: 'add', tasks: [worker, { name: 'other', role: 'QA', focus: 'tests', brief: 'Read' }] }); await tick()
  const fail = (sessionID, error, outcome = 'failed') => {
    const s = h.sessions.get(sessionID)
    s.compacted = last => [s.messages[0], { ...last, finish: 'error', error }, { type: 'idle', outcome, error }]
    s.release()
  }
  fail(h.prompts[0].sessionID, { type: 'APIError', status: 503, retryAfterMs: 9000 }); await tick()
  t.mock.timers.tick(8999); await tick(); assert.equal(h.prompts.length, 2)
  parallel = 1; t.mock.timers.tick(1); await tick(); assert.equal(h.prompts.length, 2)
  h.sessions.get(h.prompts[1].sessionID).release(); await tick(); assert.equal(h.prompts.length, 3)
  h.sessions.get(h.prompts[2].sessionID).release(); await tick()
  assert.equal((await h.rpc.state({ sessionID: owner })).people[0].state, 'done')
  for (const [error, outcome] of [[{ status: 403 }], [{ type: 'PermissionDenied' }], [{ message: 'insufficient quota', status: 429 }],
    [{ status: 500, retryAfterMs: 999999 }], [{ status: 500 }, 'interrupted']]) {
    const sessionID = await h.start()
    await h.call(sessionID, 'swarm', { action: 'add', tasks: [worker] }); await tick()
    fail(h.prompts.at(-1).sessionID, error, outcome); await tick(); t.mock.timers.tick(30_000); await tick()
    const state = await h.rpc.state({ sessionID })
    assert.equal(state.people[0].state, 'error'); assert.equal(state.turns, 1)
  }
})

test('a retry cannot outlive its parent turn, spend an exhausted AutoPilot budget or reuse a review read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const run = { started: 42, phase: 'work', used: 50, limit: 50, steps: 1, stepLimit: 20, active: true }
  const h = await setup(t, undefined, async () => ({ run }))
  for (const scenario of ['owner changed', 'budget', 'review']) {
    const { sessionID } = await h.rpc.start({ agent: 'build', model }), owner = h.sessions.get(sessionID)
    owner.time = { busy: 42 }
    if (scenario === 'budget') { owner.agent = 'autopilot'; run.used = 0 }
    h.hooks.prompt({ sessionID }); await h.context(sessionID, owner.agent)
    await h.call(sessionID, 'swarm', { action: 'review', brief: 'Check list.ts' }); await tick()
    const first = h.sessions.get(h.prompts.at(-1).sessionID)
    h.hooks['execute.after']({ sessionID: first.id, tool: 'read', status: 'completed', input: { path: 'list.ts' } })
    first.answer = ' '; first.release(); await tick()
    if (scenario === 'owner changed') owner.time.busy++
    if (scenario === 'budget') run.used = run.limit
    const count = h.prompts.length
    t.mock.timers.tick(5000); await tick()
    if (scenario === 'review') {
      const next = h.sessions.get(h.prompts.at(-1).sessionID)
      assert.notEqual(next.id, first.id); assert.deepEqual(Object.keys((await h.context(next.id)).tools).sort(), ['glob','grep','read'])
      next.answer = 'REVIEW_OK\nPassed'; next.release(); await tick()
      assert.equal((await h.rpc.state({ sessionID })).review, 'changes')
    } else {
      assert.equal(h.prompts.length, count); assert.equal((await h.rpc.state({ sessionID })).review, 'error')
    }
  }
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
