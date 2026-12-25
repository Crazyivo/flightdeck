import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import plugin from '../server.js'

async function setup(t, options = {}) {
  const dir = options.dir ?? await mkdtemp(path.join(tmpdir(), 'acc-server-'))
  if (!options.dir) {
    t.after(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path.join(dir, 'cart.js'), 'body-will-stay-local')
    if (!options.bare) await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'check-cart' } }))
  }
  const store = options.store ?? new Map(), hooks = {}, events = new EventEmitter(), calls = [], changed = []
  const location = { directory: dir }, root = { agent: 'build', location, time: { busy: 100 } }
  const sessions = { root }, hook = (name, fn) => { hooks[name] = fn }
  let api, id = 0
  const rpc = () => ({ async state() { if (!options.room) throw Error('Swarm unavailable'); return options.board?.() ?? options.room } })
  rpc.register = (def, methods) => {
    assert.equal(def.id, 'accelerator'); api = methods
    return { events: { emit: async (_, data) => changed.push(data) } }
  }
  const dispose = await plugin.setup({ location, rpc,
    storage: { get: async k => store.get(k), set: async (k, value) => {
      if (options.fail) throw Error('storage offline')
      store.set(k, value)
    } },
    agent: { list: async () => ({ data: ['build', 'autopilot'].map(id => ({ id, permissions: options.rules ?? [] })) }) },
    permission: { assert: async args => { calls.push(args); if (options.deny) throw Error('denied'); await options.authorize?.(args) } },
    session: { hook, get: async ({ sessionID }) => sessions[sessionID] }, tool: { hook },
    event: { async *subscribe({ signal }) { for await (const [e] of on(events, 'event', { signal })) yield e } },
  })
  t.after(dispose)
  return { dir, store, sessions, calls, changed, api,
    state: (sessionID = 'root') => api.state({ sessionID }),
    configure: fields => api.configure({ sessionID: 'root', ...fields }),
    async context(sessionID = 'root', text = 'Исправь корзину') {
      const event = { sessionID, agent: sessions[sessionID].agent, system: [], messages: [
        { role: 'user', content: [{ type: 'text', text: 'old-user-message' }] },
        { role: 'user', content: [{ type: 'text', text }] },
      ] }
      await hooks.context(event)
      return event.system.map(p => p.text).join(' ')
    },
    async tool(tool, input, exit = 0, sessionID = 'root') {
      const event = { sessionID, tool, input, id: String(++id) }
      await hooks['execute.before'](event)
      await hooks['execute.after']({ ...event, status: 'completed', result: { metadata: { exit } } })
    },
    async emit(type, created, sessionID = 'root') {
      events.emit('event', { type, data: { sessionID, assistantMessageID: 'a' }, created }); await tick()
    },
  }
}

test('Build sees relevant paths; settings are scoped, serialized and pinned to this turn', async t => {
  const h = await setup(t)
  assert.equal((await h.state()).mode, 'balanced'); assert.deepEqual(h.calls, [])
  const prompt = await h.context()
  assert.match(prompt, /cart\.js/); assert.doesNotMatch(prompt, /old-user-message|body-will-stay-local|With Swarm enabled/)
  assert.deepEqual(h.calls.map(c => c.action), ['glob', 'read'])
  await Promise.all([h.configure({ note: 'Решение: корзина в одном модуле.' }), h.configure({ mode: 'fast' })])
  assert.deepEqual(await h.api.policy({ sessionID: 'root' }), { mode: 'balanced', parallel: 3 })
  assert.equal((await h.state()).mode, 'fast')
  assert.equal((await h.api.policy({ sessionID: 'next' })).parallel, 1)
  assert(h.changed.every(v => Object.keys(v).join() === 'sessionID'))
  const restart = await setup(t, h)
  assert.match(await restart.context(), /Решение:/)
  const separate = await setup(t, { store: h.store })
  assert.equal((await separate.state()).note, '')
  assert.equal((await separate.state()).mode, 'balanced')
})

test('invalid configuration and failed writes never replace active settings', async t => {
  const options = {}, h = await setup(t, options)
  await assert.rejects(h.configure({ mode: 'constructor' }))
  await assert.rejects(h.configure({ note: 'a'.repeat(481) }))
  await assert.rejects(h.configure({ suggestions: 'false' }))
  options.fail = true
  await assert.rejects(h.configure({ mode: 'maximum' }))
  assert.equal((await h.state()).mode, 'balanced'); assert((await h.state()).storageError)
  options.fail = false; await h.configure({ mode: 'fast' }); assert(!(await h.state()).storageError)
})

test('path suggestions are per project and pinned; disabling keeps notes, worker limits and checks', async t => {
  const room = { enabled: true, people: [{ sessionID: 'w' }] }
  const h = await setup(t, { room })
  assert.equal((await h.state()).suggestions, true)
  await h.configure({ note: 'Use integer cents', mode: 'maximum' })
  assert.match(await h.context(), /"paths"/)
  await h.configure({ suggestions: false })
  assert.equal((await h.state()).run.suggestions, true)
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  assert.match(await h.context('w'), /"paths"/)
  h.sessions.root.time.busy = 200
  for (const id of ['root', 'w']) {
    const prompt = await h.context(id)
    assert.match(prompt, /integer cents/); assert.doesNotMatch(prompt, /cart\.js|"paths"/)
  }
  const state = await h.state()
  assert.equal(state.run.suggestions, false); assert.deepEqual(state.run.hints, []); assert.equal(state.run.hintCount, 0)
  assert.deepEqual(state.commands, ['npm test']); assert.equal((await h.api.policy({ sessionID: 'root' })).parallel, 6)
  await h.tool('edit', { path: 'cart.js' }, 0, 'w')
  assert.match(await h.context(), /Pending: npm test/)
  const restored = await setup(t, h)
  assert.equal((await restored.state()).suggestions, false)
  assert.equal((await restored.configure({ forget: true })).suggestions, false)
  await restored.configure({ suggestions: true }); assert.match(await restored.context(), /cart\.js/)
})

test('concurrent contexts share preparation; each worker stops receiving paths after its own read', async t => {
  const room = { enabled: true, people: [{ sessionID: 'w' }] }
  const h = await setup(t, { room })
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  const prompts = await Promise.all([h.context(), h.context()])
  assert.equal(prompts[0], prompts[1]); assert.equal(h.calls.length, 2)
  await h.context('w'); await h.tool('read', { path: 'cart.js' }, 0, 'w')
  assert.doesNotMatch(await h.context('w'), /cart\.js/)
  assert.match(await h.context(), /cart\.js/); assert.equal((await h.state()).run.reads, 0)
  await h.tool('read', { path: 'cart.js' }); assert.doesNotMatch(await h.context(), /cart\.js/)
  assert.equal((await h.state()).run.hintHits, 1)
})

test('Build avoids repeating an exact user command, but still reports real failures', async t => {
  const h = await setup(t), prompt = () => h.context('root', 'Исправь cart.js и запусти `npm test`.')
  assert.equal(await prompt(), '')
  await h.tool('edit', { path: 'cart.js' }); assert.equal(await prompt(), '')
  assert.equal((await h.state()).run.checks[0].status, 'pending')
  await h.tool('shell', { command: 'npm test' }, 1); assert.match(await prompt(), /Pending: npm test/)
  await h.tool('shell', { command: 'npm test' }); assert.equal(await prompt(), '')
  assert((await h.state()).run.complete)
})

test('an old permission check cannot restore revoked paths or leak a saved project note', async t => {
  const options = {}, h = await setup(t, options)
  await h.configure({ note: 'private project context' }); await h.context()
  const slow = Promise.withResolvers(), entered = Promise.withResolvers()
  options.authorize = async () => { entered.resolve(); await slow.promise }
  const reload = h.api.refresh({ sessionID: 'root' })
  await entered.promise
  h.sessions.root.permissions = [{ action: 'read', resource: '*', effect: 'deny' }]
  assert.equal(await h.context(), '')
  slow.resolve()
  const state = await reload
  assert(!state.indexing); assert.equal(state.note, ''); assert.deepEqual(state.run.hints, [])
  assert.equal(await h.context(), '')
})

test('an in-flight review cannot certify a later edit even if the old reviewer approved', async t => {
  const room = { enabled: true, people: [{ sessionID: 'r' }], reviewerID: 'r', review: 'working' }
  const options = { room }, h = await setup(t, options)
  h.sessions.root.agent = 'autopilot'
  h.sessions.r = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  await h.configure({ mode: 'maximum' }); await h.context(); await h.context('r')
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
  await h.tool('swarm', { action: 'review' }); await h.tool('read', { path: 'cart.js' }, 0, 'r')
  const slow = Promise.withResolvers(), entered = Promise.withResolvers()
  options.board = () => { entered.resolve(); return slow.promise }
  const pass = h.tool('autopilot', { action: 'pass' })
  await entered.promise
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
  slow.resolve({ ...room, review: 'approved' })
  await assert.rejects(pass, /одобрения/)
  assert.equal((await h.state()).run.review, 'pending'); assert(!(await h.state()).run.complete)
})

test('passive state avoids scanning; explicit refresh rechecks access, hints and command results', async t => {
  const h = await setup(t); await h.context()
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
  await rm(path.join(h.dir, 'cart.js'))
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { build: 'builder' } }))
  assert((await h.state()).run.complete); assert.equal(h.calls.length, 2)
  const refreshed = await h.api.refresh({ sessionID: 'root' })
  assert.equal(h.calls.length, 4); assert.deepEqual(refreshed.run.hints, [])
  assert(!refreshed.run.complete); assert.deepEqual(refreshed.run.checks, [{ name: 'npm run build', status: 'pending' }])
  h.sessions.root.permissions = [{ action: 'glob', resource: '*', effect: 'deny' }]
  const limited = await h.api.refresh({ sessionID: 'root' })
  assert.equal(limited.indexing, false); assert.equal(h.calls.length, 4); assert.deepEqual(limited.commands, [])
})

test('avoid repeating paths from the user; checks are still inserted after an edit', async t => {
  const h = await setup(t)
  const prompt = () => h.context('root', 'Read cart.js')
  assert.equal(await prompt(), '')
  assert.deepEqual((await h.state()).run.hints, ['cart.js'])
  await h.tool('edit', { path: 'cart.js' }); assert.match(await prompt(), /Pending: npm test/)
})

test('no index for restricted agents or sessions, no delegation, no interference with Plan or child sessions', async t => {
  const rule = { action: 'read', resource: 'cart.js', effect: 'deny' }
  const h = await setup(t, { rules: [rule] })
  assert.doesNotMatch(await h.context(), /cart\.js/); assert.equal((await h.state()).indexing, false)
  const restricted = await setup(t); restricted.sessions.root.permissions = [rule]
  assert.doesNotMatch(await restricted.context(), /cart\.js/); assert.deepEqual(restricted.calls, [])
  const denied = await setup(t, { deny: true })
  assert.equal(await denied.context(), ''); assert.equal((await denied.state()).count, 0)
  assert.equal(await denied.context(), ''); assert.equal(denied.calls.length, 1)
  for (const extra of [{ agent: 'plan' }, { parentID: 'root' }, { metadata: { swarmOwner: 'root' } }, { location: { directory: tmpdir() } }]) {
    h.sessions.other = { ...h.sessions.root, ...extra }
    assert.equal(await h.context('other'), '')
  }
})

test('AutoPilot refuses read-only evidence and a failed review; worker changes revoke both approvals', async t => {
  const room = { enabled: true, people: [{ sessionID: 'w' }, { sessionID: 'reviewer' }], reviewerID: 'reviewer', review: '' }
  const h = await setup(t, { room })
  h.sessions.root.agent = 'autopilot'
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  h.sessions.reviewer = { ...h.sessions.w }
  await h.configure({ mode: 'maximum' }); assert.match(await h.context(), /6 concurrent/)
  assert.match(await h.context('w'), /assigned files/)
  await h.context('reviewer')
  const pass = () => h.tool('autopilot', { action: 'pass' })
  await h.tool('edit', { path: 'cart.js' }, 0, 'w'); await h.tool('autopilot', { action: 'check' })
  await h.tool('read', { path: 'cart.js' }); await assert.rejects(pass(), /npm test/)
  await h.tool('shell', { command: 'npm test' }); await assert.rejects(pass(), /одобрение/)
  room.review = 'changes'; await h.tool('swarm', { action: 'review' }); await h.tool('swarm_wait')
  await assert.rejects(pass(), /одобрение/); assert.equal((await h.state()).run.review, 'failed')
  room.review = 'working'; await h.tool('swarm', { action: 'review' })
  await h.tool('read', { path: 'cart.js' }, 0, 'w'); await h.tool('read', { path: 'package.json' }, 0, 'reviewer')
  room.review = 'approved'; await h.tool('swarm_wait'); await assert.rejects(pass(), /одобрение/)
  room.review = 'working'; await h.tool('swarm', { action: 'review' })
  await h.tool('read', { path: 'cart.js' }, 0, 'reviewer'); room.review = 'approved'; await h.tool('swarm_wait')
  assert((await h.state()).run.complete)
  await h.tool('write', { path: 'cart.js' }, 0, 'w'); await assert.rejects(pass(), /npm test/)
  await h.tool('shell', { command: 'npm test' }); await assert.rejects(pass(), /одобрение/)
  await h.tool('swarm', { action: 'review' }); await assert.rejects(pass(), /одобрение/)
  await h.tool('read', { path: 'cart.js' }, 0, 'reviewer'); await pass()
})

test('only a repaired, successful turn saves paths and recognized runners; clear resets both', async t => {
  const h = await setup(t, { bare: true })
  await h.context(); await h.tool('shell', { command: 'node --test' }, 1)
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'node --test' })
  await h.emit('session.execution.interrupted', 150); assert.deepEqual((await h.state()).repairs, [])
  h.sessions.root.time.busy = 200
  await h.context(); await h.tool('shell', { command: 'node --test' }, 1)
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'node --test' })
  await h.emit('session.execution.succeeded', 300)
  const restart = await setup(t, h)
  assert.match(await restart.context(), /"recentFixes":\["cart.js"\]/)
  assert.deepEqual((await restart.state()).commands, ['node --test'])
  const cleared = await restart.configure({ forget: true })
  assert.deepEqual(cleared.repairs, []); assert.deepEqual(cleared.commands, [])
  assert.doesNotMatch(await restart.context(), /"recentFixes":\["cart.js"\]/)
})

test('changing the manifest refreshes required commands; delayed end events do not close a new turn', async t => {
  const h = await setup(t); await h.context()
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { build: 'build' } }))
  await h.tool('edit', { path: 'package.json' })
  assert.deepEqual((await h.state()).run.checks, [{ name: 'npm run build', status: 'pending' }])
  h.sessions.root.time.busy = 500; await h.context()
  await h.emit('session.execution.failed', 400); assert((await h.state()).run.active)
  await h.emit('session.step.started', 510); await h.emit('session.step.streamed', 580); await h.emit('session.step.ended', 590)
  await h.emit('session.execution.succeeded', 600)
  const run = (await h.state()).run
  assert.equal(run.elapsed, 100); assert.equal(run.times.model, 70); assert(!run.active)
  await h.emit('session.deleted', 620); assert.equal((await h.state()).run, undefined)
})
