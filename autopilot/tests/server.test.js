import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import plugin from '../server.js'

async function setup(t, existing, saved) {
  const hooks = {}, tools = {}, events = new EventEmitter(), stopped = [], synthetic = []
  const location = { directory: process.cwd() }
  const sessions = { root: { agent: 'autopilot', location, time: { busy: 100 }, tokens: { input: 160000 } } }
  const agents = { build: { permissions: [{ action: 'edit', resource: '*', effect: 'ask' }] }, autopilot: existing }
  let api, board
  const rpc = () => ({ async state() { if (!board) throw Error('Swarm unavailable'); return board } })
  rpc.register = async (_, methods) => { api = methods; return { events: { emit: async () => {} } } }
  const hook = (name, fn) => { hooks[name] = fn }
  const dispose = await plugin.setup({
    location, rpc,
    storage: { get: async () => saved, set: async (_, value) => { saved = value } },
    agent: { transform: fn => fn({ get: id => agents[id], update: (id, edit) => edit(agents[id] ??= {}) }) },
    tool: { hook, transform: fn => fn({ add: tool => { tools[tool.name] = tool } }) },
    event: { async *subscribe({ signal }) { for await (const [e] of on(events, 'event', { signal })) yield e } },
    session: { hook, get: async ({ sessionID }) => sessions[sessionID], interrupt: async input => stopped.push(input),
      synthetic: async input => synthetic.push(input) },
  })
  t.after(dispose)
  return {
    sessions, agents, hooks, stopped, synthetic,
    setBoard(people) { board = { enabled: true, people } },
    budget: (preset, tokens) => api.budget({ preset, tokens }),
    settings: () => api.state({ sessionID: '' }),
    saved: () => saved,
    state: async (sessionID = 'root') => (await api.state({ sessionID })).run,
    async context(sessionID = 'root') {
      const e = { sessionID, agent: sessions[sessionID].agent, tools: { ...tools, subagent: {}, shell: {} }, system: [] }
      await hooks.context(e)
      return e
    },
    call: input => tools.autopilot.execute(input, { sessionID: 'root', signal: new AbortController().signal }),
    async emit(type, data = {}, created = 110) {
      events.emit('event', { type, data: { sessionID: 'root', ...data }, created }); await tick()
    },
  }
}

test('new primary agent inherits Build rules; ordinary sessions keep their own tools', async t => {
  const h = await setup(t)
  assert.equal(h.agents.autopilot.mode, 'primary')
  assert.deepEqual(h.agents.autopilot.permissions, h.agents.build.permissions)
  assert.notEqual(h.agents.autopilot.permissions[0], h.agents.build.permissions[0])
  for (const agent of ['plan', 'build']) {
    h.sessions.root.agent = agent
    const e = await h.context()
    assert(!e.tools.autopilot && e.tools.subagent); assert.equal(e.system.length, 0)
  }
  assert.equal(await h.state(), undefined)
})

test('an existing custom agent is preserved', async t => {
  const h = await setup(t, { name: 'Local' })
  assert.deepEqual(h.agents.autopilot, { name: 'Local' })
  assert.equal((await h.context()).system.length, 0)
})

test('one turn keeps its preset and excludes old usage; next turn gets the saved budget', async t => {
  const h = await setup(t)
  await h.context(); await h.budget('custom', 345678); await assert.rejects(h.budget('constructor'))
  h.sessions.root.tokens.input += 10000
  await h.context(); await h.emit('session.step.ended', { assistantMessageID: 'm', tokens: { input: 10000 } })
  assert.equal((await h.state()).used, 10000); assert.equal((await h.state()).preset, 'million')
  assert.equal((await h.state()).limit, 1000000)
  await h.emit('session.execution.succeeded'); h.sessions.root.time.busy = 200
  await h.context(); await h.emit('session.execution.interrupted', {}, 130)
  const run = await h.state()
  assert(run.active); assert.equal(run.used, 0); assert.equal(run.preset, 'custom'); assert.equal(run.limit, 345678)
  await h.budget('custom', 3000000); assert.equal((await h.state()).limit, 345678)
})

test('pre-context title and compaction count towards the exact cap without spending a model step', async t => {
  const h = await setup(t), root = h.sessions.root, event = { sessionID: 'root' }
  await h.budget('custom', 37)
  await h.hooks.title(event)
  root.tokens.input += 12
  await h.hooks.compaction(event)
  root.tokens.input += 10
  await h.context()
  assert.equal((await h.state()).used, 22); assert.equal((await h.state()).steps, 0)
  assert.equal(h.stopped.length, 0)
  await h.emit('session.usage.updated', { tokens: { input: root.tokens.input + 15 } })
  await h.emit('session.step.ended', { assistantMessageID: 'm1', tokens: { input: 15 } })
  assert.deepEqual(h.stopped, [{ sessionID: 'root', resume: false }])
  const run = await h.state()
  assert.equal(run.phase, 'limit'); assert.equal(run.used, 37); assert.equal(run.steps, 1)
})

test('aborted title capture cannot spend the next budget or restart an older execution', async t => {
  const h = await setup(t), root = h.sessions.root
  await h.hooks.title({ sessionID: 'root' })
  root.tokens.input += 50; root.time.busy = 200
  await h.context(); assert.equal((await h.state()).used, 0)
  root.time.busy = 100
  assert.equal((await h.context()).tools.autopilot, undefined)
  assert.equal((await h.state()).started, 200); assert((await h.state()).active)
})

test('last custom value survives preset changes and restarts; invalid input never gets saved', async t => {
  const h = await setup(t)
  await h.budget('custom', 2_345_678)
  const restart = await setup(t, undefined, h.saved())
  await restart.context(); assert.equal((await restart.state()).limit, 2_345_678)
  await restart.budget('five')
  const next = await setup(t, undefined, restart.saved())
  for (const invalid of [0, null, undefined, -1, 1.51, '2000', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(next.budget('custom', invalid))
  }
  await assert.rejects(next.budget('five', 3)); await assert.rejects(next.budget('small'))
  assert.deepEqual(next.saved(), { preset: 'five', custom: 2_345_678 })
  assert.equal((await next.settings()).budgets.custom.tokens, 2_345_678)
  await next.context(); assert.equal((await next.state()).limit, 5_000_000)
})

test('the coordinator must plan before changes and wait for all workers before checking', async t => {
  const h = await setup(t)
  assert.equal((await h.context()).tools.subagent, undefined)
  const before = () => h.hooks['execute.before']({ sessionID: 'root', tool: 'shell', agent: 'autopilot' })
  assert.throws(before)
  await h.call({ action: 'plan', plan: ['Тест'] }); before()
  h.setBoard([{ sessionID: 'worker', state: 'working' }])
  await assert.rejects(h.call({ action: 'check' }))
  await h.hooks['experimental.idle']({ sessionID: 'root', background: [] })
  assert.equal(h.synthetic.length, 0)
  h.setBoard([{ sessionID: 'worker', state: 'done' }]); await h.call({ action: 'check' })
  assert.equal((await h.state()).phase, 'check')
})

test('a worker cannot start a nested run; only a confirmed member can exhaust the budget', async t => {
  const h = await setup(t)
  await h.budget('custom', 100000); await h.context(); h.setBoard([{ sessionID: 'w', state: 'working' }])
  for (const sessionID of ['other', 'w']) {
    h.sessions[sessionID] = { ...h.sessions.root, tokens: {}, metadata: { swarmOwner: 'root' } }
    const e = await h.context(sessionID)
    assert.equal(e.tools.autopilot, undefined); assert.equal(e.system.length, 0)
    assert.equal(await h.state(sessionID), undefined)
    await h.emit('session.usage.updated', { sessionID, tokens: { input: 100001 } })
    if (sessionID === 'other') assert.equal(h.stopped.length, 0)
  }
  assert.deepEqual(h.stopped, [{ sessionID: 'root', resume: false }])
  await h.emit('session.execution.interrupted'); const run = await h.state()
  assert.equal(run.phase, 'limit'); assert.equal(run.team, 100001); assert(!run.active)
})

test('a correction sent from the Swarm panel invalidates prior coordinator checks', async t => {
  const h = await setup(t)
  await h.context()
  await h.call({ action: 'plan', plan: ['Проверить сборку'] })
  h.sessions.w = { ...h.sessions.root, tokens: {}, metadata: { swarmOwner: 'root' } }
  h.setBoard([{ sessionID: 'w', state: 'working' }])
  await h.context('w')
  h.setBoard([{ sessionID: 'w', state: 'done' }])
  const observe = (sessionID, tool) => h.hooks['execute.after']({ agent: 'autopilot', sessionID, tool, status: 'completed' })
  const pass = () => h.call({ action: 'pass', note: 'Проверено' })
  await h.call({ action: 'check' })
  observe('root', 'read')
  observe('w', 'patch')
  observe('w', 'read')
  await assert.rejects(pass(), /нужна проверка/)
  observe('root', 'read')
  await pass()
  assert.equal((await h.state()).phase, 'passed')
})

test('missing Swarm status cannot certify a team that started successfully', async t => {
  const h = await setup(t)
  await h.context()
  await h.call({ action: 'plan', plan: ['Проверить'] })
  h.hooks['execute.after']({ sessionID: 'root', agent: 'autopilot', tool: 'swarm', input: { action: 'add' }, status: 'completed' })
  await assert.rejects(h.call({ action: 'check' }), /состояние Swarm/)
  h.setBoard([{ sessionID: 'w', state: 'done' }])
  await h.call({ action: 'check' })
  assert.equal((await h.state()).phase, 'check')
})

test('a review as the only Swarm task still requires the board and shares the coordinator budget', async t => {
  const h = await setup(t)
  await h.budget('custom', 100); await h.context()
  await h.call({ action: 'plan', plan: ['Проверить результат'] }); await h.call({ action: 'check' })
  const observe = (tool, input) => h.hooks['execute.after']({ sessionID: 'root', agent: 'autopilot', tool, input, status: 'completed' })
  observe('read', {}); observe('swarm', { action: 'review' })
  const pass = () => h.call({ action: 'pass', note: 'Проверено' })
  await assert.rejects(pass(), /состояние Swarm/)
  h.setBoard([{ sessionID: 'r', state: 'working' }]); await assert.rejects(pass(), /swarm_wait/)
  h.sessions.r = { ...h.sessions.root, tokens: {}, metadata: { swarmOwner: 'root' } }
  await h.context('r'); await h.emit('session.step.ended', { sessionID: 'r', assistantMessageID: 'a', tokens: { input: 100 } })
  assert.equal((await h.state()).team, 100); assert.deepEqual(h.stopped, [{ sessionID: 'root', resume: false }])
})

test('a late usage event cannot interrupt a newer turn, another mode or an idle session', async t => {
  for (const change of [{ time: { busy: 200 } }, { agent: 'plan' }, { time: { busy: 100, idle: 120 } }]) {
    const h = await setup(t); await h.context(); Object.assign(h.sessions.root, change)
    await h.emit('session.usage.updated', { tokens: { input: 1800000 } }); assert.equal(h.stopped.length, 0)
  }
})

test('no synthetic work during a background task or after switching agents', async t => {
  const h = await setup(t); await h.context(); await h.call({ action: 'plan', plan: ['Проверить'] })
  await h.hooks['experimental.idle']({ sessionID: 'root', background: [{ kind: 'shell' }] })
  await h.emit('session.agent.selected', { agent: 'build' })
  await h.hooks['experimental.idle']({ sessionID: 'root', background: [] })
  assert.equal(await h.state(), undefined); assert.equal(h.synthetic.length, 0)
})
