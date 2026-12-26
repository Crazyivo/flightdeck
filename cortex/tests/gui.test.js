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
const state = { sessionID: 'first', spaces: [space], notes: [{ id: 'price', text: 'Цены в копейках.', by: 'agent' }], space: space.id, auto: true, revision: 1 }
async function desktop(t, draft = false) {
  const chat = draft ? undefined : { id: 'first', directory, serverId: 'local' }
  const h = { chat, tab: 'a', opened: [], closed: [], notices: [], calls: [], changed: signal(),
    data: draft ? { ...state, sessionID: '', space: '', notes: [] } : state }
  const editor = { Changed: signal(), Version: () => editor.Changed.Version(), Text: () => h.edit,
    SetText(text) { h.edit = text; editor.Changed.Fire() }, Focus() {} }
  const services = {
    Server: { OnEvent: () => h.changed, IsLive: () => true, async RpcAsync(plugin, method, input, options) {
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

test('selecting a subproject from a draft only sends the selection and model; pending attachments and edits keep the draft', async t => {
  for (const content of [{ text: 'private draft' }, { attachment: true }, {}]) {
    const h = await desktop(t, true), gate = Promise.withResolvers()
    h.reply = gate.promise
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
  h.reply = gate.promise; h.control('pick-site').onPress()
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
