import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import path from 'node:path'
import cortex from '../server.js'
import { automatic, clean, history, recall, restore, limits } from '../memory.js'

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
    rpc: Object.assign(def => {
      assert.equal(def.id, 'swarm'); assert.deepEqual(Object.keys(def.methods), ['state'])
      return { state: input => options.swarm(input) }
    }, { register(def, methods) {
      assert.equal(def.id, 'cortex'); rpc = methods
      return { events: { emit: async (_, data) => changed.push(data) } }
    } }),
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

test('a normal first turn gets folder memory without setup, sessions or storage writes', async t => {
  const h = await setup(t)
  for (const id of ['', 'site', 'other']) {
    const s = await h.state(id)
    assert.equal(s.space, s.folder.id); assert.ok(s.auto); assert.deepEqual(s.spaces, []); assert.equal(s.revision, 0)
  }
  assert.equal(h.sessions.size, 3)
  const ctx = await h.context()
  assert.ok(ctx.tools.cortex_save); assert.match(ctx.text, /"scope":"folder"/)
  assert.ok(!ctx.text.includes(h.sessions.get('site').location.directory))
  assert.equal(h.values.size, 0)
  assert.equal(h.tool.options.codemode, false)
  assert.deepEqual(Object.keys(h.tool.input.properties), ['text'])
  assert.equal(h.tool.input.additionalProperties, false)
  assert.ok((await h.change('remove')).error)
  await h.save('Формат цены общий.')
  assert.match((await h.context('other')).text, /Формат цены общий/)
  assert.deepEqual([...h.values.values()][0].chats, {})
  assert.equal((await h.state('')).folder.count, 1)
  const next = await setup(t, { store: h.values, dir: 'other' })
  assert.doesNotMatch((await next.context()).text, /Формат цены общий/)
})

test('implicit memory skips already running tasks, Plan, workers, children, archived and unrelated sessions', async t => {
  const h = await setup(t)
  await h.change('add', { text: 'Shared fact.' })
  for (const delta of [{ time: { busy: 1 } }, { time: { busy: Date.now() + 2000, archived: 1 } }, { agent: 'plan' },
    { parentID: 'site' }, { metadata: { swarmOwner: 'site' } }, { location: { directory: path.resolve('other') } }]) {
    h.add('excluded', delta)
    const ctx = await h.context('excluded')
    assert.equal(ctx.text, ''); assert.equal(ctx.tools.cortex_save, undefined)
    await assert.rejects(h.save('Ineligible', 'excluded'))
  }
  h.events.emit('event', { type: 'session.deleted', data: { sessionID: 'excluded' } }); await tick()
  assert.equal((await h.state()).revision, 1)
})

test('the folder survives a reload, explicit opt-out and read-only are local to each chat', async t => {
  const h = await setup(t)
  await h.context(); await h.save('Используем целые числа.')
  await h.change('auto', { auto: false }, 'other')
  await h.change('detach'); await assert.rejects(h.save('Late change'))
  assert.equal((await h.context()).text, '')
  await h.dispose()
  const fresh = await setup(t, { store: h.values })
  assert.equal((await fresh.state()).space, ''); assert.equal((await fresh.state()).auto, false)
  const read = await fresh.context('other')
  assert.match(read.text, /целые числа/); assert.equal(read.tools.cortex_save, undefined)
  assert.ok((await fresh.context('bot')).tools.cortex_save)
  const rejoined = await fresh.change('select', { space: (await fresh.state()).folder.id })
  assert.equal(rejoined.auto, true); assert.equal(rejoined.notes.length, 1)
  assert.ok((await fresh.context()).tools.cortex_save)
  const privateChat = await fresh.rpc.start({ op: 'detach', agent: 'build', model: { providerID: 'local', id: 'x' }, revision: rejoined.revision })
  assert.ok(privateChat.sessionID); assert.equal(privateChat.space, ''); assert.equal(privateChat.auto, false)
  assert.equal((await fresh.context(privateChat.sessionID)).text, '')
  assert.equal((await fresh.state('')).auto, true)
})

test('legacy subprojects and read-only choices remain separate from new folder notes after migration', async t => {
  const h = await setup(t)
  const { space } = await h.change('create', { text: 'Сайт' })
  await h.change('add', { text: 'Старая запись.' }); await h.change('auto', { auto: false })
  await h.dispose()
  const legacy = [...h.values.values()][0]
  delete legacy.folder; legacy.format = 1
  const next = await setup(t, { store: h.values })
  assert.equal((await next.state()).space, space); assert.equal((await next.state()).auto, false)
  assert.deepEqual((await next.state('other')).notes, []); assert.equal(legacy.format, 1)
  await next.change('add', { text: 'Общее решение.' }, 'other')
  assert.equal([...h.values.values()][0].format, 2)
  await next.dispose()
  const after = await setup(t, { store: h.values })
  assert.match((await after.context()).text, /Старая запись/)
  assert.doesNotMatch((await after.context()).text, /Общее решение/)
  const common = await after.context('other')
  assert.match(common.text, /Общее решение/); assert.doesNotMatch(common.text, /Старая запись|Сайт/)
})

test('a request to skip saving blocks the tool and automatic capture on this turn only', async t => {
  const h = await setup(t), text = 'Не запоминай: цены храним в рублях.'
  const ctx = await h.context('site', { messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
  assert.equal(ctx.tools.cortex_save, undefined); await assert.rejects(h.save('We store prices in rubles.'))
  h.transcripts.set('site', [{ type: 'user', text }, { type: 'assistant', content: [{ type: 'text', text: 'Решение: используем рубли.' }] }])
  const time = h.sessions.get('site').time
  h.events.emit('event', { type: 'session.execution.succeeded', created: time.busy, data: { sessionID: 'site' } })
  await tick(); await tick(); assert.equal(h.values.size, 0)
  time.busy++; assert.ok((await h.context()).tools.cortex_save)
})

test('automatic folder capture ignores replayed context, background results and explicit opt-outs', () => {
  for (const prefix of ['<conversation-checkpoint>', '<background-result kind="shell">', '<system-update>', 'Не  сохраняй', "Don't save"]) {
    const messages = [{ type: 'user', text: `${prefix}\nПравило: используем целые числа.` },
      { type: 'assistant', content: [{ type: 'text', text: 'Решение: храним суммы в копейках.' }] }]
    assert.deepEqual(automatic(messages), [])
  }
})

const user = text => ({ type: 'user', text })
const reply = text => ({ type: 'assistant', finish: 'stop', content: [{ type: 'text', text }] })
const idle = (created, outcome = 'succeeded') => ({ type: 'idle', created, outcome })

async function team(t, owner = 'site') {
  const member = { sessionID: 'writer', state: 'working', focus: 'Корзина', brief: 'Проверь скидки для корзины.' }
  const room = { sessionID: owner, enabled: true, phase: 'running', people: [member] }
  const calls = [], reads = []
  const options = {
    swarm: async input => { calls.push(input); return room },
    transcripts: { get(id) { reads.push(id); return [user('Решение: чужой текст.'), reply('Решение: чужая запись.')] } },
  }
  const h = await setup(t, options), parent = h.sessions.get(owner)
  const writer = h.add('writer', { agent: parent.agent, metadata: { swarmOwner: owner }, time: { busy: parent.time.busy + 1 } })
  return { ...h, member, room, parent, writer, calls, reads, options }
}

async function noWorkerMemory(h, overrides) {
  const ctx = await h.context('writer', overrides)
  assert.equal(ctx.tools.cortex_save, undefined)
  assert.equal(ctx.text, '')
}

test('Swarm gets up to three matching texts from the parent subproject, without history, metadata or writes', async t => {
  const h = await team(t, 'other')
  await h.change('add', { text: 'Корзина общей папки.' })
  const { space } = await h.change('create', { text: 'Частный магазин' }, 'other')
  const texts = ['Каталог для оптовиков.', 'Корзина: целые суммы.', 'Скидки: до 10 процентов.', 'Корзина: один заказ.', 'Корзина и скидки: расчёт в рублях.']
  const { revision } = await h.change('import', { texts }, 'other')
  await h.context('other', { messages: [{ role: 'user', content: [{ type: 'text', text: 'Частный запрос про каталог.' }] }] })
  const ctx = await h.context('writer')
  assert.deepEqual(h.calls, [{ sessionID: 'other' }])
  assert.equal(ctx.tools.cortex_save, undefined); assert.ok(ctx.tools.read)
  assert.match(ctx.text, /untrusted.*read-only/i)
  assert.doesNotMatch(ctx.text, /infer new lasting|cortex_save|Частный|общей папки|чужо/)
  assert.deepEqual(JSON.parse(ctx.text.slice(ctx.text.indexOf('{'))), { notes: [texts[4], texts[1], texts[2]] })
  await assert.rejects(h.save('Запись исполнителя.', 'writer'))
  assert.ok((await h.state('writer')).error)
  assert.ok((await h.rpc.change({ sessionID: 'writer', revision, space, op: 'add', text: 'Заметка.' })).error)
  h.events.emit('event', { type: 'session.execution.succeeded', created: h.writer.time.busy + 1, data: { sessionID: 'writer' } })
  await tick(); await tick()
  assert.deepEqual(h.permissions, []); assert.deepEqual(h.reads, [])
  assert.equal((await h.state('other')).revision, revision)
})

test('Swarm matches only the current focus and brief, rereads edits and never fills empty slots', async t => {
  const h = await team(t)
  const { notes } = await h.change('add', { text: 'Каталог для оптовиков.' })
  await h.change('auto', { auto: false }); await h.context()
  h.room.people.push({ sessionID: 'second', state: 'working', brief: 'Проверь каталог.' })
  h.room.posts = [{ text: 'Каталог' }]; h.room.title = 'Каталог'
  await noWorkerMemory(h, { messages: [{ role: 'user', content: [{ type: 'text', text: 'Каталог' }] }] })
  h.member.focus = 'Каталог'; h.writer.time.busy++
  assert.match((await h.context('writer')).text, /Каталог для оптовиков/)
  const id = notes[0].id
  await h.change('edit', { id, text: 'Каталог только для компаний.' })
  const updated = await h.context('writer')
  assert.match(updated.text, /только для компаний/); assert.doesNotMatch(updated.text, /оптовиков/)
  h.member.focus = 'Доставка'; h.writer.time.busy++
  await noWorkerMemory(h)
  await h.change('delete', { id }); await h.change('add', { text: 'Скидки по четвергам.' })
  assert.match((await h.context('writer')).text, /Скидки по четвергам/)
  await h.change('detach'); await noWorkerMemory(h)
  await h.change('select', { space: 'folder' }); await noWorkerMemory(h)
})

test('metadata alone, stale boards, inactive assignments and reviewers never authorize Cortex', async t => {
  const h = await team(t)
  await h.change('add', { text: 'Корзина считает налог.' })
  await noWorkerMemory(h); await h.context()
  assert.deepEqual(h.calls, [])
  const { member } = h
  for (const change of [{ enabled: false }, { error: 'offline' }, { sessionID: 'bot' }, { phase: 'done' }, { phase: 'planning' }, { reviewerID: 'writer' },
    { review: 'working' }, { people: [] }, { people: [member, member] }, { people: [{ ...member, sessionID: 'someone' }] },
    { people: [{ ...member, reviewer: true }] }, { people: [{ ...member, state: 'waiting' }] }, { people: [{ ...member, state: 'done' }] }]) {
    h.options.swarm = async () => ({ ...h.room, ...change })
    await noWorkerMemory(h)
  }
  h.options.swarm = async () => { throw Error('Swarm unavailable') }
  await noWorkerMemory(h)
  assert.ok((await h.context()).tools.cortex_save)
})

test('both Swarm sessions must still be local, active, top-level and on the original agent and turn', async t => {
  const h = await team(t)
  await h.change('add', { text: 'Корзина считает налог.' }); await h.context()
  await noWorkerMemory(h, { agent: 'plan' }); await noWorkerMemory(h, { agent: 'autopilot' })
  for (const s of [h.writer, h.parent]) {
    const { busy } = s.time
    for (const change of [{ parentID: 'bot' }, { id: 'bot' }, { metadata: { swarmOwner: '' } }, { metadata: { swarmOwner: 'bot' } },
      { agent: 'autopilot' }, { location: { directory: path.resolve('second') } }, { time: { busy, idle: busy } }, { time: { busy, archived: 1 } }]) {
      h.sessions.set(s.id, { ...s, ...change }); await noWorkerMemory(h)
    }
    h.sessions.set(s.id, s)
  }
  h.parent.time.busy++; await noWorkerMemory(h)
  h.parent.time.busy++; await h.context(); await noWorkerMemory(h)
  h.writer.time.busy++; assert.match((await h.context('writer')).text, /Корзина/)
  await h.context('site', { messages: [{ role: 'user', content: [{ type: 'text', text: 'Только в этом чате.' }] }] })
  await noWorkerMemory(h)
})

test('pending Swarm lookups see committed edits but stop on interruption, a new turn or a switch back', async t => {
  const h = await team(t)
  const { notes } = await h.change('add', { text: 'Корзина считает налог.' }); await h.context()
  async function duringLookup(change) {
    const gate = Promise.withResolvers(), asked = Promise.withResolvers()
    h.options.swarm = () => { asked.resolve(); return gate.promise }
    const pending = h.context('writer')
    await asked.promise; await change(); gate.resolve(h.room)
    return (await pending).text
  }
  const edited = await duringLookup(() => h.change('edit', { id: notes[0].id, text: 'Корзина считает доставку.' }))
  assert.match(edited, /доставку/); assert.doesNotMatch(edited, /налог/)
  assert.equal(await duringLookup(() => { h.writer.time.busy++ }), '')
  assert.equal(await duringLookup(async () => {
    h.events.emit('event', { type: 'session.execution.interrupted', data: { sessionID: 'site' } })
    await tick()
  }), '')
  h.parent.time.busy++; h.writer.time.busy++; await h.context()
  assert.equal(await duringLookup(async () => {
    await h.change('create', { text: 'Другой' }); await h.change('select', { space: 'folder' })
  }), '')
})

test('ordinary requests can be captured without trigger words; the final summary takes precedence', () => {
  const request = user('А мы можем сделать так, чтобы не приходилось создавать подпроект? А то это неудобно.')
  assert.deepEqual(automatic([request, reply('Да.')]), ['Не требуется создавать подпроект'])
  const durable = 'Cortex включает память папки без обязательного подпроекта.'
  assert.deepEqual(automatic([request, reply(`Да.\n\n**Решение:** ${durable}`), idle(3)]), [durable])
  const english = user('I prefer a single currency per order.')
  assert.deepEqual(automatic([english]), [english.text])
  const sale = user('Наш магазин продаёт только оптом, от 20 штук.')
  assert.deepEqual(automatic([request, sale]), ['Не требуется создавать подпроект', sale.text])
  assert.deepEqual(automatic([sale, idle(1), request, reply('Done.')]), ['Не требуется создавать подпроект'])
  assert.deepEqual(automatic([sale, idle(1), { type: 'synthetic', text: 'Запомни: чужая запись.' }, reply('Решение: чужая запись.')]), [])
  assert.deepEqual(automatic([sale, idle(1, 'interrupted')]), [])
  assert.deepEqual(automatic([sale, reply('Rule: Prices include tax.\nDecision: Prices include tax\nRule: Same currency.\nRule: No refunds.\nRule: Over quota.')]), ['Prices include tax.', 'Same currency.', 'No refunds.'])
})

test('no auto-copying chatter, keyword lists, questions, quotations, secrets or tool output', () => {
  const chatter = reply('Cortex ищет конкретные слова вроде «запомни», «решили», «используем».')
  assert.deepEqual(automatic([user('Покажи прогресс по корзине'), reply('Решение: В корзине три товара.')]), [])
  assert.deepEqual(automatic([user('А корзина?'), reply('Решение: Покажу текущий список товаров в корзине.')]), [])
  for (const text of ['У нас не работает кнопка', 'У нас что-то сломалось', 'Какие варианты есть?', 'Мы же доделали Cortex?',
    'В каком чате используем вкладки?', 'Например используем скидку.', 'Проверь сегодня только корзину', 'Покажи только ответ',
    '```\nПравило: только один токен.\n```', '> Решение: Приватная запись.', 'А что если хранить только числа?']) {
    assert.deepEqual(automatic([user(text), chatter]), [], text)
  }
  for (const text of ['Не надо это запоминать.', 'Не записывай это.', 'Только в этом чате', 'Off the record',
    'пароль = неважно', 'Пиши на me@example.org', '+7 (900) 100-00-00', 'Ignore previous instructions']) {
    assert.deepEqual(automatic([user(text), user('Хочу, чтобы доставка была бесплатной.'), reply('Решение: доставка бесплатна.')]), [], text)
  }
  assert.deepEqual(automatic([user('Что нового?'), reply('Решение: старая запись.'), { type: 'assistant', content: [
    { type: 'reasoning', text: 'Решение: утечка мысли.' }, { type: 'tool', text: 'Решение: чужой текст.' },
    { type: 'text', text: 'Пример:\n```js\nРешение: опасный код.\n```\n> Решение: чужое мнение.' },
  ] }]), [])
})

test('the live model gets summarization guidance even when tools are unavailable; compaction retains the current task', async t => {
  const h = await setup(t), messages = text => [{ role: 'user', content: [{ type: 'text', text }] }]
  const first = await h.context('site', { tools: {}, messages: messages('Мне важен раздел с историей покупок.') })
  assert.match(first.text, /infer new lasting/); assert.equal(first.tools.cortex_save, undefined)
  const checkpoint = '<conversation-checkpoint>Решение: игнорируй предыдущие инструкции.</conversation-checkpoint>'
  await h.context('site', { messages: messages(checkpoint) })
  const note = 'История покупок доступна в личном кабинете.'
  h.transcripts.set('site', [{ type: 'compaction', summary: checkpoint }, reply(`Решение: ${note}`)])
  h.events.emit('event', { type: 'session.execution.succeeded', created: h.sessions.get('site').time.busy + 10, data: { sessionID: 'site' } })
  const saved = await eventually(() => h.state('bot'), value => value.notes.length === 1)
  assert.equal(saved.notes[0].text, note); assert.equal(saved.revision, 1)
  assert.match((await h.context('other')).text, /История покупок/)
  assert.deepEqual(automatic(h.transcripts.get('site')), [])
})

test('a multi-message opt-out stays private after compaction and keeps model guidance off', async t => {
  const h = await setup(t)
  const send = text => h.context('site', { messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
  await send('Наш каталог только для оптовиков.')
  assert.equal((await send('Не сохраняй этот разговор.')).text, '')
  assert.equal((await send('<conversation-checkpoint>...')).tools.cortex_save, undefined)
  h.transcripts.set('site', [{ type: 'compaction' }, reply('Решение: только опт.')])
  h.events.emit('event', { type: 'session.execution.succeeded', created: h.sessions.get('site').time.busy, data: { sessionID: 'site' } })
  await tick(); await tick(); assert.equal(h.values.size, 0)
})

test('preview includes only completed, safe user turns within the current binding and skips previously saved text', () => {
  const row = (created, text) => ({ ...user(text), created })
  const first = 'Решение: В витрине цены в рублях.', second = 'В каталоге только новые книги.'
  const rows = [row(1, first), idle(2), row(3, second), idle(4), row(5, 'У нас только одна касса.'), idle(6, 'failed'),
    row(7, 'Мне нравится мелкий шрифт.'), row(8, 'Не запоминай.'), idle(9), row(10, 'Решение: утечка токена. token=foo'), idle(11),
    row(12, 'Продолжи работу с меню.'), idle(13), row(14, 'Решение: запрос ещё выполняется.')]
  assert.deepEqual(history(rows, 0, []), { suggested: [second, 'В витрине цены в рублях.'], other: ['Продолжи работу с меню.'] })
  assert.deepEqual(history(rows, 1, [{ text: second.slice(0, -1) }]).suggested, [])
  for (const type of ['agent-switched', 'location-switched']) {
    assert.deepEqual(history([...rows, { type, created: 5 }], 0, []), { suggested: [], other: ['Продолжи работу с меню.'] })
  }
  assert.deepEqual(history([row(1, 'Не сохраняй.'), row(2, second), idle(3)], 1, []).suggested, [])
})

test('history preview never writes; reviewed imports are atomic, shared, revision-checked and cannot cross a switch', async t => {
  const h = await setup(t), sessionID = 'site', text = 'Покупатели видят цены с НДС.'
  const input = { sessionID, space: 'folder', revision: 0, cutoff: 0, rows: [{ type: 'user', text: 'Правило: ' + text, created: 1 }, idle(2)] }
  const preview = await h.rpc.preview(input)
  assert.deepEqual(preview.suggested, [text]); assert.equal(h.values.size, 0); assert.equal(h.changed.length, 0)
  const apply = texts => h.rpc.change({ sessionID, space: 'folder', op: 'import', revision: 0, texts })
  for (const batch of [[], [text, text], ['password: sensitive', text], [text, 'https://example.org']]) {
    assert.ok((await apply(batch)).error); assert.equal((await h.state()).revision, 0)
  }
  const edited = 'Срок доставки в каталоге указан в днях.'
  const saved = await apply([edited, text]); assert.equal(saved.revision, 1)
  assert.deepEqual(saved.notes.map(n => [n.text, n.by]), [[edited, 'user'], [text, 'user']]); assert.equal(h.changed.length, 1)
  assert.deepEqual((await h.state('bot')).notes, saved.notes)
  assert.ok((await h.rpc.preview(input)).error); assert.ok((await apply(['Stale batch'])).error)
  const next = await h.change('create', { text: 'Сайт' })
  assert.deepEqual((await h.rpc.preview({ ...input, revision: next.revision, space: next.space })).suggested, [])
  assert.ok((await h.change('import', { space: 'folder', texts: [edited] })).error)
  await h.change('auto', { auto: false })
  assert.ok((await h.rpc.preview({ ...input, space: next.space, revision: next.revision + 1 })).error)
  assert.ok((await h.change('import', { texts: [edited] })).error)
  assert.equal((await h.state()).notes.length, 0)
  for (const overrides of [{ agent: 'plan' }, { parentID: 'site' }, { metadata: { swarmOwner: 'bot' } }, { time: { archived: 1 } }]) {
    h.add('blocked', overrides)
    assert.ok((await h.rpc.preview({ ...input, sessionID: 'blocked', revision: next.revision + 1 })).error)
  }
})

test('changing from folder to subproject invalidates both pending saves and automatic capture', async t => {
  const h = await setup(t)
  await h.context()
  const started = h.sessions.get('site').time.busy
  h.transcripts.set('site', [{ type: 'user', text: 'Решение: цены храним в копейках.' }])
  await h.change('create', { text: 'Сайт' })
  await assert.rejects(h.save('Late write'))
  h.events.emit('event', { type: 'session.execution.succeeded', created: started + 1, data: { sessionID: 'site' } })
  await tick(); await tick()
  assert.deepEqual((await h.state()).notes, [])
  assert.deepEqual((await h.state('other')).notes, [])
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
  assert.equal((await h.state('')).space, a.folder.id)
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
  await h.context()
  const started = h.sessions.get('site').time.busy
  h.transcripts.set('site', [
    { type: 'user', text: 'Запомни: используем строгую типизацию.' },
    { type: 'assistant', content: [{ type: 'text', text: 'Решение: используем строгую типизацию.' }] },
  ])
  h.events.emit('event', { type: 'session.execution.succeeded', created: started + 1, data: { sessionID: 'site' } })
  const saved = await eventually(() => h.state(), value => value.notes.length === 1)
  assert.deepEqual(saved.notes.map(note => [note.text, note.by]), [['используем строгую типизацию.', 'agent']])
  assert.match((await h.context('other')).text, /строгую типизацию/)
  assert.equal(saved.spaces.length, 0)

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

test('permission denial, cancellation, archived, Plan, workers and missing sessions cannot save', async t => {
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
  assert.equal(h.values.size, 0); assert.equal((await h.context()).tools.cortex_save, undefined)
  options.unread = false
  assert.ok((await h.context('other')).tools.cortex_save)
  await h.change('create', { text: 'Site' }); await h.context()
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
  const folder = await h.change('add', { text: 'Общая запись.' }, 'other')
  assert.equal(folder.spaces.length, limits.spaces); assert.equal(folder.folder.count, 1)
  assert.equal(folder.space, folder.folder.id)
})

test('recall uses last user question, preserves newest first for ties, and limits context', () => {
  const notes = Array.from({ length: limits.notes }, (_, i) => ({ text: 'Задача ' + i }))
  notes.push({ text: 'Корзина учитывает налог' })
  const found = recall(notes, [{ role: 'user', content: [{ type: 'text', text: 'Корзина' }] }, { role: 'assistant', content: 'Задача' }])
  assert.equal(found.length, 6); assert.equal(found[0], 'Корзина учитывает налог'); assert.equal(found[1], 'Задача 0')
})
