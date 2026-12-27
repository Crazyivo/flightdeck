import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import plugin from '../server.js'
import { Load } from '../insights.js'
import { Project } from '../project.js'

async function setup(t, options = {}) {
  // CI host load should not select a different mode in integration tests.
  if (!options.dir) t.mock.method(Load.prototype, 'sample', () => options.pressure ?? '')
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
  const rpc = () => ({
    async state(input) { if (!options.room) throw Error('Swarm unavailable'); return options.board?.(input) ?? options.room },
    async request(input) { if (!options.request) throw Error('Swarm unavailable'); return options.request(input) },
  })
  rpc.register = (def, methods) => {
    assert.equal(def.id, 'accelerator'); api = methods
    return { events: { emit: async (_, data) => changed.push(data) } }
  }
  const dispose = await plugin.setup({ location, rpc,
    storage: { get: async k => {
      if (options.unread) throw Error('storage offline')
      return store.get(k)
    }, set: async (k, value) => {
      if (options.fail) throw Error('storage offline')
      await options.beforeWrite?.()
      store.set(k, value)
    } },
    agent: { list: async () => ({ data: ['build', 'autopilot'].map(id => ({ id, permissions: options.rules ?? [] })) }) },
    permission: { assert: async args => { calls.push(args); if (options.deny) throw Error('denied'); await options.authorize?.(args) } },
    session: { hook, get: async ({ sessionID }) => sessions[sessionID], create: async input => {
      const id = 'created' + Object.keys(sessions).length
      return sessions[id] = { ...input, id, time: { busy: 100 } }
    } }, tool: { hook },
    event: { async *subscribe({ signal }) { for await (const [e] of on(events, 'event', { signal })) yield e } },
  })
  t.after(dispose)
  return { dir, store, sessions, calls, changed, api, hooks, events,
    state: (sessionID = 'root') => api.state({ sessionID }),
    configure: fields => api.configure({ sessionID: 'root', ...fields }),
    async context(sessionID = 'root', text = 'Исправь корзину', extra = []) {
      const event = { sessionID, agent: sessions[sessionID].agent, system: [], messages: [
        { role: 'user', content: [{ type: 'text', text: 'old-user-message' }] },
        { role: 'user', content: [{ type: 'text', text }] },
        ...extra,
      ] }
      await hooks.context(event)
      return event.system.map(p => p.text).join(' ')
    },
    async tool(tool, input, exit = 0, sessionID = 'root', content) {
      const event = { sessionID, tool, input, id: String(++id) }
      await hooks['execute.before'](event)
      await hooks['execute.after']({ ...event, status: 'completed', result: { content, metadata: { exit } } })
      return event.id
    },
    async emit(type, created, sessionID = 'root', tokens) {
      events.emit('event', { type, data: { sessionID, assistantMessageID: 'a', tokens }, created }); await tick()
    },
  }
}

test('only a local main chat can submit commands and only their IDs cross the plugin boundary', async t => {
  const requests = [], h = await setup(t, { request: input => { requests.push(input); return { ...input, accepted: true } } })
  const send = (sessionID, text) => h.hooks.prompt({ sessionID, messageID: 'request', prompt: { text } })
  for (const extra of [{ agent: 'plan' }, { parentID: 'root' }, { metadata: { swarmOwner: 'root' } },
    { time: { archived: 1 } }, { location: { directory: tmpdir() } }]) {
    h.sessions.other = { ...h.sessions.root, ...extra }
    await send('other', 'Включи Swarm')
  }
  for (const text of ['Не включай Swarm', 'Как включить Swarm?', '«Выложись на максимум»']) await send('root', text)
  assert.deepEqual(requests, [])
  await send('root', 'Включи Swarm и проверь приватную задачу')
  assert.deepEqual(requests, [{ sessionID: 'root', messageID: 'request' }])
  assert.equal((await h.state()).mode, 'balanced')
  const message = { role: 'user', id: 'request', content: [] }
  h.sessions.other = { ...h.sessions.root }
  await h.context('other', '', [message])
  assert.equal((await h.state('other')).mode, 'balanced')
  await h.context('root', '', [{ ...message, role: 'assistant' }])
  assert.equal((await h.state()).mode, 'balanced')
  await h.context('root', '', [message])
  assert.equal((await h.state()).run.mode, 'maximum')
  assert.equal((await (await setup(t, h)).state()).mode, 'maximum')
})

test('a command upgrades Fast in place and keeps previous edit, checks, limits and usage', async t => {
  const h = await setup(t, { request: input => ({ ...input, accepted: true }) })
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { test: 'check', lint: 'lint', build: 'build' } }))
  h.sessions.root.tokens = { input: 0 }
  await h.configure({ mode: 'fast', quiet: true, optimize: false, note: 'Keep this' })
  await h.context(); await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
  await h.emit('session.usage.updated', 120, 'root', { input: 42 })
  const text = 'Выложись на максимум', msg = { id: 'cmd', role: 'user', content: [{ type: 'text', text }] }
  await h.hooks.prompt({ sessionID: 'root', messageID: msg.id, prompt: { text } })
  assert.match(await h.context('root', '', [msg]), /Accelerator maximum\./)
  const { run, note, quiet, optimize } = await h.state()
  assert.equal(note, 'Keep this'); assert(quiet && !optimize)
  assert.equal(run.started, 100); assert.equal(run.tokens, 42); assert.equal(run.parallel, 1)
  assert.equal(run.review, 'pending')
  assert.deepEqual(Object.fromEntries(run.checks.map(c => [c.name, c.status])), { 'npm test': 'passed', 'npm run lint': 'pending', 'npm run build': 'pending' })
})

test('limits in a delivered command also apply when another message arrives in the same step', async t => {
  const h = await setup(t, { request: input => ({ ...input, accepted: true }) })
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { test: 'test', build: 'build' } }))
  const text = 'Включи Swarm, но не запускай тесты. У меня катка.'
  await h.hooks.prompt({ sessionID: 'root', messageID: 'one', prompt: { text } })
  await h.context('root', '', [{ role: 'user', id: 'one', content: [{ type: 'text', text }] },
    { role: 'user', id: 'two', content: [{ type: 'text', text: 'Исправь корзину' }] }])
  await h.tool('edit', { path: 'cart.js' })
  const { run } = await h.state()
  assert.equal(run.mode, 'maximum'); assert.equal(run.pressure, 'game'); assert.equal(run.parallel, 1)
  assert.deepEqual(run.checks, [{ name: 'npm run build', status: 'pending' }])
})

test('unavailable Swarm keeps chat settings, and failed storage does not drop an accepted command', async t => {
  const options = {}, h = await setup(t, options), text = 'Включи Swarm'
  const submit = async id => {
    await h.hooks.prompt({ sessionID: 'root', messageID: id, prompt: { text } })
    return h.context('root', '', [{ id, role: 'user', content: [{ type: 'text', text }] }])
  }
  assert.match(await submit('missing'), /could not accept/)
  assert.equal((await h.state()).run.mode, 'balanced')
  options.request = input => ({ ...input, accepted: true }); options.fail = true
  assert.match(await submit('once'), /could not be saved/)
  const state = await h.state()
  assert(state.storageError); assert.equal(state.mode, 'balanced'); assert.equal(state.run.mode, 'maximum')
  assert.equal(h.store.size, 0)
})

test('Build sees relevant paths; settings are scoped, serialized and pinned to this turn', async t => {
  const h = await setup(t)
  assert.equal((await h.state()).mode, 'balanced'); assert.deepEqual(h.calls, [])
  const prompt = await h.context()
  assert.match(prompt, /cart\.js/); assert.doesNotMatch(prompt, /old-user-message|body-will-stay-local|With Swarm enabled/)
  assert.deepEqual(h.calls.map(c => c.action), ['glob', 'read'])
  await Promise.all([h.configure({ note: 'Решение: корзина в одном модуле.' }), h.configure({ mode: 'fast' })])
  assert.deepEqual(await h.api.policy({ sessionID: 'root' }), { mode: 'balanced', parallel: 5, adaptive: true })
  assert.equal((await h.state()).mode, 'fast')
  assert.equal((await h.api.policy({ sessionID: 'next' })).parallel, 5)
  assert(h.changed.every(v => Object.keys(v).join() === 'sessionID'))
  const restart = await setup(t, h)
  assert.equal((await restart.state()).mode, 'fast')
  assert.match(await restart.context(), /Решение:/)
  const separate = await setup(t, { store: h.store })
  assert.equal((await separate.state()).note, '')
  assert.equal((await separate.state()).mode, 'balanced')
})

test('Swarm guidance uses task dependencies and live capacity even without path suggestions', async t => {
  const options = { room: { enabled: true, people: [] } }, h = await setup(t, options)
  const prompt = await h.context()
  assert.match(prompt, /cart\.js/)
  await h.configure({ suggestions: false })
  h.sessions.root.time.busy++
  const guide = await h.context()
  assert.equal(guide, prompt.split('\n')[0])
  assert.doesNotMatch(guide, /Estimate:|\d+ workstream|cart\.js/)
  assert.match(guide, /assess independent work immediately/i)
  assert.match(guide, /up to 5 concurrent/)
  assert.match(guide, /swarm\(action="add"\).*while peers run/)
  assert.match(guide, /after only for real dependencies.*integrate.*verify/)
  for (const reason of ['cpu', 'memory']) {
    options.pressure = reason
    const limited = await h.context()
    assert.match(limited, /up to 1 concurrent/)
    assert.doesNotMatch(limited, /swarm\(action="add"\)/)
    assert.equal((await h.api.policy({ sessionID: 'root' })).parallel, 1)
    options.pressure = ''
    assert.equal(await h.context(), guide)
  }
  h.sessions.root.time.busy++
  assert.doesNotMatch(await h.context('root', 'Выполняй по очереди'), /swarm\(action="add"\)/)
})

test('Maximum keeps project scan width at six, dropping to one under pressure', async t => {
  const options = {}, h = await setup(t, options)
  const get = t.mock.method(Project.prototype, 'get')
  await h.configure({ mode: 'maximum' })
  await h.context()
  options.pressure = 'cpu'
  h.sessions.root.time.busy++; await h.context()
  assert.deepEqual(get.mock.calls.map(call => call.arguments[1]), [6, 1])
})

test('two concurrent chats and their Swarm workers keep independent limits, checks and review requirements', async t => {
  const h = await setup(t, { room: {}, board: ({ sessionID }) => ({ enabled: true, people: [{ sessionID: `${sessionID}-worker` }] }) })
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', typecheck: 'tsc', build: 'tsc', lint: 'eslint' } }))
  h.sessions.other = { ...h.sessions.root, agent: 'autopilot', time: { busy: 110 } }
  const policy = sessionID => h.api.policy({ sessionID })
  await Promise.all([h.configure({ mode: 'maximum' }), h.configure({ sessionID: 'other', mode: 'fast' })])
  assert.deepEqual(h.changed.map(e => e.sessionID).sort(), ['other', 'root'])
  assert.deepEqual(await policy('root'), { mode: 'maximum', parallel: 8 })
  assert.deepEqual(await policy('other'), { mode: 'fast', parallel: 3 })
  assert.deepEqual(await policy(''), { mode: 'balanced', parallel: 5 })
  const [a, b] = await Promise.all([h.context(), h.context('other')])
  assert.match(a, /8 concurrent/); assert.match(a, /independent Swarm review/)
  assert.match(b, /3 concurrent/); assert.doesNotMatch(b, /independent Swarm review/)
  for (const id of ['root', 'other']) {
    const worker = `${id}-worker`
    h.sessions[worker] = { ...h.sessions[id], metadata: { swarmOwner: id } }
    assert.deepEqual(await policy(worker), await policy(id))
    const prompt = await h.context(worker)
    assert.match(prompt, id === 'root' ? /Accelerator maximum:/ : /Accelerator fast:/)
    assert.equal((await h.state(worker)).scope, 'worker')
    assert.deepEqual(await policy(worker), await policy(id))
    await assert.rejects(h.configure({ sessionID: worker, mode: 'balanced' }))
    await h.tool('edit', { path: 'cart.js' }, 0, worker)
  }
  assert.equal((await h.state()).run.checks.length, 4); assert.equal((await h.state()).run.review, 'pending')
  assert.equal((await h.state('other')).run.checks.length, 1); assert.equal((await h.state('other')).run.review, '')
  h.sessions.unconfirmed = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  assert.equal((await policy('unconfirmed')).mode, 'balanced')
  assert.equal(await h.context('unconfirmed'), '')
  await h.configure({ sessionID: 'other', mode: 'maximum', quiet: true })
  assert.equal((await h.state('other-worker')).mode, 'fast')
  assert.equal((await policy('other-worker')).mode, 'fast'); assert.equal((await policy('root-worker')).parallel, 8)
  await h.configure({ mode: 'fast', quiet: true })
  assert.deepEqual(await policy('root-worker'), { mode: 'maximum', parallel: 1, adaptive: true })
  await h.configure({ quiet: false })
  assert.equal((await policy('root-worker')).parallel, 8)
  await h.emit('session.execution.interrupted', 150)
  assert.deepEqual(await policy('root'), { mode: 'fast', parallel: 3 })
  h.sessions.other.time = { busy: 200 }; await h.context('other')
  assert.deepEqual(await policy('other'), { mode: 'maximum', parallel: 1, adaptive: true })
  assert.equal((await h.state('other')).run.pressure, 'quiet')
  const restart = await setup(t, h)
  assert.equal((await restart.state('other')).mode, 'maximum'); assert.equal((await restart.state('other')).quiet, true)
  assert.equal((await restart.state()).mode, 'fast'); assert.equal((await restart.state()).quiet, false)
  assert.equal((await restart.state('third')).mode, 'balanced'); assert(!('chats' in await restart.state()))
})

test('draft choices create distinct chats without sending prompts, and detached writes cannot change defaults', async t => {
  const h = await setup(t), model = { providerID: 'offline', id: 'fixture', variant: 'high' }
  await assert.rejects(h.configure({ sessionID: '', mode: 'maximum' }))
  await assert.rejects(h.configure({ sessionID: '', quiet: true }))
  await assert.rejects(h.configure({ sessionID: 'unknown', mode: 'fast' }))
  await assert.rejects(h.api.start({ agent: 'missing', model, mode: 'maximum' }))
  await assert.rejects(h.api.start({ agent: 'build', model, mode: 'bad' }))
  assert.deepEqual(Object.keys(h.sessions), ['root'])
  const [a, b] = await Promise.all([h.api.start({ agent: 'Build', model, mode: 'maximum' }),
    h.api.start({ agent: 'autopilot', model, mode: 'fast', quiet: true })])
  assert.notEqual(a.sessionID, b.sessionID); assert.deepEqual(h.sessions[a.sessionID].model, model)
  assert.equal(a.mode, 'maximum'); assert.equal(b.mode, 'fast'); assert.equal(b.quiet, true)
  assert.equal((await h.state('')).mode, 'balanced'); assert.equal((await h.state()).mode, 'balanced')
  await h.context(a.sessionID); assert.equal((await h.state(a.sessionID)).run.mode, 'maximum')
  await h.emit('session.archived', 130, a.sessionID); assert.equal((await h.state(a.sessionID)).mode, 'maximum')
  await h.emit('session.deleted', 150, a.sessionID); assert.equal((await h.state(a.sessionID)).mode, 'balanced')
  assert.equal((await h.state(b.sessionID)).mode, 'fast')
})

test('legacy modes never spread to chats, while project memory, load limits and opt-outs survive migration', async t => {
  const h = await setup(t)
  await h.configure({ note: 'Shared decisions' })
  const old = [...h.store.values()][0]
  delete old.chats; Object.assign(old, { mode: 'maximum', quiet: true, optimize: false, suggestions: false })
  const next = await setup(t, h)
  assert.equal((await next.state()).mode, 'balanced')
  assert.deepEqual(await next.api.policy({ sessionID: 'second' }), { mode: 'balanced', parallel: 1 })
  await next.configure({ mode: 'fast', quiet: false, optimize: true, suggestions: true })
  const restarted = await setup(t, h), other = await restarted.state('other')
  assert.equal(other.note, 'Shared decisions'); assert.equal(other.mode, 'balanced'); assert.equal(other.quiet, true)
  assert.equal(other.optimize, false); assert.equal(other.suggestions, false)
  assert.equal((await restarted.configure({ forget: true })).mode, 'fast')
  assert.equal((await restarted.state('other')).note, '')
})

test('invalid configuration and failed writes never replace active settings', async t => {
  const options = {}, h = await setup(t, options)
  h.sessions.other = { ...h.sessions.root }
  await h.configure({ sessionID: 'other', mode: 'fast' })
  await assert.rejects(h.configure({ mode: 'constructor' }))
  await assert.rejects(h.configure({ note: 'a'.repeat(481) }))
  await assert.rejects(h.configure({ suggestions: 'false' }))
  options.fail = true
  await assert.rejects(h.configure({ mode: 'maximum' }))
  assert.equal((await h.state()).mode, 'balanced'); assert((await h.state()).storageError)
  assert.equal((await h.state('other')).mode, 'fast')
  options.fail = false; await h.configure({ mode: 'fast' }); assert(!(await h.state()).storageError)
})

test('an unreadable project cannot be overwritten by a partial set of chat preferences', async t => {
  const h = await setup(t)
  await h.configure({ note: 'Shared', mode: 'maximum', suggestions: false })
  const unavailable = await setup(t, { ...h, unread: true })
  assert((await unavailable.state()).storageError)
  await assert.rejects(unavailable.configure({ quiet: true }))
  await assert.rejects(unavailable.api.start({ agent: 'build', model: {}, mode: 'fast' }))
  assert.deepEqual(Object.keys(unavailable.sessions), ['root'])
  const restored = await setup(t, h), state = await restored.state()
  assert.equal(state.mode, 'maximum'); assert.equal(state.note, 'Shared'); assert.equal(state.suggestions, false)
})

test('deleting a chat during its first save clears just that chat after the write completes', async t => {
  const options = {}, h = await setup(t, options)
  h.sessions.other = { ...h.sessions.root }
  await h.configure({ sessionID: 'other', mode: 'fast' })
  const saving = Promise.withResolvers(), release = Promise.withResolvers()
  options.beforeWrite = () => { saving.resolve(); return release.promise }
  const write = h.configure({ mode: 'maximum' })
  await saving.promise; await h.emit('session.deleted', 150)
  release.resolve(); await write; await tick()
  const restored = await setup(t, h)
  assert.equal((await restored.state()).mode, 'balanced')
  assert.equal((await restored.state('other')).mode, 'fast')
})

test('path suggestions are per chat and pinned; disabling keeps notes, worker limits and checks', async t => {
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
  assert.deepEqual(state.commands, ['npm test']); assert.equal((await h.api.policy({ sessionID: 'root' })).parallel, 8)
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

test('simultaneous chats with different path settings request only the necessary scope and share no listings', async t => {
  const h = await setup(t)
  await mkdir(path.join(h.dir, 'src')); await writeFile(path.join(h.dir, 'src', 'login.ts'), '')
  await h.configure({ suggestions: false, note: 'Use the existing components' })
  const quiet = await h.context('root', 'Fix login')
  assert.match(quiet, /existing components/); assert.doesNotMatch(quiet, /login\.ts/)
  assert.deepEqual(h.calls[0].resources, [path.join(h.dir, '*')])
  assert.deepEqual(h.calls[1].resources, ['package.json', '.gitignore'].map(f => path.join(h.dir, f)))
  assert.equal((await h.state()).count, 2)
  h.sessions.other = { ...h.sessions.root }
  assert.equal((await h.state('other')).suggestions, true)
  assert.match(await h.context('other', 'Fix login'), /src\/login\.ts/)
  assert.equal((await h.state('other')).count, 3); assert.equal((await h.state()).count, 2)
  assert.deepEqual(h.calls[2].resources, [path.join(h.dir, '**', '*')])
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { typecheck: 'types' } }))
  await h.tool('edit', { path: 'package.json' })
  assert.deepEqual((await h.state()).commands, ['npm run typecheck'])
  assert.deepEqual(h.calls.at(-2).resources, [path.join(h.dir, '*')])
  h.sessions.other.time = { busy: 200 }; await h.context('other', 'Fix login')
  assert.deepEqual((await h.state('other')).commands, ['npm run typecheck'])
  assert.equal((await h.state('other')).count, 3)
})

test('council members stay independent of board suggestions while their usage counts', async t => {
  const h = await setup(t, { room: { enabled: true, people: [{ sessionID: 'w', council: true }] } })
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' }, tokens: { input: 0 } }
  h.sessions.root.tokens = { input: 0 }
  await h.context()
  assert.equal(await h.context('w'), '')
  await h.emit('session.step.ended', 120, 'w', { input: 7, output: 3 })
  assert.equal((await h.state()).run.tokens, 10)
})

test('worker hints track changed assignments, files and permissions without notifying on each read', async t => {
  const h = await setup(t, { room: { enabled: true, people: [{ sessionID: 'w' }] } })
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  await writeFile(path.join(h.dir, 'login.js'), '')
  await h.context()
  const n = h.changed.length
  assert.match(await h.context('w'), /cart\.js/)
  assert.match(await h.context('w'), /cart\.js/)
  await h.tool('read', { path: 'cart.js' }, 0, 'w')
  assert.doesNotMatch(await h.context('w'), /cart\.js/)
  assert.match(await h.context('w', 'Fix login'), /login\.js/)
  assert.equal(h.changed.length, n)
  await writeFile(path.join(h.dir, '.gitignore'), 'login.js')
  await h.tool('edit', { path: '.gitignore' }, 0, 'w')
  assert(h.changed.length > n)
  assert.doesNotMatch(await h.context('w', 'Fix login'), /login\.js/)
  h.sessions.w.permissions = [{ action: 'read', resource: '*', effect: 'deny' }]
  assert.doesNotMatch(await h.context('w', 'Read package'), /package\.json/)
})

test('a root-only chat can hide a path previously suggested in another chat and its Swarm', async t => {
  const h = await setup(t, { room: { enabled: true, people: [{ sessionID: 'w' }] } })
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  h.sessions.quiet = { ...h.sessions.root }
  await mkdir(path.join(h.dir, 'src')); await writeFile(path.join(h.dir, 'src', 'login.ts'), '')
  for (const id of ['root', 'w']) assert.match(await h.context(id, 'Fix login'), /src\/login\.ts/)
  await h.configure({ sessionID: 'quiet', suggestions: false })
  await h.context('quiet')
  await writeFile(path.join(h.dir, 'src', '.gitignore'), 'login.ts')
  await h.tool('edit', { path: 'src/.gitignore' }, 0, 'quiet')
  assert.deepEqual((await h.state()).run.hints, [])
  for (const id of ['root', 'w']) assert.doesNotMatch(await h.context(id, 'Fix login'), /login\.ts/)
  await h.api.refresh({ sessionID: 'root' })
  assert.doesNotMatch(await h.context('w', 'Fix login'), /login\.ts/)
  assert.deepEqual((await h.state()).commands, ['npm test'])
})

test('refreshing one chat drops newly hidden suggestions in other chats, keeping unrelated files', async t => {
  const h = await setup(t, { room: { enabled: true, people: [{ sessionID: 'w' }] } })
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  h.sessions.other = { ...h.sessions.root }
  await mkdir(path.join(h.dir, 'store'))
  for (const file of ['login.ts', 'tax.ts']) await writeFile(path.join(h.dir, 'store', file), '')
  const prompt = id => h.context(id, 'Compare login.ts and tax.ts')
  for (const id of ['root', 'other', 'w']) assert.match(await prompt(id), /store\/login\.ts/)
  await writeFile(path.join(h.dir, '.gitignore'), 'store/login.ts')
  const before = h.changed.length
  await h.api.refresh({ sessionID: 'other' })
  assert(h.changed.slice(before).some(e => e.sessionID === 'root'))
  for (const id of ['root', 'other', 'w']) {
    const next = await prompt(id)
    assert.doesNotMatch(next, /login\.ts/); assert.match(next, /store\/tax\.ts/)
  }
  assert.deepEqual((await h.state()).run.hints, ['store/tax.ts'])
  await rm(path.join(h.dir, 'store', 'tax.ts'))
  await h.api.refresh({ sessionID: 'other' })
  assert.deepEqual((await h.state()).run.hints, [])
  assert.doesNotMatch(await prompt('w'), /tax\.ts/)
})

test('deleting a file drops it immediately in other chats and their workers, even before a rescan', async t => {
  const h = await setup(t, { room: { enabled: true, people: [{ sessionID: 'w' }] } })
  h.sessions.other = { ...h.sessions.root }
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  for (const id of ['root', 'other', 'w']) assert.match(await h.context(id), /cart\.js/)
  await rm(path.join(h.dir, 'cart.js'))
  await h.tool('patch', { patchText: '*** Delete File: cart.js' }, 0, 'other')
  assert.deepEqual((await h.state()).run.hints, [])
  for (const id of ['root', 'w']) assert.doesNotMatch(await h.context(id), /cart\.js/)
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

test('Maximum discovers Swarm at pass and requires fresh reads of files edited during an RPC outage', async t => {
  const room = { enabled: true, people: [{ sessionID: 'r' }], reviewerID: 'r', review: 'approved' }
  const options = { room, board: () => { throw Error('offline') } }, h = await setup(t, options)
  h.sessions.root.agent = 'autopilot'
  await h.configure({ mode: 'maximum' }); await h.context()
  await h.tool('edit', { path: 'cart.js' }); await h.tool('edit', { path: 'tax.js' })
  await h.tool('shell', { command: 'npm test' })
  assert.equal((await h.state()).run.review, '')
  const pass = () => h.tool('autopilot', { action: 'pass' })
  options.board = undefined
  await assert.rejects(pass(), /одобрение/)
  assert.equal((await h.state()).run.review, 'pending')
  assert(!(await h.state()).run.complete)
  h.sessions.r = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  for (const files of [['tax.js'], ['tax.js', 'cart.js']]) {
    room.review = 'working'; await h.tool('swarm', { action: 'review' }); await h.context('r')
    for (const path of files) await h.tool('read', { path }, 0, 'r')
    room.review = 'approved'
    if (files.length === 1) await assert.rejects(pass(), /одобрение/)
    else await pass()
  }
  assert((await h.state()).run.complete)
  room.enabled = false
  await assert.rejects(pass(), /одобрение/)
  assert(!(await h.state()).run.complete)
})

test('Maximum recovers on the first edit so an idle Build can start independent review', async t => {
  let calls = 0
  const h = await setup(t, { room: { enabled: true, people: [] }, board() {
    if (!calls++) throw Error('temporarily unavailable')
  } })
  await h.configure({ mode: 'maximum' }); await h.context()
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
  const { run } = await h.state()
  assert.equal(run.review, 'pending'); assert(!run.complete)
})

test('Maximum retries worker membership before an edit and refuses untracked writes during an outage', async t => {
  const options = { room: { enabled: true, people: [{ sessionID: 'w' }] } }, h = await setup(t, options)
  h.sessions.root.agent = 'autopilot'
  h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
  await h.configure({ mode: 'maximum' }); await h.context()
  options.board = () => { throw Error('offline') }
  assert.equal(await h.context('w'), '')
  const write = () => h.tool('write', { path: 'cart.js' }, 0, 'w')
  await assert.rejects(write(), /подтвердить участие/)
  options.board = undefined
  await write()
  await h.tool('shell', { command: 'npm test' })
  assert.equal((await h.state()).run.review, 'pending')
  await assert.rejects(h.tool('autopilot', { action: 'pass' }), /одобрение/)
})

test('Build discovers Swarm after checks when preparation and the first edit both lost the RPC', async t => {
  const options = { room: { enabled: true, people: [] }, board() { throw Error('offline') } }
  const h = await setup(t, options)
  await h.configure({ mode: 'maximum' }); await h.context(); await h.tool('edit', { path: 'cart.js' })
  assert.equal((await h.state()).run.review, '')
  options.board = undefined
  await h.tool('shell', { command: 'npm test' })
  const { run } = await h.state()
  assert.equal(run.review, 'pending'); assert(!run.complete)
})

test('Swarm confirmation by a worker or a coordinator call survives a subsequent state outage', async t => {
  for (const via of ['worker', 'policy', 'swarm', 'completed']) {
    const options = {}, h = await setup(t, options)
    h.sessions.root.agent = 'autopilot'
    await h.configure({ mode: 'maximum' }); await h.context()
    if (via !== 'completed') options.room = { enabled: true, people: [{ sessionID: 'w' }] }
    h.sessions.w = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
    if (via === 'worker') assert.match(await h.context('w'), /Accelerator maximum/)
    if (via === 'policy') assert.equal((await h.api.policy({ sessionID: 'w' })).mode, 'maximum')
    if (via === 'swarm') {
      const event = { sessionID: 'root', tool: 'swarm', id: 'failed', input: { action: 'add' } }
      await h.hooks['execute.before'](event); await h.hooks['execute.after']({ ...event, status: 'error' })
    }
    if (via === 'completed') await h.tool('swarm', { action: 'add' })
    options.room = undefined
    await h.tool('edit', { path: 'cart.js' }, 0, via === 'worker' ? 'w' : 'root')
    await h.tool('shell', { command: 'npm test' })
    assert.equal((await h.state()).run.review, 'pending', via)
    await assert.rejects(h.tool('autopilot', { action: 'pass' }), /одобрение/)
  }
})

test('without Swarm, a disabled, missing or mismatched board cannot impose review on a new turn', async t => {
  const options = { room: { enabled: true, people: [] } }, h = await setup(t, options)
  h.sessions.root.agent = 'autopilot'
  await h.configure({ mode: 'maximum' }); await h.context()
  for (const room of [{ enabled: false }, undefined, { sessionID: 'another', enabled: true }]) {
    options.room = room; h.sessions.root.time.busy++
    await h.context(); await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
    await h.tool('autopilot', { action: 'pass' })
    const { run } = await h.state()
    assert.equal(run.review, ''); assert(run.complete)
  }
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

test('Maximum tracks an automatic final review without a coordinator review call', async t => {
  const room = { enabled: true, people: [] }, h = await setup(t, { room })
  h.sessions.root.agent = 'autopilot'
  await h.configure({ mode: 'maximum' }); await h.context()
  assert.equal((await h.state()).run.started, h.sessions.root.time.busy)
  await h.tool('edit', { path: 'cart.js' }); await h.tool('edit', { path: 'tax.js' })
  await h.tool('shell', { command: 'npm test' })
  const pass = () => h.tool('autopilot', { action: 'pass' })
  room.reviewerID = 'r'; room.people.push({ sessionID: 'r' }); room.review = 'working'
  h.sessions.r = { ...h.sessions.root, metadata: { swarmOwner: 'root' }, time: { busy: 120 } }
  assert.match(await h.context('r'), /fresh inspection/)
  await h.tool('read', { path: 'cart.js' }, 0, 'r')
  room.review = 'approved'; await assert.rejects(pass(), /одобрение/)
  h.sessions.r.time.busy++; room.review = 'working'; await h.context('r')
  await h.tool('read', { path: 'tax.js' }, 0, 'r')
  room.review = 'approved'; await assert.rejects(pass(), /одобрение/)
  h.sessions.r.time.busy++; room.review = 'working'; await h.context('r')
  await h.tool('read', { path: 'cart.js' }, 0, 'r')
  await h.context('r'); await h.tool('read', { path: 'tax.js' }, 0, 'r')
  room.review = 'approved'; await h.context(); await pass()
  assert.equal((await h.state()).run.review, 'passed')
  await h.tool('edit', { path: 'cart.js' }); await h.tool('shell', { command: 'npm test' })
  await h.context('r'); await h.tool('read', { path: 'cart.js' }, 0, 'r'); await h.tool('read', { path: 'tax.js' }, 0, 'r')
  await assert.rejects(pass(), /одобрение/)
  assert.equal((await h.state()).run.review, 'pending')
})

test('Maximum requires every edited source to be inspected by the same reviewer in one round', async t => {
  const room = { enabled: true, people: [{ sessionID: 'r' }, { sessionID: 'w' }], reviewerID: 'r' }
  const h = await setup(t, { room })
  h.sessions.root.agent = 'autopilot'
  await h.configure({ mode: 'maximum' }); await h.context()
  for (const id of ['r', 'w']) {
    h.sessions[id] = { ...h.sessions.root, metadata: { swarmOwner: 'root' } }
    await h.context(id)
  }
  await h.tool('patch', { patchText: '*** Update File: cart.js\n*** Update File: tax.ts\n*** Move to: total.ts\n*** Update File: README.md' })
  await h.tool('shell', { command: 'npm test' })
  const pass = () => h.tool('autopilot', { action: 'pass' })
  for (const paths of [['cart.js', 'cart.js'], ['total.ts'], ['cart.js', 'total.ts']]) {
    room.review = 'working'; await h.tool('swarm', { action: 'review' })
    for (const path of paths) await h.tool('read', { path }, 0, 'r')
    await h.tool('read', { path: 'total.ts' }, 0, 'w')
    room.review = 'approved'; await h.tool('swarm_wait')
    if (new Set(paths).size < 2) await assert.rejects(pass(), /одобрение/)
    else await pass()
  }
  assert((await h.state()).run.complete)
  // A direct follow-up starts another turn of this worker, even if it did
  // not go through the coordinator's review tool.
  h.sessions.r.time = { busy: 201 }
  await h.context('r'); await h.tool('read', { path: 'total.ts' }, 0, 'r')
  await assert.rejects(pass(), /одобрение/)
  await h.context('r'); await h.tool('read', { path: 'cart.js' }, 0, 'r'); await pass()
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
  await h.configure({ mode: 'maximum' }); assert.match(await h.context(), /8 concurrent/)
  assert.match(await h.context('w'), /assigned files/)
  const review = await h.context('reviewer')
  assert.match(review, /fresh inspection/); assert.doesNotMatch(review, /reuse board|Local suggestions/)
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

test('symbol lookups are chat-local, expire on source changes and cannot broaden explicit paths', async t => {
  const h = await setup(t), { root } = h.sessions
  h.sessions.other = { ...root }
  const text = 'export function computeTotal() { return "not in prompts" }'
  await h.context(); await h.tool('read', { path: 'cart.js' }, 0, 'root', text)
  assert.equal((await h.state()).symbolCount, 1)
  await h.configure({ sessionID: 'other', optimize: false })
  assert.equal((await h.state()).symbolCount, 1); assert.equal((await h.state()).optimize, true)
  await h.configure({ sessionID: 'other', optimize: true })
  await h.emit('session.execution.succeeded', 180); root.time = { busy: 200 }
  const prompt = await h.context('root', 'Find computeTotal()')
  assert.match(prompt, /"definitions":\[\{"file":"cart.js","symbol":"computeTotal","line":1/)
  assert.doesNotMatch(prompt, /not in prompts/)
  assert.doesNotMatch(await h.context('other', 'Find computeTotal()'), /cart.js/)
  root.time = { busy: 300 }; assert.doesNotMatch(await h.context('root', 'Find computeTotal in missing.js'), /cart.js/)
  await writeFile(path.join(h.dir, 'cart.js'), 'something entirely different')
  root.time = { busy: 400 }; assert.doesNotMatch(await h.context('root', 'Find computeTotal()'), /cart.js/)
  await h.tool('read', { path: 'cart.js' }, 0, 'root', text)
  await h.tool('write', { path: 'cart.js' }, 0, 'other')
  assert.equal((await h.state()).symbolCount, 0)
  assert.doesNotMatch(JSON.stringify([...h.store]), /computeTotal|not in prompts/)
})

test('successful read receipts allow exact duplicates only until an edit, permission change or opt-out', async t => {
  const h = await setup(t), content = '1: export class ShoppingCart {}\n' + ' '.repeat(500)
  await h.context()
  const messages = []
  const read = async () => {
    const input = { path: 'cart.js' }, id = await h.tool('read', input, 0, 'root', content)
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', input }] },
      { role: 'tool', content: [{ type: 'tool-result', id, name: 'read', result: { type: 'content', value: [{ type: 'text', text: content }] } }] })
  }
  const invoke = async () => {
    const event = { sessionID: 'root', agent: 'build', messages: messages.slice(), system: [] }
    await h.hooks.context(event)
    return event.messages.at(-1).content[0].result.value[0].text
  }
  await read(); await read(); assert.match(await invoke(), /Identical read/)
  assert.equal((await h.state()).run.repeats, 1)
  assert.equal((await h.state()).run.cacheHits, 1)
  await h.tool('write', { path: 'cart.js' }); assert.equal(await invoke(), content)
  assert.equal((await h.state()).run.repeats, 0)
  await read(); await read(); assert.match(await invoke(), /Identical read/)
  assert.equal((await h.state()).run.cacheHits, 2)
  h.sessions.root.permissions = [{ action: 'read', resource: '*', effect: 'deny' }]
  assert.equal(await invoke(), content); assert.equal((await h.state()).symbolCount, 0)
  await h.configure({ optimize: false }); h.sessions.root.permissions = []; h.sessions.root.time.busy++
  await h.context(); await read(); await read(); assert.equal(await invoke(), content)
  assert.equal((await h.state()).symbolCount, 0)
})

test('interleaved read ranges reuse parsed declarations and mismatched bodies retire stale entries', async t => {
  const h = await setup(t)
  await h.context()
  const read = (offset, name) => h.tool('read', { path: 'cart.js', offset, limit: 1 }, 0, 'root', `${offset}: export class ${name} {}`)
  await read(1, 'Cart'); await read(3, 'Item'); await read(1, 'Cart')
  assert.equal((await h.state()).run.cacheHits, 1); assert.equal((await h.state()).symbolCount, 2)
  await read(3, 'Order')
  assert.equal((await h.state()).symbolCount, 1)
  h.sessions.root.time.busy++
  assert.doesNotMatch(await h.context('root', 'Find Item'), /definitions/)
  h.sessions.root.time.busy++
  assert.match(await h.context('root', 'Find Order'), /"symbol":"Order","line":3/)
})

test('prepare only indexed neighbours after visible reads; respect narrower follow-ups, pressure and mixed case', async t => {
  const options = {}, h = await setup(t, options)
  for (const name of ['CartView.ts', 'Totals.ts', 'CartView.test.ts']) await writeFile(path.join(h.dir, name), '')
  const text = 'Покажи зависимости CartView', content = "import { total } from './Totals'\nexport class CartView {}"
  const input = { path: 'CartView.ts' }
  await h.context('root', text)
  const id = await h.tool('read', input, 0, 'root', content)
  const messages = [{ role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', input }] },
    { role: 'tool', content: [{ type: 'tool-result', id, name: 'read', result: { type: 'text', value: content } }] }]
  assert.equal((await h.state()).symbolCount, 1)
  assert.doesNotMatch(await h.context('root', text), /Totals/)
  assert.match(await h.context('root', text, messages), /Totals\.ts/)
  assert.doesNotMatch(await h.context('root', 'CartView.ts и зависимости', messages), /Totals/)
  options.pressure = 'memory'
  assert.doesNotMatch(await h.context('root', text, messages), /Totals/)
  assert.equal((await h.state()).run.parallel, 1)
  options.pressure = ''
  await h.tool('edit', { path: process.platform === 'win32' ? 'cartview.ts' : 'CartView.ts' })
  assert.equal((await h.state()).symbolCount, 0)
  assert.doesNotMatch(await h.context('root', text, messages), /Totals/)
})

test('the native shell plan is withdrawn for serial instructions, exclusions, low limits and a busy CPU', async t => {
  const options = {}, h = await setup(t, options)
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', typecheck: 'tsc --noEmit' } }))
  const afterEdit = async text => {
    h.sessions.root.time.busy++
    await h.context('root', text); await h.tool('edit', { path: 'cart.js' })
    return h.context('root', text)
  }
  assert.match(await afterEdit('Исправь корзину'), /parallel foreground shell calls/)
  options.pressure = 'cpu'
  assert.match(await h.context(), /one at a time/)
  assert.equal((await h.api.policy({ sessionID: 'root' })).parallel, 1)
  options.pressure = ''
  assert.match(await afterEdit('Проверяй по очереди'), /one at a time/)
  assert.doesNotMatch(await afterEdit('Исправь, но не запускай тесты'), /parallel foreground|npm test/)
  await h.configure({ mode: 'fast' })
  assert.doesNotMatch(await afterEdit('Исправь корзину'), /parallel foreground/)
  const explicit = await afterEdit('Исправь корзину, npm test, npm run typecheck')
  assert.match(explicit, /one at a time/)
  assert.doesNotMatch(explicit, /parallel foreground/)
  assert.equal((await h.api.policy({ sessionID: 'root' })).parallel, 3)
})

test('verified co-edits persist as bounded path pairs; an edit or forget invalidates the association', async t => {
  const h = await setup(t)
  await writeFile(path.join(h.dir, 'rules.js'), '')
  const edit = async () => {
    await h.context()
    for (const file of ['cart.js', 'rules.js']) await h.tool('edit', { path: file })
  }
  await edit(); await h.emit('session.execution.succeeded', 130)
  assert.deepEqual((await h.state()).pairs, [])
  h.sessions.root.time.busy = 200; await edit(); await h.tool('shell', { command: 'npm test' })
  await h.emit('session.execution.succeeded', 230)
  const restart = await setup(t, h); await restart.context()
  assert.deepEqual((await restart.state()).pairs, [['cart.js', 'rules.js']])
  await restart.tool('edit', { path: 'rules.js' }); await tick()
  assert.deepEqual((await restart.state()).pairs, [])
  const cleared = await h.configure({ forget: true }); assert.deepEqual(cleared.pairs, []); assert.deepEqual(cleared.history, [])
})

test('game and quiet mode throttle work without downgrading Maximum, verification or review', async t => {
  const h = await setup(t, { room: { enabled: true, people: [] } })
  await writeFile(path.join(h.dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', typecheck: 'tsc --noEmit', lint: 'eslint .', build: 'tsc' } }))
  await h.configure({ mode: 'maximum' })
  const prompt = await h.context('root', 'Исправь корзину, только смотри у меня катка')
  assert.match(prompt, /up to 1 concurrent/); assert.match(prompt, /independent Swarm review/)
  await h.tool('edit', { path: 'cart.js' })
  const { run } = await h.state(); assert.equal(run.pressure, 'game'); assert.equal(run.review, 'pending')
  assert.equal(run.checks.length, 4); assert.deepEqual(run.together, [])
  assert.match(await h.context(), /one at a time/)
  await h.configure({ quiet: true }); h.sessions.root.time.busy = 200; await h.context()
  assert.equal((await h.api.policy({ sessionID: 'root' })).parallel, 1)
  assert.equal((await h.state()).run.pressure, 'quiet')
  const resumed = await h.configure({ quiet: false })
  assert.equal(resumed.run.mode, 'maximum'); assert.equal(resumed.run.parallel, 8)
  await assert.rejects(h.configure({ quiet: 'no' })); await assert.rejects(h.configure({ optimize: 42 }))
})

test('RPC state omits missing token counters from active runs and history while preserving measured zero', async t => {
  const h = await setup(t)
  const snapshot = async () => {
    const state = await h.state()
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)))
    return state
  }
  await snapshot(); await h.context()
  assert(!Object.hasOwn((await snapshot()).run, 'tokens'))
  await h.emit('session.execution.succeeded', 150)
  const old = await snapshot()
  assert(!Object.hasOwn(old.run, 'tokens')); assert(!Object.hasOwn(old.history[0], 'tokens'))
  assert.equal(old.history[0].measured, 0)
  h.sessions.root.time.busy = 200; await h.configure({ mode: 'fast' }); await h.context()
  await h.emit('session.step.ended', 210, 'root', { input: 0 })
  assert.equal((await snapshot()).run.tokens, 0)
  await h.emit('session.execution.succeeded', 250)
  const { run, history } = await snapshot()
  assert.equal(run.tokens, 0); assert.equal(history.find(r => r.mode === 'fast').tokens, 0)
})

test('early auxiliary usage counts once, excluding earlier executions and abandoned starts', async t => {
  const h = await setup(t), root = h.sessions.root, event = { sessionID: 'root' }
  root.tokens = { input: 1000, cache: { read: 400 } }
  await h.hooks.title(event)
  root.tokens.input += 7; root.tokens.cache.read += 5
  await h.hooks.compaction(event)
  root.tokens.input += 15
  await h.context()
  assert.equal((await h.state()).run.tokens, 27)
  await h.emit('session.usage.updated', 110, 'root', root.tokens)
  await h.emit('session.execution.succeeded', 120)
  assert.equal((await h.state()).history[0].tokens, 27)
  root.time.busy = 200; await h.hooks.title(event)
  root.tokens.input += 50; root.time.busy = 300
  await h.context(); assert.equal((await h.state()).run.tokens, undefined)
  root.tokens.input += 8; await h.context(); assert.equal((await h.state()).run.tokens, 8)
})

test('diagnostics and usage stay separate from check evidence and private tool output', async t => {
  const h = await setup(t, { room: { enabled: true, people: [{ sessionID: 'w' }] } })
  h.sessions.root.tokens = { input: 100 }
  h.sessions.w = { ...h.sessions.root, tokens: { input: 0 }, metadata: { swarmOwner: 'root' } }
  await h.context(); await h.context('w')
  await h.emit('session.step.ended', 105, 'root', { input: 32, output: 18 })
  await h.emit('session.usage.updated', 106, 'root', { input: 150 })
  await h.emit('session.step.ended', 107, 'w', { input: 9 })
  await h.tool('shell', { command: 'npm test' }, 1, 'root', 'TypeError: secret details\n    at f (cart.js:15:2)')
  const prompt = await h.context(); assert.match(prompt, /TypeError/); assert.doesNotMatch(prompt, /secret details/)
  const { run } = await h.state(); assert.equal(run.tokens, 59); assert(!run.complete)
  assert.deepEqual(run.diagnostics, [{ kind: 'TypeError', file: 'cart.js', line: 15 }])
  await h.tool('shell', { command: 'npm test' }); assert.deepEqual((await h.state()).run.diagnostics, [])
  await h.emit('session.execution.succeeded', 300)
  const state = await h.state(); assert.equal(state.run.tokens, 59); assert.equal(state.history[0].checked, 1)
  assert.equal(state.history[0].tokens, 59); assert.equal(state.history[0].fixes, 1)
})

test('OpenCode 2.6.7 SDK messages and usage events pass through the registered hooks without altering replay', async t => {
  const { Message, ToolCallPart } = await import('@opencode/ai')
  const { Step, UsageUpdated, Execution } = await import('@opencode/schema/session-event')
  const h = await setup(t), sessionID = 'ses_example'
  const tokens = input => ({ input, output: 2, reasoning: 3, cache: { read: 4, write: 1 } })
  h.sessions[sessionID] = { ...h.sessions.root, tokens: tokens(100) }
  const messages = [Message.user('Find ShoppingCart')]
  const request = async () => {
    const event = { agent: 'build', sessionID, messages: messages.slice(), system: [] }
    await h.hooks.context(event)
    return event.messages
  }
  await request()
  const body = '1: export class ShoppingCart {}\n' + 'x'.repeat(4096)
  const text = { type: 'text', text: body }, attachment = { type: 'file', uri: 'file:///attachment', mime: 'image/png' }
  for (const content of [[text], [text], [text, attachment]]) {
    const input = { path: 'cart.js' }, id = await h.tool('read', input, 0, sessionID, content)
    messages.push(Message.assistant(ToolCallPart.make({ id, name: 'read', input })),
      Message.tool({ id, name: 'read', result: content, resultType: 'content' }))
  }
  const sent = await request()
  assert.equal(sent[2].content[0].result.value[0].text, body)
  assert.match(sent[4].content[0].result.value[0].text, /Identical read/)
  assert.equal(messages[4].content[0].result.value[0].text, body)
  assert.deepEqual(sent[6].content[0].result.value, [text, attachment])
  assert.equal(Message.make(sent[4]).content[0].id, messages[4].content[0].id)
  let n = 0
  for (const [schema, fields] of [
    [UsageUpdated, { cost: 0, tokens: tokens(150) }],
    [Step.Ended, { assistantMessageID: 'msg_sample', cost: 0, tokens: tokens(40), finish: 'stop' }],
    [Execution.Succeeded, {}],
  ]) {
    const envelope = { id: `evt_test${++n}`, created: 100 + n, type: schema.type, data: { sessionID, ...fields } }
    if (schema.durable) envelope.durable = { aggregateID: sessionID, seq: n, version: schema.durable.version }
    h.events.emit('event', schema.make(envelope))
  }
  await tick()
  const { run, history } = await h.state(sessionID)
  assert.equal(run.cacheHits, 1); assert.equal(run.repeats, 1); assert.equal(run.tokens, 50)
  assert.equal(history[0].tokens, 50); assert.equal(history[0].eligible, 0)
  t.diagnostic(`SDK: ${run.compacted} duplicate characters removed from ${body.length}; native history and attachment preserved`)
})
