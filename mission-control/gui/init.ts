import plugin from "@opencode/plugin"
import { collect, interrupt, withPilot } from "./sessions"
import type { Process, Filter, Snapshot, Pilot } from "./sessions"
import { dashboard, launcher } from "./view"

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService("Server"), Servers = ctx.GetService("Servers"), Sessions = ctx.GetService("Sessions")
  const Tabs = ctx.GetService("Tabs"), Layout = ctx.GetService("Layout"), Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast"), System = ctx.GetService("System"), App = ctx.GetService("App")
  const changed = ctx.CreateSignal(), nav = ctx.CreateSignal(), editor = ctx.CreateEditor()
  const Contracts = ctx.GetService("Contracts")
  const id = "overview", title = "Mission Control"
  let rows: Process[] = [], loading = false, partial = false, pending = false
  let filter: Filter = "all", expanded = "", confirm: Process | undefined, stopping = ""
  let scheduled: TaskHandle | undefined, timer: TaskHandle | undefined
  let width = 960, lastRead = 0, disposed = false, shown = true
  const visible = () => !disposed && shown && (Dialog.IsOpen(id) || (!!Sessions.Routed() && Layout.PanelState(id) === "visible"))
  Contracts.RegistryChanged("autopilot.runs").Connect(() => { if (visible()) changed.Fire() })
  Contracts.Provide("mission-control.overview", { open() { if (!visible()) toggle() } })
  const known = () => Sessions.List({ server: "*" })
  function focusChanged() {
    confirm = undefined
    nav.Fire(); changed.Fire()
    task.defer(() => { if (visible()) { refresh(); tick() } })
  }
  function tick() {
    if (timer || !visible()) return
    timer = task.delay(1, () => {
      timer = undefined
      if (!visible()) return
      if (rows.some(p => p.active)) changed.Fire()
      if (!loading && System.Now() - lastRead >= 12000) refresh()
      tick()
    })
  }
  function schedule() {
    if (scheduled || !visible()) return
    scheduled = task.delay(.65, () => { scheduled = undefined; refresh() })
  }
  function refresh() {
    if (!visible()) return
    if (loading) { pending = true; return }
    if (scheduled) { task.cancel(scheduled); scheduled = undefined }
    loading = true; changed.Fire()
    task.spawn(async () => {
      try {
        const hosts = Servers.List(), current = known()
        const sources = hosts.filter(h => h.state === "ready" || h.current)
        const snapshots: Snapshot[] = await Promise.all(sources.map(async h => {
          try { return await collect(Server, h.key, h.name, current) }
          catch { return { rows: [], partial: true } }
        }))
        if (disposed) return
        rows = snapshots.flatMap(s => s.rows)
        partial = !sources.length || sources.length !== hosts.length || snapshots.some(s => s.partial)
        if (confirm && !rows.some(p => p.active && p.key === confirm?.key && p.started === confirm.started)) confirm = undefined
        if (!rows.some(p => p.key === expanded)) expanded = ""
      } catch { rows = []; partial = true; confirm = undefined }
      finally {
        lastRead = System.Now(); loading = false
        if (!disposed) {
          changed.Fire(); nav.Fire()
          if (pending) { pending = false; schedule() }
        }
      }
    })
  }
  function resize() {
    if (Dialog.IsOpen(id)) Dialog.Close()
    else Dialog.Open(id)
    focusChanged()
  }
  function toggle() {
    if (Dialog.IsOpen(id) || App.Route().kind !== "session" || !Sessions.Routed() || Layout.Narrow()) { resize(); return }
    if (Layout.PanelState(id) === "visible") Layout.ClosePanel(id)
    else Layout.OpenPanel(id, { pane: "side", transition: "none" })
    focusChanged()
  }
  function open(p: Process) {
    const sessionId = p.swarm && p.parent ? p.parent.slice(p.server.length + 1) : p.id
    if (!Tabs.Open({ server: p.server, sessionId, focus: true })) {
      Toast.Error(title, "Не удалось открыть чат. Обнови список сессий."); return
    }
    if (Dialog.IsOpen(id)) Dialog.Close()
    // Swarm opens an enabled team when the owner is routed. If its tab
    // already exists, bring it forward without creating an empty team tab.
    if (p.swarm) task.defer(() => {
      const current = Sessions.Routed()
      if (current?.id === sessionId && current.serverId === p.server && Layout.PanelState("swarm:team", sessionId) !== "closed") {
        Layout.OpenPanel("swarm:team", { sessionId })
      }
    })
    focusChanged()
  }
  async function stop() {
    const target = confirm
    if (!target || stopping || target.key !== expanded || !Server.CanWrite() || !visible()) return
    stopping = target.key; confirm = undefined; changed.Fire()
    try {
      const stopped = await interrupt(Server, target)
      Toast.Info(title, stopped ? `Остановлено: ${target.title}` : "Задача уже изменилась или завершилась.")
    } catch { Toast.Error(title, "Сервер не подтвердил остановку. Проверь состояние чата.") }
    finally { stopping = ""; changed.Fire(); refresh() }
  }
  function setFilter(value: Filter) {
    filter = value; expanded = ""; confirm = undefined; changed.Fire()
  }
  editor.Changed.Connect(() => setFilter(filter))
  function render(view: View, w: number, full: boolean) {
    const writable = Server.CanWrite()
    const version = `${changed.Version()}:${editor.Version()}:${full}:${w}:${view.dark}:${view.reducedMotion}:${writable}`
    return view.Memo("dashboard", version, () => dashboard(view, withPilot(rows, Contracts.List<Pilot>("autopilot.runs")), {
      now: System.Now(), width: w, full, version, editor, filter, expanded, loading, partial, demo: !Server.IsLive(),
      writable, stopped: stopping, confirm: confirm?.key, refresh, resize, setFilter, open, stop,
      reset() { editor.SetText(""); setFilter("all") },
      details(p) { expanded = expanded === p.key ? "" : p.key; confirm = undefined; changed.Fire() },
      ask(p) { confirm = p; changed.Fire() },
    }))
  }
  ctx.AddCommand({ id: "toggle", title: "Mission Control: чаты и агенты", run: toggle })
  ctx.AddSlot({ id: "navigation", at: "sidebar.section", order: 0, render(view) {
    const selected = visible()
    const count = selected && rows.length ? rows.filter(p => p.active).length : known().filter(p => p.busy).length
    return view.Memo("nav", `${nav.Version()}:${view.dark}:${selected}:${count}`, () => launcher(view, selected, count, toggle))
  } })
  // DialogProps has no size. The window slot provides the live viewport without
  // creating an auxiliary window or asking for another capability.
  ctx.AddSlot({ id: "viewport", at: "window.overlay", render(_view, props) {
    if (props.width && props.width !== width) {
      width = props.width
      if (Dialog.IsOpen(id)) task.defer(() => changed.Fire())
    }
    return null
  } })
  // Desktop commits a panel or dialog after the command has returned. When
  // opening from Home there is no underlying session panel to start the timer.
  function mounted() {
    if (timer || !shown) return
    task.defer(() => { if (!timer && visible()) { tick(); refresh() } })
  }
  ctx.AddDialog({ id, size: "fullscreen", title, onDismiss: focusChanged,
    render(view) {
      mounted()
      return render(view, Layout.Narrow() ? 360 : width - 64, true)
    },
  })
  ctx.AddPanel({ id, title, description: "Чаты, агенты, ожидания и токены", icon: "window-analytics", width: 700,
    pane: "side", transient: true, mobile: { kind: "tab", title, order: 6 }, onClose: focusChanged, onFocus: focusChanged,
    render(view, props) {
      if (!props.active || Dialog.IsOpen(id)) return null
      mounted()
      return render(view, props.width, false)
    },
  })
  for (const prefix of ["session.execution.", "session.agent.selected", "session.usage.", "session.archived", "session.unarchived", "session.deleted", "session.created", "session.renamed", "session.moved", "permission.", "form."]) {
    Server.OnEvent(prefix, { allServers: true }).Connect(() => { if (prefix !== "session.usage.") nav.Fire(); schedule() })
  }
  App.VisibilityChanged.Connect(value => { shown = value; focusChanged() })
  App.RouteChanged.Connect(focusChanged)
  Server.Connected.Connect(schedule)
  Servers.Changed.Connect(schedule)
  ctx.Disposing.Connect(() => { disposed = true })
})
