import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import path from 'node:path'
import cortex from '../server.js'
import { clean, recall, restore, limits } from '../memory.js'

async function setup(t, options = {}) {
  const values = options.store ?? new Map(), location = { directory: path.resolve(options.dir ?? 'first') }
  const sessions = new Map(), transcripts = options.transcripts ?? new Map(), events = new EventEmitter(), changed = [], permissions = [], hooks = {}
  const add = (id, overrides) => {
    const s = { id, agent: 'build', location, time: { busy: Date.now() + 10000 }, ...overrides }
    sessions.set(id, s); return s
  }
  add('site'); add('bot'); add('other', { agent: 'autopilot' })
  let rpc, tool
  const dispose = await cortex.setup({ location,
    storage: {
      get: async k => { if (options.unread) throw Error('offline'); return structuredClone(values.get(k)) },
      set: async (k, v) => { if (options.fail) throw Error('offline'); await tick(); values.set(k, structuredClone(v)) },
    },
    rpc: { register(def, methods) {
      assert.equal(def.id, 'cortex'); rpc = methods
      return { events: { emit: async (_, data) => changed.push(data) } }
    } },
    permission: { assert: async input => { permissions.push(input); if (options.deny) throw Error('denied'); await options.authorize?.() } },
    tool: { transform(fn) { fn({ add(spec) { tool = spec } }) } },
    session: { hook(name, fn) { hooks[name] = fn }, get: async ({ sessionID }) => sessions.get(sessionID), context: async ({ sessionID }) => structuredClone(transcripts.get(sessionID) ?? []),
      create: async input => add('new-' + sessions.size, input) },
    event: { async *subscribe({ signal, types }) {
      for await (const [e] of on(events, 'event', { signal })) if (types.includes(e.type)) yield e
    } },
  })
  t.after(dispose)
  const state = (sessionID = 'site') => rpc.state({ sessionID })
  return { rpc, sessions, transcripts, add, values, changed, events, permissions, state, tool, dispose,
    async change(op, fields = {}, sessionID = 'site') {
      const { revision, space } = await state(sessionID)
      return rpc.change({ sessionID, revision, space, op, ...fields })
    },
    async context(sessionID = 'site', overrides = {}) {
      const event = { agent: sessions.get(sessionID)?.agent, sessionID, tools: { read: {}, cortex_save: tool }, system: [], messages: [], ...overrides }
      await hooks.context(event)
      return { ...event, text: event.system.map(p => p.text).join(' ') }
    },
    save(text, sessionID = 'site', overrides = {}) {
      return tool.execute({ text }, { sessionID, agent: sessions.get(sessionID)?.agent, signal: new AbortController().signal, ...overrides })
    },
  }
}

async function eventually(read, match) {
  for (let i = 0; i < 30; i++) {
    const value = await read()
    if (match(value)) return value
    await tick()
  }
  throw new Error('Timed out waiting for Cortex event')
}

test('no model data, no tool and no writes until a project is explicitly selected', async t => {
  const h = await setup(t)
  assert.deepEqual((await h.context()).tools, { read: {} })
  assert.equal((await h.context()).text, '')
  await assert.rejects(h.save('Nope'))
  assert.equal(h.values.size, 0)
  assert.equal(h.tool.options.codemode, false)
  assert.deepEqual(Object.keys(h.tool.input.properties), ['text'])
  assert.equal(h.tool.input.additionalProperties, false)
})

test('new chat, main chat, another folder and another subproject keep separate memory across reload', async t => {
  const h = await setup(t)
  const site = await h.change('create', { text: 'Сайт' })
  await h.context(); await h.save('Суммы храним в копейках.')
  const bot = await h.change('create', { text: 'Бот' }, 'bot')
  assert.notEqual(bot.space, site.space)
  await h.context('bot'); await h.save('Команды начинаются с /', 'bot')
  await h.change('select', { space: site.space }, 'other')
  assert.match((await h.context('other')).text, /копейках/)
  assert.doesNotMatch((await h.context('other')).text, /Команды|Бот/)
  assert.doesNotMatch((await h.context('bot')).text, /Сайт|копейках/)
  assert.deepEqual((await h.state('')).notes, [])
  await h.dispose()
  const second = await setup(t, { store: h.values, dir: 'second' })
  assert.deepEqual((await second.state()).spaces, [])
  const reload = await setup(t, { store: h.values })
  assert.equal((await reload.state('other')).space, site.space)
  assert.equal((await reload.state('bot')).notes[0].by, 'agent')
  assert.equal((await reload.state()).notes[0].text, 'Суммы храним в копейках.')
  assert.deepEqual(Object.keys(h.changed[0]), ['revision'])
})

test('start validates input before creating the new chat; no draft text, attachments or prompt are needed', async t => {
  const h = await setup(t), model = { providerID: 'local', id: 'offline', variant: 'high' }
  const request = { op: 'create', agent: 'build', model, text: '  Site   A ', revision: 0 }
  for (const bad of [{ text: ' ' }, { agent: 'plan' }, { op: 'remove' }, { op: 'select', space: 'unknown' }]) {
    assert.ok((await h.rpc.start({ ...request, ...bad })).error)
  }
  assert.equal(h.sessions.size, 3)
  const a = await h.rpc.start(request)
  assert.equal(a.spaces[0].name, 'Site A'); assert.ok(a.auto)
  assert.deepEqual(h.sessions.get(a.sessionID).model, model)
  assert.ok((await h.rpc.start({ ...request, revision: 1, text: 'site a' })).error)
  const b = await h.rpc.start({ agent: 'autopilot', model, op: 'select', space: a.space, revision: 1 })
  assert.notEqual(a.sessionID, b.sessionID); assert.equal(b.space, a.space)
  assert.equal((await h.state('')).space, '')
})

test('automatic notes are append-only, de-duplicated, editable by the user and removable', async t => {
  const h = await setup(t)
  await h.change('create', { text: 'Сайт' }); await h.context()
  await h.save('Учитываем налог.')
  assert.match((await h.save('УЧИТЫВАЕМ   налог.')).content, /Уже/)
  const { notes, revision } = await h.state(), id = notes[0].id
  assert.equal(notes.length, 1); assert.equal(revision, 2)
  const edit = await h.change('edit', { id, text: 'Налог включён в цену.' })
  assert.equal(edit.notes[0].by, 'user'); assert.equal(edit.notes[0].id, id)
  assert.match((await h.context()).text, /включён/)
  assert.ok((await h.change('remove')).error)
  assert.equal((await h.change('delete', { id })).notes.length, 0)
  assert.doesNotMatch((await h.context()).text, /включён/)
  assert.equal((await h.change('remove')).spaces.length, 0)
})

test('read-only is per chat, detach also stops recall and invalidates already issued tools', async t => {
  const h = await setup(t)
  const { space } = await h.change('create', { text: 'Site' })
  await h.change('select', { space }, 'other')
  await h.context(); await h.save('Public prices include tax.')
  await h.change('auto', { auto: false })
  await assert.rejects(h.save('Late save'))
  const read = await h.context()
  assert.equal(read.tools.cortex_save, undefined); assert.match(read.text, /include tax/)
  assert.ok((await h.context('other')).tools.cortex_save)
  await h.change('detach'); assert.equal((await h.context()).text, '')
  assert.equal((await h.state('other')).notes.length, 1)
})

test('successful tasks are captured locally without a model tool call, while failed and read-only tasks are ignored', async t => {
  const h = await setup(t)
  await h.change('create', { text: 'Site' })
  await h.context()
  const started = h.sessions.get('site').time.busy
  h.transcripts.set('site', [
    { type: 'user', text: 'Запомни: используем строгую типизацию.' },
    { type: 'assistant', content: [{ type: 'text', text: 'Решение: используем строгую типизацию.' }] },
  ])
  h.events.emit('event', { type: 'session.execution.succeeded', created: started + 1, data: { sessionID: 'site' } })
  const saved = await eventually(() => h.state(), value => value.notes.length === 1)
  assert.deepEqual(saved.notes.map(note => [note.text, note.by]), [['используем строгую типизацию.', 'agent']])

  h.sessions.get('site').time.busy++
  await h.context()
  h.transcripts.set('site', [{ type: 'user', text: 'Решение: этот ход должен завершиться ошибкой.' }])
  const failed = h.sessions.get('site').time.busy
  h.events.emit('event', { type: 'session.execution.failed', created: failed + 1, data: { sessionID: 'site' } })
  await tick(); assert.equal((await h.state()).notes.length, 1)

  h.sessions.get('site').time.busy++
  await h.context()
  await h.change('auto', { auto: false })
  h.transcripts.set('site', [{ type: 'user', text: 'Решение: запись после отключения не нужна.' }])
  h.events.emit('event', { type: 'session.execution.succeeded', created: h.sessions.get('site').time.busy + 1, data: { sessionID: 'site' } })
  await tick(); assert.equal((await h.state()).notes.length, 1)
})

test('no mid-task rerouting when selection changes during a permission prompt', async t => {
  const gate = Promise.withResolvers(), asked = Promise.withResolvers()
  const h = await setup(t, { authorize() { asked.resolve(); return gate.promise } })
  await h.change('create', { text: 'First' }); await h.context()
  const save = h.save('First only'); await asked.promise
  const now = await h.change('create', { text: 'Second' })
  gate.resolve(); await assert.rejects(save)
  assert.equal((await h.context()).text, '')
  assert.equal((await h.state()).notes.length, 0)
  h.sessions.get('site').time.busy++
  assert.match((await h.context()).text, /Second/)
  await h.save('Second only'); assert.equal((await h.state()).space, now.space)
})

test('permission denial, cancellation, archived, Plan, workers and unbound sessions cannot save', async t => {
  const options = { deny: true }, h = await setup(t, options)
  const { space } = await h.change('create', { text: 'Site' }); await h.context()
  await assert.rejects(h.save('denied'), /denied/)
  assert.deepEqual(h.permissions[0], { sessionID: 'site', agent: 'build', action: 'cortex_save', resources: [space] })
  options.deny = false
  for (const overrides of [{ signal: AbortSignal.abort() }, { agent: 'plan' }, { automation: {} }, { codemode: true }]) await assert.rejects(h.save('wrong', 'site', overrides))
  assert.equal((await h.context('site', { agent: 'plan' })).text, '')
  const current = h.sessions.get('site')
  for (const delta of [{ parentID: 'other' }, { metadata: { swarmOwner: 'other' } }, { location: { directory: path.resolve('second') } }, { time: { archived: 1 } }]) {
    h.add('site', { ...current, ...delta }); assert.ok((await h.state()).error)
    assert.equal((await h.context()).text, ''); await assert.rejects(h.save('disallowed'))
  }
  assert.ok((await h.state('missing')).error); assert.ok((await h.state('__proto__')).error)
  h.sessions.set('site', current); assert.deepEqual((await h.state()).notes, [])
})

test('serialized concurrent saves respect the three-write limit, stale GUI mutations fail, another task resets quota', async t => {
  const h = await setup(t)
  const { revision } = await h.change('create', { text: 'Site' }); await h.context()
  const results = await Promise.allSettled(['one', 'two', 'three', 'four'].map(s => h.save(s)))
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 3)
  const shared = await h.state()
  assert.equal(shared.notes.length, limits.writes)
  assert.ok((await h.change('delete', { id: shared.notes[0].id, revision })).error)
  assert.equal((await h.context()).tools.cortex_save, undefined)
  h.sessions.get('site').time.busy++
  assert.ok((await h.context()).tools.cortex_save)
  await h.save('four'); assert.equal((await h.state()).notes.length, 4)
})

test('storage errors and corrupt values do not overwrite existing records or consume quota', async t => {
  const options = { unread: true }, h = await setup(t, options)
  assert.ok((await h.state()).error)
  assert.ok((await h.rpc.change({ revision: 0, sessionID: 'site', op: 'create', text: 'Site' })).error)
  assert.equal(h.values.size, 0); options.unread = false
  await h.state(); await h.change('create', { text: 'Site' }); await h.context()
  options.fail = true
  for (let i = 0; i < 3; i++) await assert.rejects(h.save('unsaved'))
  assert.ok((await h.change('add', { text: 'unsaved' })).error)
  assert.equal((await h.state()).revision, 1)
  options.fail = false; await h.save('saved')
  const [key] = h.values.keys(); h.values.set(key, { format: 2 })
  const corrupt = await setup(t, { store: h.values })
  assert.ok((await corrupt.state()).error); assert.deepEqual(h.values.get(key), { format: 2 })
  assert.throws(() => restore(null))
})

test('archive detaches only that session, leaves decisions available, and prevents accidental space removal', async t => {
  const h = await setup(t), { space } = await h.change('create', { text: 'Site' })
  await h.change('select', { space }, 'other'); assert.ok((await h.change('remove')).error)
  await h.change('add', { text: 'Tax included' })
  h.events.emit('event', { type: 'session.archived', data: { sessionID: 'site' } }); await tick()
  assert.equal((await h.state()).space, ''); assert.equal((await h.state('other')).notes.length, 1)
})

test('memory limits and content filters apply to both notes and subproject names', () => {
  for (const text of [' ', '```js', 'https://example.org', 'sk-' + 'x'.repeat(12), 'Bearer exampleToken', 'test@example.org',
    'пароль: тест', 'token = abc', 'foo\u0000bar', 'abc\u202edef', '12345678:' + 'a'.repeat(33), 'a'.repeat(281)]) {
    assert.throws(() => clean(text)); assert.throws(() => clean(text, 'name'))
  }
  assert.equal(clean('  Тесты\r\n   локальные. '), 'Тесты локальные.')
  assert.equal(clean('ю'.repeat(280)).length, 280); assert.throws(() => clean('ю'.repeat(49), 'name'))
})

test('full memory never evicts a decision or replaces the selected subproject', async t => {
  const h = await setup(t)
  let current
  for (let i = 0; i < limits.spaces; i++) current = await h.change('create', { text: `Topic ${i}` })
  assert.ok((await h.change('create', { text: 'Extra' })).error)
  assert.deepEqual(await h.state(), current)
  for (let i = 0; i < limits.notes; i++) current = await h.change('add', { text: `Decision ${i}` })
  assert.ok((await h.change('add', { text: 'Extra' })).error)
  const { tools, text } = await h.context()
  assert.equal(tools.cortex_save, undefined); assert.equal(text.match(/Decision /g).length, limits.recall)
  await assert.rejects(h.save('Extra'))
  assert.deepEqual(await h.state(), current)
  const id = current.notes.at(-1).id
  const edited = await h.change('edit', { id, text: 'Updated' })
  assert.equal(edited.notes.length, limits.notes); assert.equal(edited.notes[0].id, id)
  await h.change('delete', { id })
  assert.ok((await h.context()).tools.cortex_save)
})

test('recall uses last user question, preserves newest first for ties, and limits context', () => {
  const notes = Array.from({ length: limits.notes }, (_, i) => ({ text: 'Задача ' + i }))
  notes.push({ text: 'Корзина учитывает налог' })
  const found = recall(notes, [{ role: 'user', content: [{ type: 'text', text: 'Корзина' }] }, { role: 'assistant', content: 'Задача' }])
  assert.equal(found.length, 6); assert.equal(found[0], 'Корзина учитывает налог'); assert.equal(found[1], 'Задача 0')
})
