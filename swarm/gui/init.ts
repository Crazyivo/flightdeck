import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { empty, fixture } from "./state"
import type { Board } from "./state"
import { panel } from "./panel"
import { palette } from "./map"

type Target = { id: string; serverId: string; directory: string }
type Data = {
  board: Board; page: string; pending: boolean; error: string; revision: number
  refresh: boolean; reading?: boolean; closing?: boolean; reveal?: boolean; draft?: string
}
type Snapshot = Board & { sessionID: string }

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions"), Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout"), Composer = ctx.GetService("Composer")
  const Tabs = ctx.GetService("Tabs"), Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor()
  const chats = new Map<string, Data>()
  const key = (t: Target) => t.serverId + ":" + t.id
  const current = (t: Target) => Sessions.Routed()?.id === t.id && Sessions.Routed()?.serverId === t.serverId
  function get(t: Target) {
    let data = chats.get(key(t))
    if (!data) {
      data = { board: empty(), page: "map", pending: false, error: "", revision: 0, refresh: false }
      chats.set(key(t), data)
    }
    return data
  }
  function open(t: Target) {
    if (!current(t)) return
    const resize = !Layout.RegionOpen(t.id) && !Layout.Narrow()
    Layout.OpenPanel("team", { sessionId: t.id, pane: "side", transition: "none" })
    if (resize) task.delay(.25, () => {
      if (current(t) && get(t).board.enabled && Layout.PanelState("team", t.id) === "visible") Layout.ResizeSide(532)
    })
  }
  function apply(t: Target, snapshot: Board, reveal = false) {
    const data = get(t)
    const previous = data.board
    data.board = snapshot
    data.error = ""
    if (!snapshot.enabled || (snapshot.phase === "planning" && previous.phase !== "planning") ||
        (!["map", "board", "core"].includes(data.page) && !snapshot.people.some(p => p.name === data.page))) {
      data.page = "map"
      if (current(t)) editor.SetText("")
    }
    for (const p of snapshot.people) {
      if (p.sessionID && !previous.people.some(old => old.sessionID === p.sessionID)) Sessions.SetOwner(p.sessionID, { hideFromList: true })
    }
    changed.Fire()
    if (snapshot.enabled && (reveal || !previous.enabled)) open(t)
    if (!snapshot.enabled && previous.enabled) Layout.ClosePanel("team", { sessionId: t.id })
  }
  async function rpc(t: Target, method: string, args: Record<string, unknown>) {
    const call = () => Server.RpcAsync<Snapshot | { output: Snapshot }>("swarm", method, args,
      { server: t.serverId, directory: t.directory, timeout: 12 })
    let result = await call()
    // The Desktop can connect before the server has registered its plugins.
    if (result.status === 400 && result.text.includes("rpc.unavailable")) {
      await task.wait(.8)
      result = await call()
    }
    const snapshot = result.json && ("output" in result.json ? result.json.output : result.json)
    if (!result.ok || !snapshot || typeof snapshot.enabled !== "boolean" || (t.id && snapshot.sessionID !== t.id)) {
      throw Error("Проверь подключение серверной части Swarm.")
    }
    return snapshot
  }
  function sync(t: Target, reveal = false) {
    if (!Server.IsLive()) return
    const data = get(t)
    if (data.pending || data.reading) { data.refresh = true; data.reveal ||= reveal; return }
    data.reading = true
    const request = ++data.revision
    task.spawn(async () => {
      try {
        const result = await rpc(t, "state", { sessionID: t.id })
        if (data.revision === request) apply(t, result, reveal)
      } catch {
        if (data.revision === request && data.board.enabled) {
          data.error = "Нет связи с командой. Состояние могло измениться."
          changed.Fire()
        }
      } finally {
        data.reading = false
        refresh(t, data)
      }
    })
  }
  function refresh(t: Target, data: Data) {
    if (data.pending) return
    if (data.closing) {
      data.closing = false
      if (data.board.enabled) { action(t, "disable"); return }
    }
    if (!data.refresh || data.reading) return
    const reveal = data.reveal
    data.refresh = data.reveal = false
    sync(t, reveal)
  }
  function action(t: Target, op: "enable" | "disable" | "stop" | "post", text = "") {
    const data = get(t)
    if (data.pending) { if (op === "disable") data.closing = true; return }
    const to = data.page === "board" ? "all" : data.page
    if (op === "post" && (!text.trim() || text.length > 3000)) { Toast.Info("Введи поручение до 3000 символов"); return }
    if (!Server.IsLive()) {
      if (op === "post") {
        data.board.posts.push({ kind: "message", from: "user", to: [to], text })
        editor.SetText(""); changed.Fire()
      } else if (op === "stop") {
        data.board.phase = "stopped"
        for (const p of data.board.people) if (p.state !== "done") p.state = "stopped"
        changed.Fire()
      } else apply(t, op === "enable" ? fixture() : empty(), true)
      return
    }
    data.pending = true
    data.revision++
    changed.Fire()
    task.spawn(async () => {
      try {
        const result = await rpc(t, "change", { sessionID: t.id, op, ...(op === "post" ? { to, text } : {}) })
        apply(t, result, op === "enable")
        if (result.error) Toast.Error("Swarm", result.error)
        else if (op === "post" && current(t) && editor.Text() === text) editor.SetText("")
      } catch {
        data.error = "Сервер не подтвердил действие. Проверь подключение Swarm."
        Toast.Error("Swarm", data.error)
        data.refresh = true
      } finally {
        data.pending = false
        changed.Fire()
        refresh(t, data)
      }
    })
  }

  // A panel needs a session ID. Only close empty drafts: Desktop cannot enumerate attachments.
  let starting = false
  function restoreDraft(t: Target) {
    const data = get(t)
    if (!current(t) || !data.draft || !Composer.IsEmpty()) return
    Composer.SetText(data.draft)
    data.draft = undefined
    Composer.Focus()
    Toast.Info("Swarm", "Текст скопирован. Исходный черновик и вложения остались в прежней вкладке.")
  }
  async function startDraft() {
    if (starting || !Server.IsLive()) return
    const tab = Tabs.List().find(tab => tab.active)
    const model = Composer.Model()
    const text = Composer.Text()
    if (tab?.kind !== "draft" || !Composer.Directory() || !model) {
      Toast.Info("Swarm", "Сначала выбери проект и модель."); return
    }
    if (!text && !Composer.IsEmpty()) {
      Toast.Info("Swarm", "В новом чате включи Swarm до добавления вложений."); return
    }
    const target = { id: "", directory: Composer.Directory(), serverId: tab.server }
    starting = true; changed.Fire()
    try {
      const result = await rpc(target, "start", { agent: Composer.Agent() || "build", model: { providerID: model.providerId, id: model.modelId, variant: model.variant || undefined } })
      if (!result.sessionID) throw Error()
      const focus = Tabs.List().some(item => item.id === tab.id && item.active) && Composer.Text() === text && Composer.Directory() === target.directory
      const close = focus && Composer.IsEmpty()
      const t = { ...target, id: result.sessionID }
      const data = get(t)
      data.board = result
      if (focus && text) data.draft = text
      const opened = Tabs.Open({ sessionId: result.sessionID, server: target.serverId, focus })
      if (!opened) throw Error()
      if (close && opened !== tab.id) Tabs.Close(tab.id)
      // Opening a session replaces the draft layout after the route signal on Desktop 2.6.
      if (focus) task.delay(.2, () => {
        if (!current(t) || !data.board.enabled) return
        restoreDraft(t)
        if (Layout.PanelState("team", t.id) === "closed") open(t)
      })
    } catch { Toast.Error("Swarm", "Не удалось открыть чат. Проверь подключение серверной части.") }
    finally { starting = false; changed.Fire() }
  }
  function toggle() {
    const t = Sessions.Routed()
    if (!t) { task.spawn(startDraft); return }
    action(t, get(t).board.enabled ? "disable" : "enable")
  }
  function renderMode(view: View, props: ComposerToolbarSlotProps) {
    changed.Version()
    const t = props.sessionId ? Sessions.Get(props.sessionId, props.server) : Sessions.Routed()
    if (t?.parentId) return null
    const data = t && chats.get(key(t)), on = !!data?.board.enabled
    const busy = starting || !!data?.pending
    const c = palette(view.dark)
    return view.Memo("mode", `${t && key(t)}:${on}:${busy}:${view.dark}:${view.reducedMotion}`, () => {
      const press = view.Handler(() => { if (!busy) toggle() })
      const caption = view.Handler(() => { if (on && t) open(t); else if (!busy) toggle() })
      return ui.row({ align: "center", gap: 4, px: 3, h: 26 }, [
        ui.frame({ key: "swarm-label", role: "button", cursor: "pointer", onPress: caption, h: 26, px: 2, center: true,
          label: "Swarm", help: on ? "Открыть команду" : "Подбирать агентов автоматически. Расходует дополнительные токены" }, [
          ui.text("Swarm", { size: 12, weight: "medium", color: on ? c.fg : c.text }),
        ]),
        ui.frame({ key: "swarm-toggle", role: "switch", label: on ? "Выключить Swarm" : "Включить Swarm", h: 26, w: 30, center: true,
          cursor: "pointer", focusable: true, disabled: busy, opacity: busy ? .5 : 1, onPress: press, keys: ["Space", "Enter"], onKey: press,
          help: on ? "Выключить Swarm и остановить агентов" : "Включить Swarm в этом чате" }, [
          ui.row({ w: 29, h: 17, radius: 9, px: 2, align: "center", justify: on ? "end" : "start", fill: on ? c.fg : c.wire }, [
            ui.box({ w: 13, h: 13, radius: 7, fill: on ? c.bg : "#FFFFFF", layout: !view.reducedMotion }),
          ]),
        ]),
      ])
    })
  }
  function addToolbar() {
    return ctx.AddSlot({ id: "mode", at: "composer.toolbar", order: 1, render: renderMode })
  }
  // Desktop 2.6 keeps a cached composer row even when a slot calls Refresh.
  let toolbar = addToolbar(), mode = ""
  changed.Connect(() => {
    const t = Sessions.Routed(), data = t && chats.get(key(t))
    const version = `${t && key(t)}:${!!data?.board.enabled}:${!!data?.pending}:${starting}`
    if (mode === version) return
    mode = version
    task.defer(() => { toolbar.Withdraw(); toolbar = addToolbar() })
  })
  ctx.AddCommand({ id: "toggle", title: "Swarm: включить или выключить", run: toggle })
  ctx.AddPanel({ id: "team", title: "Swarm", icon: "users", pane: "side", width: 510, transient: true, launcher: false,
    mobile: { kind: "tab", title: "Swarm", order: 5 },
    onClose(props) {
      const t = Sessions.Routed()
      if (t?.id === props.sessionId && get(t).board.enabled) action(t, "disable")
    },
    render(view, props) {
      const t = Sessions.Routed()
      if (!t || t.id !== props.sessionId) return null
      const data = chats.get(key(t))
      if (!data?.board.enabled) return null
      const rev = `${changed.Version()}:${editor.Version()}`
      return view.Memo("team", `${key(t)}:${rev}:${props.width}:${props.height}:${view.dark}:${view.reducedMotion}`, () => panel(view, props, data.board, {
        editor, page: data.page, pending: data.pending, error: data.error, offline: !Server.IsLive(),
        show(name, focus) {
          if (data.page !== name) editor.SetText("")
          data.page = name; changed.Fire()
          if (focus) task.defer(() => editor.Focus())
        },
        stop: () => action(t, "stop"), send: () => action(t, "post", editor.Text()), retry: () => sync(t),
      }))
    },
  })
  function routed(t?: Session | null) {
    editor.SetText("")
    changed.Fire()
    if (!t || t.parentId) return
    const data = get(t)
    if (data.draft) task.defer(() => restoreDraft(t))
    sync(t, true)
  }
  // Desktop 2.6 can omit serverId from the route event. Read the committed
  // session so the board and toolbar use the same server and session key.
  Sessions.RoutedChanged.Connect(() => task.defer(() => routed(Sessions.Routed())))
  Server.Connected.Connect(up => { if (up) routed(Sessions.Routed()) })
  Server.OnEvent("rpc.swarm.changed", { allServers: true }).Connect(e => {
    const t = Sessions.Routed()
    const data = e.data?.data ?? e.data
    if (t && e.serverId === t.serverId && data?.sessionID === t.id) sync(t)
  })
  Server.OnEvent("session.created", { allServers: true }).Connect(e => {
    const data = e.data?.data ?? e.data
    const owner = data?.metadata?.swarmOwner
    if (owner && data.sessionID && chats.get(e.serverId + ":" + owner)?.board.enabled) {
      Sessions.SetOwner(data.sessionID, { hideFromList: true })
    }
  })
  Composer.Submitted.Connect(() => {
    const t = Sessions.Routed()
    if (t && get(t).board.enabled) { open(t); task.delay(.4, () => sync(t)) }
  })
  routed(Sessions.Routed())
})
