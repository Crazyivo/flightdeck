import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'

// Exercise the window entry and real panel callbacks with controllable RPC replies.
const rows = (_, children) => children.flat(Infinity).filter(Boolean)
const ui = { row: rows, col: rows, frame: (p, children) => [p, ...rows(p, children)],
  text: text => ({ text }), button: p => p, field: p => p, switch: p => p, box: p => p, canvas: p => p }
const view = { Memo: (_, __, render) => render(), Handler: fn => fn }
const hooks = registerHooks({ resolve(name, context, next) {
  if (name === '@opencode/plugin') return { shortCircuit: true, url: 'data:text/javascript,export default {defineWindow: f => f}' }
  if (name === '@opencode/ui') return { shortCircuit: true, url: 'data:text/javascript,export default globalThis.cortexUI' }
  return next(name === './view' ? './view.ts' : name, context)
} })
globalThis.cortexUI = ui
const { default: setup } = await import('../gui/init.ts')
delete globalThis.cortexUI
hooks.deregister()

const signal = () => {
  let version = 0
  const handlers = []
  return { Connect: fn => handlers.push(fn), Fire(value) { version++; handlers.forEach(fn => fn(value)) }, Version: () => version }
}
const directory = 'D:\\Project'
const space = { id: 'site', name: 'Сайт', count: 1 }
const folder = { id: 'folder', name: 'Память папки', count: 0 }
const state = { sessionID: 'first', folder, spaces: [space], notes: [{ id: 'price', text: 'Цены в копейках.', by: 'agent' }], space: space.id, auto: true, revision: 1 }
async function desktop(t, draft = false) {
  const chat = draft ? undefined : { id: 'first', directory, serverId: 'local' }
  const h = { chat, tab: 'a', opened: [], closed: [], notices: [], calls: [], reads: [], changed: signal(),
    data: draft ? { ...state, sessionID: '', space: folder.id, notes: [] } : state }
  const editor = { Changed: signal(), Version: () => editor.Changed.Version(), Text: () => h.edit,
    SetText(text) { h.edit = text; editor.Changed.Fire() }, Focus() {} }
  const services = {
    Server: { OnEvent: () => h.changed, IsLive: () => true, EncodeUri: encodeURIComponent,
      async RequestAsync(method, path, body, options) {
        h.reads.push({ method, path, body, options })
        const kind = new URL(path, 'http://localhost').searchParams.get('type')
        const data = kind === 'user' ? [{ type: 'user', time: { created: 1 }, text: 'Текст сообщения', files: ['private'], metadata: { other: 'hidden' } }]
          : kind === 'idle' ? [{ type: 'idle', time: { created: 2 }, outcome: 'succeeded' }] : []
        return h.hold ?? { ok: true, json: { data } }
      }, async RpcAsync(plugin, method, input, options) {
      h.calls.push({ plugin, method, input, options })
      return { ok: true, json: { output: await (h.reply ?? h.data) } }
    } },
    Tabs: { Changed: signal(), List: () => [{ active: true, id: h.tab, server: 'local', sessionId: h.chat?.id, directory }],
      Open(spec) { h.opened.push(spec); return 'new' }, Close: id => h.closed.push(id) },
    Sessions: { Routed: () => h.chat, RoutedChanged: signal() },
    Dialog: { IsOpen: () => h.visible, Open() { h.visible = true }, Close() { h.visible = false } },
    Composer: { Active: () => true, Agent: () => 'Build', IsEmpty: () => !h.text && !h.attachment,
      Model: () => ({ providerId: 'local', modelId: 'fixture', variant: 'high' }) },
    Toast: { Info: (_, text) => h.notices.push(text) },
  }
  globalThis.task = { defer: fn => fn(), spawn: fn => fn() }
  t.after(() => { delete globalThis.task })
  setup({ GetService: key => services[key], CreateSignal: signal, CreateEditor: () => editor,
    AddCommand(cmd) { h.open = cmd.run }, AddDialog(def) { h.panel = () => def.render(view) },
    AddSlot(slot) { h.launch = () => slot.render(view).find(p => p.key === 'cx-open').onPress() } })
  h.control = name => h.panel().find(p => p.key === `cx-${name}`)
  h.route = () => services.Tabs.Changed.Fire()
  h.launch(); await tick()
  return h
}

test('the default folder opens directly, without creating a chat or subproject; disabled chats can rejoin', async t => {
  const h = await desktop(t)
  h.data = { ...state, space: folder.id, spaces: [], notes: [] }
  h.control('refresh').onPress(); await tick()
  assert.ok(h.panel().some(p => p.text === folder.name)); assert.ok(h.control('auto').checked)
  assert.ok(h.control('add')); assert.equal(h.control('remove'), undefined)
  h.control('spaces').onPress(); assert.ok(h.control('create')); h.control('back').onPress()
  assert.ok(h.calls.every(c => c.method === 'state')); assert.deepEqual(h.opened, [])
  h.data = { ...h.data, space: '', auto: false, revision: 2 }
  h.control('detach').onPress(); await tick(); assert.equal(h.calls.at(-1).input.op, 'detach')
  h.control('pick-folder').onPress(); await tick()
  assert.deepEqual(h.calls.at(-1).input, { op: 'select', space: folder.id, revision: 2, sessionID: 'first' })
})

test('viewing a draft previews shared memory; only explicit opt-out starts a private chat', async t => {
  const h = await desktop(t, true)
  assert.equal(h.control('auto'), undefined); assert.equal(h.control('add'), undefined)
  assert.equal(h.control('edit-0'), undefined); assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].method, 'state'); assert.deepEqual(h.opened, [])
  h.text = 'Draft stays here'
  h.reply = { ...state, sessionID: 'private', space: '', auto: false, notes: [] }
  h.control('detach').onPress(); await tick()
  assert.equal(h.calls[1].method, 'start'); assert.equal(h.calls[1].input.op, 'detach')
  assert.equal(h.calls[1].input.text, undefined); assert.equal(h.opened[0].sessionId, 'private'); assert.deepEqual(h.closed, [])
})

test('selecting a subproject from a draft only sends the selection and model; pending attachments and edits keep the draft', async t => {
  for (const content of [{ text: 'private draft' }, { attachment: true }, {}]) {
    const h = await desktop(t, true), gate = Promise.withResolvers()
    h.reply = gate.promise
    h.control('spaces').onPress()
    h.control('pick-site').onPress()
    Object.assign(h, content)
    gate.resolve({ ...state, sessionID: 'created' }); await tick()
    assert.deepEqual(h.calls[1], { plugin: 'cortex', method: 'start', options: { directory, server: 'local', timeout: 8 },
      input: { revision: 1, op: 'select', space: 'site', agent: 'build', model: { providerID: 'local', id: 'fixture', variant: 'high' } } })
    assert.deepEqual(h.opened, [{ server: 'local', sessionId: 'created', focus: true }])
    assert.deepEqual(h.closed, content.text || content.attachment ? [] : ['a'])
  }
})

test('delayed draft responses cannot steal focus or close another tab', async t => {
  const h = await desktop(t, true), gate = Promise.withResolvers()
  h.reply = gate.promise; h.control('spaces').onPress(); h.control('pick-site').onPress()
  h.tab = 'b'; h.route()
  gate.resolve({ ...state, sessionID: 'created' }); await tick()
  assert.deepEqual(h.opened, []); assert.deepEqual(h.closed, []); assert.equal(h.visible, false)
})

test('a chat switch invalidates captured callbacks, and child sessions cannot open the panel', async t => {
  const h = await desktop(t), old = h.control('detach')
  h.chat = { ...h.chat, id: 'child', parentId: 'first' }; h.route()
  old.onPress(); h.open(); await tick()
  assert.equal(h.calls.length, 1); assert.equal(h.visible, false); assert.equal(h.notices.length, 1)
})

test('a concurrent change keeps an unsaved edit visible and prevents stale writes', async t => {
  const h = await desktop(t)
  h.control('edit-0').onPress()
  h.control('input').editor.SetText('Правка')
  for (const event of [{ serverId: 'remote', directory }, { serverId: 'local', directory: 'other' }]) {
    h.changed.Fire({ ...event, data: { revision: 2 } })
    assert.equal(h.control('save').disabled, false)
  }
  h.changed.Fire({ serverId: 'local', directory, data: { data: { revision: 2 } } })
  assert.equal(h.control('save').disabled, true); assert.equal(h.edit, 'Правка')
  h.control('save').onPress(); assert.equal(h.calls.length, 1)
  h.data = { ...state, revision: 2, notes: [] }; h.control('refresh').onPress(); await tick()
  assert.equal(h.control('edit-0'), undefined); assert.equal(h.calls[1].method, 'state')
})

test('history is on demand and scoped; only selected, edited decisions are submitted together', async t => {
  const h = await desktop(t)
  assert.equal(h.reads.length, 0)
  h.reply = { sessionID: 'first', revision: 1, space: 'site', suggested: ['Первый вариант.', 'Второй вариант.'], other: ['Остальной текст.'] }
  h.control('history').onPress(); await tick()
  assert.equal(h.reads.length, 4)
  for (const r of h.reads) {
    assert.equal(r.method, 'GET'); assert.equal(r.options.directory, directory); assert.equal(r.options.server, 'local')
    assert.match(r.path, /^\/api\/session\/first\/message\?type=(user|idle|agent-switched|location-switched)&/)
  }
  const call = h.calls.at(-1)
  assert.equal(call.method, 'preview'); assert.equal(call.input.sessionID, 'first'); assert.equal(call.input.space, 'site')
  assert.deepEqual(call.input.rows, [{ type: 'idle', created: 2, outcome: 'succeeded' }, { type: 'user', created: 1, text: 'Текст сообщения' }])
  assert.equal(h.control('import').disabled, true); assert.equal(h.control('check-2'), undefined)
  h.control('more').onPress(); assert.ok(h.control('check-2'))
  h.control('check-1').onChange({ checked: true }); h.control('amend-0').onPress()
  assert.equal(h.edit, 'Первый вариант.')
  h.control('input').editor.SetText('Уточнённое решение.'); h.control('save').onPress()
  assert.equal(h.calls.length, 2); assert.ok(h.control('check-0').checked); assert.ok(h.control('check-1').checked)
  h.reply = { ...state, revision: 2 }; h.control('import').onPress(); await tick()
  assert.deepEqual(h.calls.at(-1).input, { sessionID: 'first', revision: 1, op: 'import', space: 'site', texts: ['Второй вариант.', 'Уточнённое решение.'] })
  assert.ok(h.control('history'))
})

test('abandoned scans, disabled auto and stale previews cannot write or reveal results in another tab', async t => {
  const h = await desktop(t), gate = Promise.withResolvers()
  h.data = { ...state, auto: false }; h.control('refresh').onPress(); await tick(); assert.equal(h.control('history'), undefined)
  h.data = state; h.control('refresh').onPress(); await tick()
  h.reply = { sessionID: 'first', revision: 1, space: 'site', suggested: ['Вариант решения.'], other: [] }
  h.control('history').onPress(); await tick(); h.control('check-0').onChange({ checked: true })
  h.changed.Fire({ serverId: 'local', directory, data: { revision: 2 } })
  assert.ok(h.control('import').disabled); h.control('import').onPress()
  assert.equal(h.calls.at(-1).method, 'preview')
  h.reply = { ...state, revision: 2 }; h.control('back').onPress(); await tick()
  const count = h.calls.length
  h.hold = gate.promise; h.control('history').onPress(); h.tab = 'second'; h.route()
  gate.resolve({ ok: true, json: { data: [] } }); await tick()
  assert.equal(h.visible, false); assert.equal(h.calls.length, count); assert.equal(h.reads.length, 5)
})
