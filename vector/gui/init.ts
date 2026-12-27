import plugin from '@opencode/plugin'
import { dashboard, launcher } from './view'
import type { Entry, Snapshot, Topic } from './types'
import type { Tab } from './view'

type Target = { directory: string; server: string }
type Reply = { id?: string; error?: string }

export default plugin.defineWindow(ctx => {
  const App = ctx.GetService('App'), Tabs = ctx.GetService('Tabs'), Server = ctx.GetService('Server')
  const Sessions = ctx.GetService('Sessions'), Layout = ctx.GetService('Layout'), Dialog = ctx.GetService('Dialog')
  const System = ctx.GetService('System'), Toast = ctx.GetService('Toast'), Contracts = ctx.GetService('Contracts')
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor(), id = 'search', title = 'FlightDeck Vector'
  let current: Target | undefined, state: Snapshot | undefined, timer: TaskHandle | undefined
  let shot = 0, submitted = false, saving = false, disposed = false, shown = true, width = 900
  let selected = '', error = '', offline = false, confirm = false, expanded = ''
  let replay: Entry | undefined
  let deep = false, topic: Topic = 'auto', tab: Tab = 'search'
  const open = () => Dialog.IsOpen(id) || (!!Sessions.Routed() && Layout.PanelState(id) === 'visible')
  const visible = () => shown && !disposed && open()
  function target(): Target | undefined {
    const session = Sessions.Routed(), active = Tabs.List().find(t => t.active), route = App.Route()
    if (route.kind !== 'session' && route.kind !== 'draft') return
    const directory = session?.directory || route.directory || active?.directory
    const server = session?.serverId || route.server || active?.server
    if (directory && server) return { directory, server }
  }
  function valid(t?: Target) {
    const next = target()
    return !disposed && current === t && next?.directory === t?.directory && next?.server === t?.server
  }
  function location() {
    if (valid(current)) return
    current = target(); shot++; selected = error = expanded = ''; state = undefined; replay = undefined
    offline = submitted = saving = deep = confirm = false; topic = 'auto'; tab = 'search'
    editor.SetText(''); changed.Fire()
  }
  async function rpc<T>(t: Target, method: string, data: object) {
    const call = () => Server.RpcAsync<T & { output?: T }>('vector', method, data, { ...t, timeout: method === 'submit' ? 36 : 6 })
    let reply = await call()
    if (method === 'state' && reply.status === 400 && reply.text.includes('rpc.unavailable')) {
      await task.wait(.7)
      if (!valid(t)) throw Error('location')
      reply = await call()
    }
    if (!reply.ok || !reply.json) throw Error('rpc')
    return reply.json.output ?? reply.json
  }
  function refresh() {
    if (!visible()) return
    location()
    const t = current, index = ++shot
    if (!t) { changed.Fire(); return }
    task.spawn(async () => {
      try {
        const snapshot = await rpc<Snapshot>(t, 'state', selected ? { id: selected } : {})
        if (!valid(t) || index !== shot) return
        if (!snapshot.sources || !snapshot.history) throw Error('state')
        if (selected && snapshot.report?.id !== selected) selected = ''
        if (snapshot.report?.id !== state?.report?.id) expanded = ''
        state = snapshot; offline = false
      } catch { if (valid(t) && index === shot) offline = true }
      if (valid(t) && index === shot) changed.Fire()
    })
  }
  function schedule() {
    if (timer || !visible()) return
    timer = task.delay(.12, () => { timer = undefined; refresh() })
  }
  function focus() {
    location(); confirm = false; changed.Fire()
    task.defer(schedule)
  }
  function resize() {
    if (Dialog.IsOpen(id)) Dialog.Close()
    else Dialog.Open(id)
    focus()
  }
  function toggle() {
    if (Dialog.IsOpen(id) || App.Route().kind !== 'session' || !Sessions.Routed() || Layout.Narrow()) return resize()
    if (Layout.PanelState(id) === 'visible') Layout.ClosePanel(id)
    else Layout.OpenPanel(id, { pane: 'side', transition: 'none' })
    focus()
  }
  function action(method: 'submit' | 'toggle' | 'stop' | 'clear', data: object) {
    const t = current, search = method === 'submit'
    if (!t || !valid(t) || !state || saving || !Server.IsLive() || (search && submitted)) return
    if (search) { submitted = true; selected = expanded = ''; tab = 'search' }
    else saving = true
    confirm = false; error = ''; changed.Fire()
    task.spawn(async () => {
      try {
        const reply = await rpc<Reply>(t, method, data)
        if (!valid(t)) return
        if (reply.error) error = reply.error
        else if (method === 'clear') { editor.SetText(''); selected = expanded = ''; state = undefined; replay = undefined }
      } catch { if (valid(t)) error = 'Сервер не подтвердил действие. Обнови данные проекта.' }
      finally {
        if (valid(t)) {
          if (search) submitted = false
          else saving = false
          changed.Fire(); refresh()
        }
      }
    })
  }
  function submit(refresh = false) {
    const query = editor.Text().trim()
    if (query.length > 500 || /[\x00-\x1f\x7f]/.test(query)) {
      error = 'Введи одну строку до 500 символов.'; changed.Fire(); return
    }
    // A search opened from chat history can be restricted to a particular source list.
    if (replay?.query !== query) replay = undefined
    if (query) action('submit', { ...replay?.options, query, topic, deep, refresh })
  }
  function render(view: View, w: number, full: boolean) {
    if (!valid(current) || (!state && !offline && target())) task.defer(schedule)
    // RpcAsync uses the restricted server-rpc capability. CanWrite() describes general HTTP writes.
    const active = valid(current) && !!current, writable = Server.IsLive()
    const version = `${changed.Version()}:${editor.Version()}:${active}:${view.dark}:${w}:${full}:${writable}`
    return view.Memo('vector', version, () => dashboard(view, active ? state : undefined, {
      editor, width: w, full, active, writable, tab, topic, deep, submitted, saving, confirm, error: active ? error : '',
      project: active ? current!.directory.split(/[\\/]/).filter(Boolean).pop() ?? '' : '', offline, expanded,
      refresh, resize, submit,
      navigate(next) { tab = next; confirm = false; error = ''; changed.Fire(); schedule() },
      setTopic(next) { topic = next; changed.Fire() }, setDeep(value) { deep = value; changed.Fire() },
      stop(id) { action('stop', { id }) }, toggle(source, enabled) { action('toggle', { source, enabled }) },
      ask(value) { confirm = value; changed.Fire() }, clear() { action('clear', {}) },
      select(item) {
        if (!valid(current)) return
        selected = item.id; expanded = error = ''; tab = 'search'; deep = item.mode === 'research'
        replay = item; topic = item.options?.topic ?? 'auto'
        editor.SetText(item.query); changed.Fire(); refresh()
      },
      expand(url) { expanded = expanded === url ? '' : url; changed.Fire() },
      open(url) { if (/^https:\/\/[a-z0-9.-]+\//i.test(url)) System.OpenExternal(url) },
      copy(text) { System.CopyText(text); Toast.Info(title, 'Скопировано') },
    }))
  }
  Contracts.Provide('vector.search', { open() { if (!open()) toggle() } })
  ctx.AddCommand({ id: 'toggle', title: 'Vector: поиск по открытым источникам', slash: { name: 'vector' }, run: toggle })
  ctx.AddSlot({ id: 'navigation', at: 'sidebar.section', order: 1, render(view) {
    const selected = open()
    return view.Memo('launcher', `${selected}:${view.dark}`, () => launcher(view, selected, toggle))
  } })
  ctx.AddSlot({ id: 'viewport', at: 'window.overlay', render(_view, props) {
    if (props.width && width !== props.width) { width = props.width; if (Dialog.IsOpen(id)) task.defer(() => changed.Fire()) }
    return null
  } })
  ctx.AddDialog({ id, title, size: 'fullscreen', onDismiss: focus,
    render(view) { return render(view, Layout.Narrow() ? 355 : width - 64, true) } })
  ctx.AddPanel({ id, title: 'Vector', description: 'Поиск, источники и история проекта', icon: 'magnifying-glass',
    width: 590, pane: 'side', transient: true, mobile: { kind: 'tab', title: 'Vector', order: 7 }, onClose: focus, onFocus: focus,
    render(view, props) { return props.active && !Dialog.IsOpen(id) ? render(view, props.width, false) : null } })
  Server.OnEvent('rpc.vector.changed', { allServers: true }).Connect(e => { if (current?.server === e.serverId) schedule() })
  editor.Changed.Connect(() => { error = ''; changed.Fire() })
  App.RouteChanged.Connect(focus)
  Tabs.Changed.Connect(() => { if (!valid(current)) focus() })
  App.VisibilityChanged.Connect(up => { shown = up; focus() })
  Server.Connected.Connect(up => { if (up) schedule() })
  ctx.Disposing.Connect(() => { disposed = true; if (timer) task.cancel(timer) })
})
