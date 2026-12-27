import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { intent, recommend, tips } from '../gui/advisor.ts'
import { requestsTeam } from '../gui/activation.js'

const target = { server: 'local', directory: 'E:\\sites', sessionID: 'root' }
const defaults = { scope: 'chat', mode: 'balanced', teamCommands: true, quiet: false, suggestions: true, optimize: true, commands: [] }
function services(state = {}, team = { enabled: false, teamCommands: true }, pilot = { preset: 'custom' }) {
  const plugins = { accelerator: { ...defaults, ...state }, swarm: team, autopilot: pilot }
  return { plugins, calls: [], IsLive: () => true,
    async RpcAsync(plugin, method, input, options) {
      this.calls.push({ plugin, method, input, options })
      if (!plugins[plugin]) return { ok: false }
      const output = { ...input, ...plugins[plugin] }
      return { ok: true, json: plugin === 'accelerator' ? { output } : output }
    },
  }
}

test('classifies a draft locally and prioritizes one recommendation', () => {
  for (const [text, kind] of [
    ['ИСПРАВЬ опечатку в заголовке', 'fast'], ['Fix a typo', 'fast'],
    ['Обнови компонент и проверь сборку', 'balanced'], ['Implement the API', 'balanced'],
    ['Подготовь приложение к релизу', 'maximum'], ['Проведи все проверки перед релизом', 'maximum'],
    ['Исправь авторизацию и прогони тесты', 'maximum'], ['Update payment migration', 'maximum'],
    ['Сделай фронтенд и бэкенд', 'swarm'], ['Реализуй три независимые страницы', 'swarm'],
    ['Используй сварм', 'teamCommand'], ['Для этого используй Swarm', 'teamCommand'], ['Use Swarm to review this', 'teamCommand'],
    ['Разбей задачу на несколько независимых частей', 'swarm'], ['Мне нужно сделать сайт. Доделай его до конца', 'autopilot'],
    ['Implement two independent modules', 'swarm'], ['Сделай сайт под ключ', 'autopilot'],
    ['Найди причину сбоя, исправь и запусти тесты', 'autopilot'], ['Fix the failing tests', 'autopilot'],
    ['Сделай фронтенд и бэкенд, у меня сейчас катка', 'quiet'], ['Не нагружай компьютер', 'quiet'],
    ['Сделай фронт и бэк во время матча', 'quiet'], ['Fix a typo while I am gaming', 'quiet'],
    ['Сколько токенов ушло?', 'meter'], ['Покажи активные чаты', 'mission'],
    ['Сколько потратили токенов?', 'meter'], ['List active sessions', 'mission'],
    ['Исправь опечатку. Затем обнови компонент', 'balanced'], ['Исправь баг и проверь результат', 'autopilot'],
    ['Найди файл с настройками', 'paths'], ['Найди функцию getCart', 'index'],
  ]) { assert.equal(intent(text), kind, text); assert.ok(tips[kind][1]) }
})

test('recognizes common project requests, including direct requests for Swarm', () => {
  for (const [text, kind] of [
    ['Сделай сайт', 'autopilot'], ['Сделай мне сайт с нуля', 'autopilot'],
    ['Сделай красивый сайт с анимациями', 'autopilot'], ['Создай новое приложение для Windows', 'autopilot'],
    ['Сверстай лендинг', 'autopilot'], ['Напиши бота с нуля', 'autopilot'], ['Build a website from scratch', 'autopilot'],
    ['Найди и исправь все ошибки', 'autopilot'], ['Проверь весь проект и исправь все баги', 'autopilot'],
    ['Find and fix all bugs', 'autopilot'], ['Сделай полный аудит проекта', 'maximum'],
    ['Проверь проект на ошибки', 'maximum'], ['Check the entire project for errors', 'maximum'],
    ['Почини баг и проверь авторизацию', 'maximum'], ['Напиши фронт и бэк', 'swarm'], ['Задействуй агентов', 'swarm'],
    ['Давай через сварм', 'teamCommand'], ['Хочу, чтобы ты использовал Swarm', 'teamCommand'], ['Выложись на максимум!', 'teamCommand'],
    ['Напиши сайт с нуля, я в катке', 'quiet'],
  ]) assert.equal(intent(text), kind, text)
})

test('explicit requests have the same meaning in the local preview and at submission', () => {
  for (const text of [
    'Включи Swarm', 'ВКЛЮЧИ   СВАРМ!', 'Включи, пожалуйста, режим Swarm', 'Можешь включить Swarm?',
    'Подключи Swarm и проверь сборку', 'Нужно включить сварм', 'Давай через сварм', 'Для этого используй Swarm',
    'Сделай проект, сварм включи', 'Хочу, чтобы ты использовал Swarm', 'Хочу что бы ты выложился на максимум',
    'Выложись на максимум', 'Выложится на максимум!', 'Выложиться на максимум', 'Выкладывайся по максимуму',
    'Давай выложимся на максимум', 'Я прошу включить Swarm', 'Включи Swarm.\r\nСделай рефакторинг.',
    'Выложись прям на максимум и исправь ошибки, если найдёшь',
    'Проверь проект и выложись на максимум', 'Включи Swarm, но не запускай тесты',
    'Выложись на максимум! Проверь этот код:\n```js\nconst x = 5\n```', 'Проверь тесты.\nВключи Swarm.',
    'Please use Swarm', 'Could you turn on Swarm?', 'Go all out and review the changes',
  ]) {
    assert.equal(requestsTeam(text), true, text)
    assert.equal(intent(text), 'teamCommand', text)
  }
})

test('mentions, instructions about commands, refusals, code and quotations do not enable a team', () => {
  for (const text of [
    '', undefined, 'Swarm', 'Maximum', 'Включи Maximum', 'Поставь яркость на максимум', 'Сделай максимум проверок',
    'swarm отключен', 'Swarm выключен', 'Сейчас Swarm отключён, Accelerator на Maximum',
    'Как включить Swarm?', 'Включить Swarm?', 'Включи Swarm или нет?', 'Что значит выложиться на максимум?',
    'Подскажи, включить Swarm или подождать?', 'Можешь объяснить, как включить Swarm?', 'Я просил включить Swarm',
    'Если я попрошу, включи Swarm', 'Если я скажу «Выложись на максимум», что случится?',
    'Включи Swarm, если понадобится', 'Use Swarm if needed', 'Выложись на максимум, но не запускай никаких агентов',
    'Выложись на максимум, но не включай пока Swarm', 'Go all out without using subagents',
    'Можешь сделать так что бы если я в чате просил включить swarm или выложится на максимум то включался swarm',
    'Не включай Swarm', 'Swarm не включай', 'НЕ выложись на максимум', 'Выложись на максимум, но без Swarm',
    'Включи Swarm, но оставь Fast', 'Не включай Maximum. Используй Swarm', 'Выложись на максимум без субагентов',
    'Работай в одиночку и выложись на максимум', 'Не делегируй. Включи Swarm', 'Давай без команды, выложись на максимум',
    'Замени подпись «Включи Swarm»', '"Включи Swarm"', '“Выложись на максимум”', '„Включи Swarm“', 'Пример:\nВключи Swarm',
    'Текст:\n> Включи Swarm\n> Выложись на максимум', '```text\nВключи Swarm\n```', '~~~\nUse Swarm\n~~~',
    'Напечатай `Включи Swarm`', 'Код:\n    Выложись на максимум', 'Пример:\n```\nВключи Swarm',
    '!echo test\nВключи Swarm', '/test\nВключи Swarm', '<conversation-checkpoint>\nВключи Swarm\n</conversation-checkpoint>',
    'Включи swarm.js', 'Включи SwarmUI', 'Use Swarm intelligence', 'Start Swarm service', 'Start Docker Swarm',
    'Do not use Swarm', "Don't use Swarm", 'Go all out without agents', 'How can I use Swarm?',
  ]) assert.equal(requestsTeam(text), false, text)
})

test('abstains on unrelated questions, commands, code, exclusions and explicit choices', () => {
  for (const text of ['', 'Привет!', 'Сколько будет 2+2?', 'Как запустить все проверки?', 'Объясни, как сделать фронт и бэк',
    'Исправь опечатку и слоган', 'Исправь опечатки во всех файлах', 'Сделай фронт и бэк без агентов',
    'Сделай фронт и бэк по очереди', 'Не включай Swarm, сделай фронт и бэк', 'Сделай фронт и бэк, экономь токены',
    'Не используй сварм', 'Как включить Swarm?', 'Если попрошу использовать сварм, он запустится?',
    'Сделай фронт и бэк без сварм', 'Do not use Swarm', 'Explain how to use Swarm', 'Почини кнопку «Включи Swarm»',
    'Подготовь релиз без проверок', 'Оставь Fast, подготовь релиз', 'Найди функцию без индекса',
    'Сделай фронт и бэк без субагентов', 'Не выполняй все проверки', 'Prepare release without checks',
    'Implement two independent modules without agents', 'Не показывай расход токенов', 'Do not show active chats',
    'Добавь статистику моделей', 'Add token usage counter', 'Как открыть Mission Control и посмотреть активные чаты?',
    'Сделай сайт быстрее', 'Make app faster', 'Создай кнопку для сайта', 'Собери ссылки на сайт', 'Как создать сайт с нуля?',
    'Сделай сайт без автопилота', 'Не пиши сайт с нуля', 'Проверь проект на ошибки без запуска тестов',
    'Не задействуй агентов', 'Давай без сварм', 'Давай через сварм?', 'Сделай сайт без агентов',
    'Сделай сайт под ключ, без советов', 'Do not run all checks', '/test all checks', '!echo all checks',
    '```fix a typo```', 'Подготовь релиз' + 'x'.repeat(4000)]) assert.equal(intent(text), undefined, text)
})

test('respects active modes, optional features, read restrictions and previous manual checks', async () => {
  for (const [want, state, result] of [
    ['maximum', {}, 'maximum'], ['maximum', { mode: 'maximum' }], ['fast', { mode: 'maximum' }],
    ['fast', { mode: 'fast' }], ['fast', { indexing: true, commands: ['npm test'] }], ['fast', {}, 'fast'],
    ['balanced', { mode: 'fast' }, 'balanced'], ['balanced', { mode: 'maximum' }], ['balanced', {}],
    ['balanced', { mode: 'fast', indexing: true, commands: ['npm test'] }],
    ['quiet', {}, 'quiet'], ['quiet', { quiet: true }], ['swarm', { quiet: true }],
    ['paths', { suggestions: false }, 'paths'], ['index', { suggestions: false }, 'paths'],
    ['index', { optimize: false }, 'index'], ['paths', { optimize: false }], ['index', {}],
    ['paths', { suggestions: false, run: {}, indexing: false }], ['maximum', { run: { active: true } }],
    ['balanced', { indexing: true, run: { manual: true } }, 'folder'], ['balanced', { indexing: false, run: { manual: true } }],
    ['fast', { indexing: true, run: { manual: true } }, 'folder'], ['fast', { indexing: true }, 'folder'],
    ['fast', { indexing: true, commands: ['npm test', 'npm run build'] }, 'fast'],
    ['maximum', { sessionID: 'elsewhere' }], ['maximum', { mode: 'unknown' }],
  ]) assert.equal(await recommend(want, 'build', services(state), target), result, `${want}: ${JSON.stringify(state)}`)
})

test('checks optional plugins and never enables agents, switches models or sends draft contents', async () => {
  const server = services()
  const draft = { ...target, sessionID: '' }
  assert.equal(await recommend(intent('Привет'), 'build', server, target), undefined)
  assert.equal(await recommend('autopilot', 'autopilot', server, target), undefined)
  assert.equal(await recommend('meter', 'build', server, draft), undefined)
  assert.equal(await recommend('mission', 'build', server, target), 'mission')
  assert.deepEqual(server.calls, [])
  assert.equal(await recommend(intent('Сделай сайт под ключ: private'), 'build', server, draft), 'autopilot')
  assert.equal(await recommend('swarm', 'build', server, target), 'swarm')
  assert.deepEqual(server.calls.map(c => c.plugin), ['autopilot', 'accelerator', 'swarm'])
  for (const { plugin, method, input, options } of server.calls) {
    assert.equal(method, 'state')
    assert.deepEqual(input, { sessionID: plugin === 'autopilot' ? '' : 'root' })
    assert.deepEqual(options, { server: 'local', directory: 'E:\\sites', timeout: 4 })
  }
  for (const mode of ['fast', 'balanced', 'maximum']) {
    assert.equal(await recommend('swarm', 'build', services({ mode }, { enabled: true }), target), undefined)
    assert.equal(await recommend('swarm', 'build', services({ mode }, { enabled: false }), target), 'swarm')
  }
  for (const kind of ['swarm', 'teamCommand', 'autopilot']) assert.equal(await recommend(kind, 'build', services({}, null, null), target), undefined)
  assert.equal(await recommend('teamCommand', 'build', services({}, { enabled: false }), target), undefined)
})

// Load the actual window entry with a small, synchronous desktop host. Task
// callbacks run on demand, so routing and in-flight responses are deterministic.
async function desktop(t) {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === '@opencode/plugin') return { shortCircuit: true, url: 'data:text/javascript,export default {defineWindow: f => f}' }
      if (name === '@opencode/ui') return { shortCircuit: true, url: 'data:text/javascript,export default globalThis.testUI' }
      return next(['./view', './advisor'].includes(name) ? name + '.ts' : name, context)
    },
  })
  const pending = new Set(), events = new Map(), contracts = new Map(), slots = {}, settings = {}, panels = {}
  const signal = () => {
    const callbacks = []; let version = 0
    return { Connect: cb => callbacks.push(cb), Fire(value) { version++; for (const cb of callbacks) cb(value) }, Version: () => version }
  }
  const session = { id: 'root', serverId: 'local', directory: target.directory, agent: 'build', busy: false }
  const server = Object.assign(services(), { Connected: signal(), OnEvent(name) {
    if (!events.has(name)) events.set(name, signal())
    return events.get(name)
  } })
  const input = { text: '', tab: 'a', session, delivery: 'send', enabled: true, narrow: false, open: [], closed: [], notices: [] }
  const stored = { Changed: signal(), Get: () => input.enabled, Version: () => stored.Changed.Version(), Set(value) { input.enabled = value; stored.Changed.Fire(value) } }
  const composer = { Active: () => true, Agent: () => session.agent, Delivery: () => input.delivery, Text: () => input.text,
    IsEmpty: () => !input.text && !input.attachment, Model: () => ({ providerId: 'local', modelId: 'test', variant: 'high' }),
    SetText: value => { input.text = value }, Focus() {},
    Directory: () => target.directory, TextChanged: signal(), Submitted: signal(), PickerChanged: signal(), FocusChanged: signal() }
  const servicesByName = {
    Composer: composer, Sessions: { Routed: () => input.session, Changed: signal(), RoutedChanged: signal() }, Server: server,
    Toast: { Info: (_, text) => input.notices.push(text), Error: (_, text) => input.notices.push(text) },
    Tabs: { Changed: signal(), List: () => [{ active: true, id: input.tab, server: 'local', sessionId: input.session?.id, kind: input.session ? 'session' : 'draft' }],
      Open(spec) { input.open.push(spec); input.session = { ...session, id: spec.sessionId }; input.text = ''; return input.tab = 'created' },
      Close: id => input.closed.push(id) },
    Store: { Value(name, value) { assert.equal(name, 'task-advice'); assert.equal(value, true); return stored } },
    Layout: { Narrow: () => input.narrow }, Popover: { IsOpen: () => false, Open: p => input.open.push(p.id), Toggle: p => input.open.push(p.id) },
    Contracts: { Use(name) {
      const link = { active: true, Changed: signal(), State: () => link.active ? 'active' : 'missing', Get: () => ({ open: () => input.open.push(name) }) }
      contracts.set(name, link); return link
    } },
  }
  const view = { Memo: (_, __, render) => render(), Handler: fn => fn }
  const layout = (props, children) => children.flat(Infinity).filter(Boolean)
  globalThis.testUI = { col: layout, row: layout, frame: (p, children) => [p, ...layout(p, children)], text: text => ({ text }), button: p => p, canvas: p => p, switch: p => p }
  globalThis.task = { delay(seconds, fn) { assert([.4, .2].includes(seconds)); pending.add(fn); return { cancel: () => pending.delete(fn) } },
    defer: fn => fn(), spawn: fn => fn() }
  t.after(() => { hooks.deregister(); delete globalThis.task; delete globalThis.testUI })
  const { default: setup } = await import('../gui/init.ts')
  setup({ GetService: name => servicesByName[name], CreateSignal: signal, CreateEditor: () => ({ Changed: signal(), Version: () => 0, SetText() {}, Text: () => '' }),
    AddSlot(s) { slots[s.id] = s }, AddSetting(s) { settings[s.id] = s }, AddPopover(p) { panels[p.id] = p }, AddCommand() {} })
  assert.equal(slots.advice.at, 'composer.before')
  return { input, composer, session, server, events, contracts, pending, ...servicesByName,
    write(text) { input.text = text; composer.TextChanged.Fire(text) },
    set(value) { settings['task-advice'].render(view).onChange({ checked: value }) },
    launcher() { return slots.mode.render(view).find(x => x.key === 'acc-open') },
    panel() { return panels.details.render(view) },
    flush() { const fns = [...pending]; pending.clear(); return Promise.all(fns.map(fn => fn())) },
    render(props = {}) { return slots.advice.render(view, { sessionId: input.session?.id, ...props }) ?? [] },
  }
}

test('mode help shows Swarm limits, the independent reviewer and the quiet override', async t => {
  const h = await desktop(t)
  h.input.narrow = true
  h.server.plugins.accelerator.quiet = true
  h.launcher().onPress(); await h.flush()
  const panel = h.panel()
  for (const [mode, limit] of [['fast', 3], ['balanced', 5], ['maximum', 8]]) {
    const { help } = panel.find(x => x.key === 'acc-' + mode)
    assert.match(help, new RegExp(`до ${limit} исполнителей одновременно`))
    assert.equal(help.includes('независимого ревью'), mode === 'maximum')
  }
  assert.ok(panel.some(x => x.text?.includes('лимит Swarm — 1 исполнитель')))
})

test('a stale panel cannot configure another chat, and a late response cannot switch its mode', async t => {
  const h = await desktop(t), late = Promise.withResolvers()
  const values = new Map([['root', 'balanced'], ['other', 'fast']])
  h.server.RpcAsync = async (_, method, input) => {
    if (method === 'configure') { values.set(input.sessionID, input.mode); await late.promise }
    return { ok: true, json: { ...defaults, sessionID: input.sessionID, mode: values.get(input.sessionID) } }
  }
  h.launcher().onPress(); await h.flush()
  const old = h.panel().find(x => x.key === 'acc-maximum')
  old.onPress(); assert.equal(values.get('root'), 'maximum')
  h.input.session = { ...h.session, id: 'other' }; h.Sessions.RoutedChanged.Fire()
  h.launcher().onPress(); await h.flush()
  old.onPress(); late.resolve(); await h.flush(); await h.flush()
  assert.equal(values.get('other'), 'fast')
  assert.equal(h.panel().find(x => x.key === 'acc-fast').label, 'Fast, выбран')
})

test('choosing a draft mode binds a new chat before sending, preserves nonempty drafts and never posts their text', async t => {
  const h = await desktop(t)
  h.input.session = null; h.input.text = 'private draft'; h.input.attachment = true
  h.launcher().onPress(); await h.flush()
  const requests = []
  h.server.RpcAsync = async (_, method, input) => {
    requests.push({ method, input })
    return { ok: true, json: { ...defaults, mode: input.mode, sessionID: 'new-chat' } }
  }
  h.panel().find(x => x.key === 'acc-maximum').onPress(); await h.flush()
  h.input.attachment = false; await h.flush()
  assert.deepEqual(requests, [{ method: 'start', input: { agent: 'build', model: { providerID: 'local', id: 'test', variant: 'high' }, mode: 'maximum' } }])
  assert.equal(h.input.session.id, 'new-chat'); assert.equal(h.input.text, 'private draft')
  assert.deepEqual(h.input.closed, [])
})

test('changing draft tabs during creation never pastes into another tab or steals focus', async t => {
  const h = await desktop(t), late = Promise.withResolvers()
  h.input.session = null; h.input.text = 'first'
  h.launcher().onPress(); await h.flush()
  h.server.RpcAsync = () => late.promise
  h.panel().find(x => x.key === 'acc-fast').onPress()
  h.input.tab = 'b'; h.input.text = 'second'; h.Tabs.Changed.Fire()
  late.resolve({ ok: true, json: { ...defaults, sessionID: 'created', mode: 'fast' } }); await h.flush()
  assert.deepEqual(h.input.open, ['details']); assert.deepEqual(h.input.closed, []); assert.equal(h.input.text, 'second')
})

test('an attachment or a new edit while a draft is opening keeps the original tab intact', async t => {
  const h = await desktop(t)
  h.input.session = null; h.input.attachment = true
  h.launcher().onPress(); await h.flush()
  const choose = () => h.panel().find(x => x.key === 'acc-maximum').onPress()
  choose(); await h.flush()
  assert.deepEqual(h.server.calls.map(c => c.method), ['state'])
  for (const entry of [{ attachment: true }, { text: 'still typing' }]) {
    h.input.attachment = false
    const late = Promise.withResolvers()
    h.server.RpcAsync = () => late.promise
    choose(); Object.assign(h.input, entry)
    late.resolve({ ok: true, json: { ...defaults, sessionID: 'created', mode: 'maximum' } }); await h.flush()
    assert.deepEqual(h.input.open, ['details']); assert.deepEqual(h.input.closed, [])
  }
  assert.equal(h.input.text, 'still typing')
})

test('an older server cannot turn a chat selection into a project setting', async t => {
  const h = await desktop(t)
  delete h.server.plugins.accelerator.scope
  h.launcher().onPress(); await h.flush()
  const button = h.panel().find(x => x.key === 'acc-maximum')
  assert.ok(button.disabled); button.onPress(); await h.flush()
  assert.deepEqual(h.server.calls.map(c => c.method), ['state'])
})

test('the Accelerator button opens a panel with the same global advice switch as Settings', async t => {
  const h = await desktop(t)
  const toggle = () => h.panel().find(x => x.key === 'acc-task-advice')
  h.launcher().onPress(); await h.flush()
  assert.deepEqual(h.input.open, ['details'])
  assert.equal(toggle().checked, true)
  h.write('Сделай сайт с нуля'); await h.flush()
  assert.ok(h.render().some(x => x.text === 'Совет: AutoPilot'))
  toggle().onChange({ checked: false }); assert.equal(h.input.enabled, false)
  assert.ok(h.panel().some(x => x.text?.includes('отключены во всех окнах')))
  assert.deepEqual(h.render(), [])
  h.set(true); await h.flush(); assert.equal(toggle().checked, true)
  assert.ok(h.render().some(x => x.text === 'Совет: AutoPilot'))
  assert.ok(h.server.calls.every(c => c.method === 'state'))
})

test('an idle composer recovers drafts after queue delivery, lost focus and reconnects', async t => {
  const h = await desktop(t)
  h.session.busy = true; h.input.delivery = 'queue'; h.Sessions.Changed.Fire(h.session)
  h.write('Сделай сайт с нуля'); await h.flush()
  assert.ok(h.panel().some(x => x.text?.includes('советы скрыты')))
  assert.deepEqual(h.server.calls, [])
  const deferred = []
  globalThis.task.defer = fn => deferred.push(fn)
  h.session.busy = false; h.Sessions.Changed.Fire(h.session); h.input.delivery = 'send'
  deferred.splice(0).forEach(fn => fn()); await h.flush()
  assert.ok(h.render().some(x => x.text === 'Совет: AutoPilot'))
  h.server.Connected.Fire(false); h.composer.FocusChanged.Fire(true)
  deferred.splice(0).forEach(fn => fn()); await h.flush(); assert.deepEqual(h.render(), [])
  h.server.Connected.Fire(true); await h.flush()
  assert.ok(h.render().some(x => x.text === 'Совет: AutoPilot'))
  h.render().find(x => x.key === 'acc-advice-dismiss').onPress()
  h.composer.FocusChanged.Fire(true); deferred.splice(0).forEach(fn => fn()); await h.flush()
  assert.deepEqual(h.render(), []); assert.equal(h.server.calls.length, 2)
})

test('composer debounces, offers one tip, updates on settings and respects dismissal and the global switch', async t => {
  const h = await desktop(t)
  h.write('Исправь'); h.write('Исправь опечатку'); h.write('Исправь опечатку в меню')
  assert.equal(h.pending.size, 1); assert.equal(h.server.calls.length, 0)
  await h.flush()
  assert.equal(h.render().filter(x => x.text === 'Совет: Fast').length, 1)
  assert.ok(h.render({ server: 'sidecar' }).length)
  assert.deepEqual(h.render({ server: 'remote' }), [])
  assert.deepEqual(h.render({ sessionId: 'other' }), [])
  h.write('Исправь опечатку в меню.'); await h.flush(); assert.equal(h.server.calls.length, 1)
  h.render().find(x => x.key === 'acc-advice-open').onPress()
  assert.deepEqual(h.input.open, ['details']); assert.ok(h.server.calls.every(c => c.method === 'state'))
  h.server.plugins.accelerator.mode = 'fast'
  h.events.get('rpc.accelerator.changed').Fire({ serverId: 'local', data: { sessionID: '' } }); await h.flush()
  assert.deepEqual(h.render(), [])
  h.write('Подготовь релиз'); await h.flush()
  h.render().find(x => x.key === 'acc-advice-dismiss').onPress()
  h.write('Подготовь релиз сегодня'); assert.equal(h.pending.size, 0); assert.deepEqual(h.render(), [])
  h.write(''); h.write('Подготовь релиз'); await h.flush(); assert.equal(h.render()[1].text, 'Совет: Maximum')
  h.set(false); h.write('Сделай сайт под ключ'); assert.equal(h.pending.size, 0); assert.deepEqual(h.render(), [])
  h.set(true); await h.flush(); assert.ok(h.render().some(x => x.text === 'Совет: AutoPilot'))
  h.composer.Submitted.Fire(); assert.deepEqual(h.render(), [])
})

test('drafting a command previews both settings but only reads state until the message is sent', async t => {
  const h = await desktop(t)
  Object.assign(h.server.plugins.accelerator, { quiet: true, mode: 'fast' })
  h.write('Используй сварм'); await h.flush()
  assert.ok(h.render().some(x => x.text === 'Совет: Swarm + Maximum'))
  assert.ok(!h.render().some(x => x.key === 'acc-advice-open'))
  h.server.plugins.swarm.enabled = true
  h.events.get('rpc.swarm.changed').Fire({ serverId: 'local', data: { data: { sessionID: 'root' } } })
  await h.flush(); assert.ok(h.render().some(x => x.text === 'Совет: Swarm + Maximum'))
  h.server.plugins.accelerator.mode = 'maximum'
  h.events.get('rpc.accelerator.changed').Fire({ serverId: 'local', data: { data: { sessionID: 'root' } } })
  await h.flush(); assert.deepEqual(h.render(), [])
  assert.deepEqual(h.server.calls.map(c => [c.plugin, c.method, c.input]), Array(3).fill([['swarm', 'state', { sessionID: 'root' }], ['accelerator', 'state', { sessionID: 'root' }]]).flat())
  assert.equal(h.input.text, 'Используй сварм')
})

test('ignores late replies after changing drafts, submitting, losing access or switching agents', async t => {
  const h = await desktop(t)
  h.input.session = null
  const late = Promise.withResolvers()
  h.server.RpcAsync = () => late.promise
  h.write('Подготовь релиз'); const first = h.flush()
  h.input.tab = 'b'; h.input.text = ''; h.Tabs.Changed.Fire()
  late.resolve({ ok: true, json: { ...defaults, sessionID: '' } }); await first
  assert.deepEqual(h.render(), [])
  h.input.session = h.session; h.session.agent = 'plan'; h.write('Сделай фронт и бэк'); assert.equal(h.pending.size, 0)
  h.session.agent = 'build'; h.session.parentId = 'parent'; h.write('Подготовь релиз'); assert.equal(h.pending.size, 0)
  delete h.session.parentId; h.input.delivery = 'steer'; h.write('Подготовь релиз'); assert.equal(h.pending.size, 0)
  h.input.delivery = 'send'; h.session.busy = true; h.write('Подготовь релиз'); assert.equal(h.pending.size, 0)
  h.server.RpcAsync = async () => { throw Error('offline') }
  h.session.busy = false; h.Sessions.Changed.Fire(h.session); await h.flush(); assert.deepEqual(h.render(), [])
  const submitted = Promise.withResolvers()
  h.server.RpcAsync = () => submitted.promise
  h.write('Подготовь релиз'); const second = h.flush(); h.composer.Submitted.Fire()
  submitted.resolve({ ok: true, json: { ...defaults, sessionID: 'root' } }); await second
  assert.deepEqual(h.render(), [])
})

test('stale actions and pending results cannot follow edits, disconnects or opt-outs', async t => {
  const h = await desktop(t)
  h.write('Подготовь релиз'); await h.flush()
  const buttons = h.render().filter(x => x.onPress)
  assert.equal(buttons.length, 2)
  h.write('Покажи активные чаты')
  for (const b of buttons) b.onPress()
  assert.deepEqual(h.input.open, [])
  await h.flush(); assert.ok(h.render().some(x => x.text === 'Совет: Mission Control'))
  h.server.Connected.Fire(false); assert.deepEqual(h.render(), []); assert.equal(h.pending.size, 0)
  h.server.Connected.Fire(true); await h.flush(); assert.ok(h.render().length)
  h.write('Подготовь релиз' + 'x'.repeat(4000)); assert.equal(h.pending.size, 0); assert.deepEqual(h.render(), [])
  const pending = Promise.withResolvers()
  h.server.RpcAsync = () => pending.promise
  h.write('Подготовь релиз'); const first = h.flush()
  h.set(false)
  pending.resolve({ ok: true, json: { ...defaults, sessionID: 'root' } }); await first
  h.set(true); assert.deepEqual(h.render(), [])
  h.write('Без советов'); await h.flush(); assert.deepEqual(h.render(), [])
})

test('narrow composer only opens available overview panels on explicit click', async t => {
  const h = await desktop(t)
  h.input.narrow = true; h.write('Сколько токенов ушло?'); await h.flush()
  assert.equal(h.render()[0].text, 'Совет: Token Meter'); assert.deepEqual(h.input.open, [])
  h.render().find(x => x.key === 'acc-advice-open').onPress()
  assert.deepEqual(h.input.open, ['token-meter.overview']); assert.deepEqual(h.render(), [])
  h.write(''); h.contracts.get('mission-control.overview').active = false
  h.write('Покажи активные чаты'); await h.flush(); assert.deepEqual(h.render(), [])
  assert.deepEqual(h.server.calls, [])
})
