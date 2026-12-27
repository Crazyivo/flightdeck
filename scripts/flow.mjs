import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'

// Exercise the advisor and server modules from source and from the installed ZIP.
// The host supplies deterministic session events and shell receipts. No model,
// external commands, network, user profile or persistent storage are needed.
export async function exercise(plugins, advisor) {
  const directory = await mkdtemp(path.join(tmpdir(), 'flightdeck flow '))
  const location = { directory }, agent = 'autopilot', model = { providerID: 'fixture', id: 'offline' }
  const sessions = new Map(), hooks = new Map(), events = new EventEmitter(), dispose = [], interrupts = []
  const agents = { build: { id: 'build', permissions: [] } }, api = {}, tools = {}
  const hook = (name, fn) => hooks.set(name, [...(hooks.get(name) ?? []), fn])
  const emit = async (name, event) => { for (const fn of hooks.get(name) ?? []) await fn(event) }
  const rpc = Object.assign(({ id, methods }) => Object.fromEntries(Object.keys(methods).map(name =>
    [name, async arg => api[id][name](arg)])), {
    register({ id }, methods) { api[id] = methods; return { events: { emit: async () => {} }, dispose: async () => { delete api[id] } } },
  })
  let seq = 0, epoch = Date.now()
  const host = {
    location, rpc, permission: { hook, assert: async () => {} },
    experimental: { generate: { async text(input) {
      assert.deepEqual(input.model, model)
      assert.deepEqual(JSON.parse(input.prompt.split('\n').at(-1)), { draft: 'проверь корзину' })
      return { text: JSON.stringify({ prompt: 'Проверь корзину.' }) }
    } } },
    agent: {
      list: async () => ({ data: Object.values(agents) }),
      transform: fn => fn({ get: id => agents[id], update: (id, change) => change(agents[id] = { id }) }),
    },
    tool: { hook, transform: fn => fn({ get: name => tools[name], add: spec => { tools[spec.name] = spec } }) },
    websearch: { transform: fn => fn({ add: provider => assert.equal(provider.id, 'flightdeck-vector') }) },
    event: { async *subscribe({ signal, types }) {
      for await (const [e] of on(events, 'event', { signal })) if (types.includes(e.type)) yield e
    } },
    session: {
      hook, get: async ({ sessionID }) => sessions.get(sessionID),
      async create(input) {
        const id = `s${sessions.size}`
        const s = { ...input, id, time: { busy: epoch + 100 }, tokens: { input: 0 }, messages: [] }
        sessions.set(id, s)
        return s
      },
      async prompt({ sessionID, text }) {
        const s = sessions.get(sessionID), msg = { type: 'user', id: `msg${++seq}`, text }
        s.time.busy++; s.reply = Promise.withResolvers(); s.messages.push(msg)
        return msg
      },
      wait: async ({ sessionID }) => sessions.get(sessionID).reply.promise,
      context: async ({ sessionID }) => sessions.get(sessionID).messages,
      update: async () => {}, interrupt: async input => { interrupts.push(input) },
    },
  }
  async function context(sessionID, text, messages = [], afterFirst, id) {
    const event = { agent, model, sessionID, system: [], tools: { ...tools, read: {}, glob: {}, grep: {}, shell: {}, write: {} },
      messages: [{ id, role: 'user', content: [{ type: 'text', text }] }, ...messages] }
    for (const [index, fn] of hooks.get('context').entries()) {
      await fn(event)
      if (index === 0) await afterFirst?.()
    }
    return event
  }
  async function invoke(sessionID, tool, input, result) {
    const event = { sessionID, agent, tool, input, id: `call${++seq}` }
    await emit('execute.before', event)
    if (tools[tool]) result = await tools[tool].execute(input, { sessionID, agent, signal: AbortSignal.timeout(3000) })
    else if (tool === 'read') result = { content: await readFile(path.join(directory, input.path), 'utf8') }
    else if (tool === 'write') await writeFile(path.join(directory, input.path), input.content)
    await emit('execute.after', { ...event, status: 'completed', result })
    return event.id
  }
  async function charge(sessionID, input) {
    const s = sessions.get(sessionID)
    s.tokens = { input: s.tokens.input + input }
    events.emit('event', { type: 'session.usage.updated', created: epoch + 120, data: { sessionID, tokens: s.tokens } })
    events.emit('event', { type: 'session.step.ended', created: epoch + 121, data: { sessionID, assistantMessageID: `msg${++seq}`, tokens: { input } } })
    await tick()
  }
  try {
    const body = 'export class Cart {}\n' + '// fixture\n'.repeat(80)
    await writeFile(path.join(directory, 'cart.js'), body)
    await writeFile(path.join(directory, 'tax.js'), 'export const tax = 1')
    for (const plugin of plugins) {
      const values = new Map()
      const storage = { get: async k => values.get(k), set: async (k, v) => values.set(k, v), remove: async k => values.delete(k) }
      dispose.push(await plugin.setup({ ...host, storage }))
    }
    const edit = await api.injector.improve({ text: 'проверь корзину', model }, { signal: new AbortController().signal })
    assert.equal(JSON.parse(edit.text).prompt, 'Проверь корзину.')
    assert.equal(sessions.size, 0)
    // Use the registered state handlers, including their real empty-draft responses.
    const server = { async RpcAsync(plugin, method, input, options) {
      assert.equal(method, 'state')
      assert.deepEqual(Object.keys(input), ['sessionID'])
      assert.equal(options.directory, directory)
      return { ok: true, json: { output: await api[plugin].state(input) } }
    } }
    const suggest = (text, sessionID = '') => advisor.recommend(advisor.intent(text), 'build', server, { directory, server: 'local', sessionID })
    assert.equal(await suggest('Привет!'), undefined)
    assert.equal(await suggest('Сделай сайт с нуля'), 'autopilot')
    assert.equal(await suggest('Проверь проект на ошибки'), 'maximum')
    assert.equal(await suggest('Напиши фронт и бэк'), 'swarm')
    assert.equal(await suggest('Сделай сайт под ключ'), 'autopilot')
    assert.equal(await suggest('Сделай фронт и бэк'), 'swarm')
    assert.equal(await suggest('Используй сварм'), 'teamCommand')
    assert.equal(await suggest('Выложись на максимум'), 'teamCommand')
    assert.equal(await suggest('Подготовь релиз'), 'maximum')
    assert.equal(sessions.size, 0)
    const { sessionID } = await api.accelerator.start({ agent, model, mode: 'balanced' })
    const owner = { sessionID }, call = (...args) => invoke(sessionID, ...args)
    assert.equal((await api.mirofish.state(owner)).review, null)
    const route = await tools.vector_route.execute({ query: 'npm typescript', sources: ['npm'] }, { signal: AbortSignal.timeout(3000) })
    assert.deepEqual(JSON.parse(route.content).primary, ['npm'])
    assert.equal((await api.vector.state({})).history.length, 0)
    const request = 'Включи Swarm. Исправь корзину и запусти тесты. У меня катка.'
    const other = await api.accelerator.start({ agent, model, mode: 'fast' })
    const fast = { sessionID: other.sessionID }
    const memory = await api.cortex.change({ ...owner, revision: 0, op: 'create', text: 'Storefront' })
    assert.ok(memory.space)
    await api.cortex.change({ ...owner, revision: memory.revision, op: 'add', space: memory.space, text: 'Prices use cents.' })
    // Place the fixture's deterministic first turn after the binding timestamp.
    epoch = Date.now()
    for (const s of sessions.values()) s.time.busy = epoch + 100
    assert.equal((await api.swarm.state(fast)).enabled, false)
    await api.swarm.change({ ...fast, op: 'enable' })
    await emit('prompt', { ...owner, messageID: 'cmd', prompt: { text: request } })
    assert.equal((await api.swarm.state(owner)).enabled, false)
    assert.deepEqual(await api.accelerator.policy(owner), { mode: 'balanced', parallel: 5 })
    assert.deepEqual(await api.accelerator.policy(fast), { mode: 'fast', parallel: 3 })
    assert.equal(await suggest('Подготовь релиз', fast.sessionID), 'maximum')
    assert.equal(await suggest('Подготовь релиз'), 'maximum')
    await api.autopilot.budget({ preset: 'custom', tokens: 25_000_000 })
    // OpenCode 2.6.7 can finish naming the chat between the two context hooks.
    await emit('title', owner)
    const initial = await context(sessionID, request, [], async () => {
      const tokens = sessions.get(sessionID).tokens = { input: 12 }
      events.emit('event', { type: 'session.usage.updated', created: epoch + 105, data: { sessionID, tokens } })
      await tick()
    }, 'cmd')
    assert.ok(initial.tools.swarm && initial.system.some(p => p.text.includes('Accelerator maximum.')))
    assert.equal((await api.swarm.state(owner)).slots.reserved, true)
    assert.equal((await api.accelerator.state(owner)).run.mode, 'maximum')
    assert.equal(await suggest('Сделай фронт и бэк', sessionID), undefined)
    assert.equal(await suggest('Используй Swarm', sessionID), undefined)
    assert.equal(await suggest('Подготовь релиз', sessionID), undefined)
    assert.equal((await api.autopilot.state(owner)).run.used, 12)
    assert.equal((await api.accelerator.state(owner)).run.tokens, 12)
    await call('autopilot', { action: 'plan', plan: ['Исправить расчёт', 'Запустить тесты'] })
    const messages = []
    for (let i = 0; i < 2; i++) {
      const input = { path: 'cart.js' }, id = await call('read', input)
      messages.push({ role: 'assistant', content: [{ type: 'tool-call', name: 'read', id, input }] },
        { role: 'tool', content: [{ type: 'tool-result', name: 'read', id, result: { type: 'text', value: body } }] })
    }
    const sent = await context(sessionID, request, messages)
    assert.ok(sent.tools.cortex_save)
    assert.ok(sent.system.some(p => p.text.includes('Prices use cents.')))
    await call('cortex_save', { text: 'Use integer arithmetic.' })
    assert.equal((await api.cortex.state(owner)).notes.length, 2)
    assert.match(sent.messages.at(-1).content[0].result.value, /Identical read/)
    assert.equal(messages.at(-1).content[0].result.value, body)
    await charge(sessionID, 100)
    for (const name of ['cart', 'tax']) await call('write', { path: name + '.js', content: `export const ${name} = 2` })
    await call('autopilot', { action: 'check' })
    await call('shell', { command: 'node --test' }, { metadata: { exit: 0 } })
    const pass = () => call('autopilot', { action: 'pass', note: 'Checked changes and tests' })
    await assert.rejects(pass(), /одобрение/)
    // Leave a second team's queue active during the Maximum review. Both
    // coordinators have the same model, agent, provider and project directory.
    await emit('prompt', fast)
    const unrelated = await context(fast.sessionID, 'Read the modules')
    assert.ok(unrelated.tools.cortex_save && !unrelated.system.some(p => /Storefront|Prices use cents/.test(p.text)))
    const folder = await api.cortex.state(fast)
    assert.equal(folder.space, folder.folder.id); assert.equal(folder.notes.length, 0)
    await invoke(fast.sessionID, 'cortex_save', { text: 'Cart uses a fixed discount.' })
    assert.equal((await api.cortex.state(owner)).notes.length, 2)
    await invoke(fast.sessionID, 'autopilot', { action: 'plan', plan: ['Read modules'] })
    const readers = ['cart', 'tax', 'shipping', 'stock']
    await invoke(fast.sessionID, 'swarm', { action: 'add', tasks: readers.map(name =>
      ({ name, role: 'Read', focus: name, brief: `Inspect ${name}.js` })) })
    await tick()
    const queued = await api.swarm.state(fast)
    assert.ok([1, 3].includes(queued.parallel)) // Local load may temporarily limit starts.
    assert.deepEqual(queued.people.map(p => p.state), readers.map((_, i) => i < queued.parallel ? 'working' : 'waiting'))
    const first = sessions.get(queued.people[0].sessionID)
    assert.equal(first.metadata.swarmOwner, fast.sessionID)
    const work = await context(first.id, first.messages.at(-1).text)
    assert.ok(!work.tools.cortex_save && !work.system.some(p => /Storefront|Prices use cents|Cortex reference/.test(p.text)))
    assert(work.system.some(p => p.text.includes('Cart uses a fixed discount.')))
    assert(work.system.some(part => part.text.includes('Accelerator fast:')))
    await api.accelerator.configure({ ...fast, mode: 'balanced', quiet: true })
    assert.equal((await api.accelerator.state({ sessionID: first.id })).mode, 'fast')
    assert.equal((await api.accelerator.state(owner)).quiet, false)
    for (const files of [['cart.js'], ['cart.js', 'tax.js']]) {
      await call('swarm', { action: 'review', brief: 'Inspect cart.js and tax.js' })
      await tick()
      const room = await api.swarm.state(owner), worker = sessions.get(room.reviewerID)
      assert.equal(room.parallel, 1)
      assert.equal(room.people.length, 1)
      const review = await context(worker.id, worker.messages.at(-1).text)
      assert(!review.system.some(p => /Prices use cents|Cart uses a fixed discount/.test(p.text)))
      assert(review.system.some(part => part.text.includes('Accelerator maximum:')))
      assert.equal(worker.metadata.swarmOwner, owner.sessionID)
      assert.equal((await api.accelerator.state({ sessionID: worker.id })).mode, 'maximum')
      assert.equal((await api.accelerator.policy({ sessionID: first.id })).mode, 'fast')
      assert.deepEqual(Object.keys(review.tools).sort(), ['glob', 'grep', 'read'])
      for (const file of files) await invoke(worker.id, 'read', { path: file })
      await charge(worker.id, 15)
      worker.messages.push({ type: 'assistant', id: `msg${++seq}`, finish: 'stop',
        content: [{ type: 'text', text: `REVIEW_OK\nChecked ${files.join(', ')}` }] })
      worker.reply.resolve()
      await call('swarm_wait', {})
      if (files.length === 1) await assert.rejects(pass(), /одобрение/)
    }
    await pass()
    events.emit('event', { type: 'session.execution.succeeded', created: epoch + 250, data: owner })
    await tick()
    assert.equal((await api.swarm.state(fast)).people[0].state, 'working')
    for (const name of readers) {
      const room = await api.swarm.state(fast)
      const worker = sessions.get(room.people.find(p => p.name === name).sessionID)
      if (name !== 'cart') {
        const other = await context(worker.id, worker.messages.at(-1).text)
        assert(!other.system.some(p => /Prices use cents|Cart uses a fixed discount/.test(p.text)))
      }
      worker.messages.push({ type: 'assistant', id: `msg${++seq}`, finish: 'stop', content: [{ type: 'text', text: 'Done' }] })
      worker.reply.resolve(); await tick()
    }
    assert.deepEqual((await api.swarm.state(fast)).people.map(p => p.state), readers.map(() => 'done'))
    events.emit('event', { type: 'session.execution.interrupted', created: epoch + 260, data: fast })
    await tick()
    assert.deepEqual(await api.accelerator.policy(fast), { mode: 'balanced', parallel: 1 })
    assert.deepEqual(await api.accelerator.policy(owner), { mode: 'maximum', parallel: 8 })
    const { run, history, pairs } = await api.accelerator.state(owner)
    const { run: pilot } = await api.autopilot.state(owner)
    assert.equal(run.review, 'passed'); assert.equal(run.complete, true); assert.equal(run.pressure, 'game')
    assert.equal(run.cacheHits, 1); assert.equal(run.elapsed, 150); assert.equal(run.tokens, 142)
    assert.deepEqual(Object.fromEntries(history.map(row => [row.mode, row.checked])), { fast: 0, maximum: 1 })
    assert.deepEqual(pairs, [['cart.js', 'tax.js']])
    assert.equal(pilot.phase, 'passed'); assert.equal(pilot.limit, 25_000_000)
    assert.equal(pilot.members, 1); assert.equal(pilot.team, 30); assert.equal(pilot.used, run.tokens)

    // The same chat starts with its previous cumulative total. Compaction alone
    // can spend a small new budget before the first primary request is built.
    const chat = sessions.get(sessionID)
    chat.time = { idle: epoch + 250, busy: epoch + 300 }
    await api.autopilot.budget({ preset: 'custom', tokens: 9 })
    await emit('prompt', owner)
    await emit('compaction', owner)
    chat.tokens = { ...chat.tokens, reasoning: 3, cache: { read: 4, write: 2 } }
    const limited = await context(sessionID, 'Проверь расчёт')
    assert.deepEqual(Object.keys(limited.tools), [])
    for (const created of [305, 306]) {
      events.emit('event', { type: 'session.usage.updated', created: epoch + created, data: { sessionID, tokens: chat.tokens } })
    }
    events.emit('event', { type: 'session.execution.interrupted', created: epoch + 310, data: owner })
    await tick()
    assert.deepEqual(interrupts, [{ sessionID, resume: false }])
    const second = (await api.autopilot.state(owner)).run
    assert.equal(second.phase, 'limit'); assert.equal(second.active, false)
    assert.equal(second.steps, 0); assert.equal(second.members, 0); assert.equal(second.used, 9)
    assert.equal((await api.accelerator.state(owner)).run.tokens, second.used)

    // A fresh command during Fast must upgrade this step without replacing
    // the team or changing the settings of a different chat.
    sessions.get(fast.sessionID).time = { idle: epoch + 260, busy: epoch + 320 }
    await api.autopilot.budget({ preset: 'custom', tokens: 25_000_000 })
    await api.accelerator.configure({ ...fast, mode: 'fast', suggestions: false })
    await emit('prompt', fast)
    await context(fast.sessionID, 'Continue')
    await invoke(fast.sessionID, 'autopilot', { action: 'plan', plan: ['Keep the current team'] })
    await invoke(fast.sessionID, 'swarm', { action: 'title', title: 'Keep this team' })
    const command = 'Выложись на максимум!'
    await emit('prompt', { ...fast, messageID: 'max', delivery: 'steer', prompt: { text: command } })
    assert.equal((await api.accelerator.policy(fast)).mode, 'fast')
    const upgraded = await context(fast.sessionID, command, [], undefined, 'max')
    assert.match(upgraded.system.map(x => x.text).join(' '), /Accelerator maximum\./)
    const existing = await api.swarm.state(fast), config = await api.accelerator.state(fast)
    assert.equal(existing.title, 'Keep this team'); assert.equal(existing.slots.reserved, true)
    assert.equal(config.mode, 'maximum'); assert.equal(config.run.mode, 'maximum')
    assert.equal(config.quiet, true); assert.equal(config.suggestions, false); assert.equal(existing.parallel, 1)
    await api.accelerator.configure({ ...fast, mode: 'balanced' })
    await context(fast.sessionID, command, [], undefined, 'max')
    assert.equal((await api.accelerator.state(fast)).mode, 'balanced')
    assert.equal((await api.accelerator.state(owner)).mode, 'maximum')

    // The host runs prompt hooks at enqueue time. Neither cancellation nor a
    // newer steering message should consume or activate an unrelated command.
    const fresh = await host.session.create({ agent: 'build', model, location })
    const target = { sessionID: fresh.id }
    const enqueue = messageID => emit('prompt', { ...target, messageID, delivery: 'queue', prompt: { text: command } })
    const message = id => ({ id, role: 'user', content: [{ type: 'text', text: command }] })
    const build = async messages => {
      const event = { ...target, agent: 'build', model, messages, tools: { ...tools, subagent: {} }, system: [] }
      await emit('context', event)
      return event
    }
    await enqueue('cancelled')
    events.emit('event', { type: 'session.inbox.cancelled', data: { ...target, inboxID: 'cancelled' } })
    await tick()
    await enqueue('queued')
    const before = await build([message('cancelled'), message('old'), { ...message('queued'), role: 'assistant' }])
    assert(!before.tools.swarm && before.tools.subagent)
    assert.equal((await api.accelerator.state(target)).run.mode, 'balanced')
    await invoke(fresh.id, 'write', { path: 'before.js', content: 'export const before = 1' })
    await invoke(fresh.id, 'write', { path: 'private.js', content: 'fixture' })
    assert.equal((await api.accelerator.policy({ ...target, reviewStarted: 1 })).reviewFiles, undefined)
    const delivered = await build([message('queued'), message('next')])
    assert(delivered.tools.swarm && !delivered.tools.subagent)
    assert(delivered.system.some(p => p.text.includes('Accelerator maximum.')))
    assert.equal((await api.swarm.state(target)).slots.reserved, true)
    assert.equal((await api.accelerator.state(target)).mode, 'maximum')
    await invoke(fresh.id, 'swarm', { action: 'review', brief: 'Inspect all changes' })
    await tick()
    const reviewer = sessions.get((await api.swarm.state(target)).reviewerID)
    assert.match(reviewer.messages[0].text, /before\.js/)
    assert.doesNotMatch(reviewer.messages[0].text, /private\.js/)
    reviewer.messages.push({ type: 'assistant', id: `msg${++seq}`, finish: 'stop', content: [{ type: 'text', text: 'REVIEW_FIX\nCheck before.js' }] })
    reviewer.reply.resolve(); await tick()
    await api.swarm.change({ ...target, op: 'disable' })
    await build([message('queued')])
    assert.equal((await api.swarm.state(target)).enabled, false)
  } finally {
    for (const cleanup of dispose.reverse()) await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
}
