import plugin from "@opencode/plugin"
import { details, strip } from "./view"
import type { State, Run } from "./view"
import { grouped, parseTokens } from "./budget"
import type { Preset, Settings } from "./budget"

type Target = { id: string; directory: string; server: string }
const same = (a?: Target, b?: Target) => a?.id === b?.id && a?.directory === b?.directory && a?.server === b?.server

export default plugin.defineWindow(ctx => {
  const Sessions = ctx.GetService("Sessions"), Composer = ctx.GetService("Composer"), Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout"), Tabs = ctx.GetService("Tabs"), Popover = ctx.GetService("Popover")
  const Contracts = ctx.GetService("Contracts"), Toast = ctx.GetService("Toast")
  const meter = Contracts.Use<{ open(): void }>("token-meter.overview")
  const mission = Contracts.Use<{ open(): void }>("mission-control.overview")
  const changed = ctx.CreateSignal(), records = new Map<string, Contribution>()
  const editor = ctx.CreateEditor()
  let editing = false
  let state: State | undefined, current: Target | undefined, revision = 0, saving = false, error = false
  let timer: TaskHandle | undefined, syncScheduled = false
  const width = () => Layout.Narrow() ? 320 : 392

  function target(): Target | undefined {
    const t = Sessions.Routed()
    if (!Composer.Active() || t?.parentId || (Composer.Agent() ?? t?.agent)?.toLowerCase() !== "autopilot") return
    const directory = t?.directory || Composer.Directory(), server = t?.serverId || Tabs.List().find(tab => tab.active)?.server
    if (server && directory) return { server, directory, id: t?.id ?? "" }
  }
  // Publish only counters and status. Plan text stays in the initiating chat.
  function publish(server: string, run: Run) {
    const { sessionID, started, label, phase, active, used, team, limit, members } = run
    const key = server + "/" + sessionID
    records.get(key)?.Withdraw()
    records.delete(key)
    if (records.size >= 72) {
      const oldest = Array.from(records.keys())[0]
      records.get(oldest)?.Withdraw(); records.delete(oldest)
    }
    records.set(key, Contracts.Register("autopilot.runs", { server, sessionID, started, label, phase, active, used, team, limit, members }))
  }
  async function rpc<T>(t: Target, method: string, input: Record<string, string | number>) {
    const call = () => Server.RpcAsync<T & { output?: T }>("autopilot", method, input, { directory: t.directory, server: t.server, timeout: 6 })
    let result = await call()
    if (method === "state" && result.status === 400 && result.text.includes("rpc.unavailable")) { await task.wait(.8); result = await call() }
    if (!result.ok || !result.json) throw Error("rpc")
    return result.json.output ?? result.json
  }
  function resetEditor() {
    editing = false
    const custom = state?.budgets.custom
    const text = custom ? grouped(custom.tokens) : ""
    if (editor.Text() !== text) editor.SetText(text)
  }
  editor.Changed.Connect(text => {
    if (text !== (state?.budgets.custom ? grouped(state.budgets.custom.tokens) : "")) editing = true
    changed.Fire()
  })
  function sync(force = false) {
    const t = target()
    if (!same(current, t)) {
      current = t; revision++; state = undefined; error = saving = false
      Popover.Close(); resetEditor(); changed.Fire(); force = true
    }
    if (!t || !force || saving) return
    const id = ++revision
    task.spawn(async () => {
      try {
        const result = await rpc<State>(t, "state", { sessionID: t.id })
        if (id !== revision) return
        if (result.sessionID !== t.id || !result.budgets?.[result.preset] || !result.budgets.million || !result.budgets.five) throw Error("state")
        state = result; error = false
        if (!editing) resetEditor()
        if (result.run) publish(t.server, result.run)
      } catch { if (id === revision) error = true }
      if (id === revision) changed.Fire()
    })
  }
  function schedule() {
    if (syncScheduled) return
    syncScheduled = true
    task.defer(() => { syncScheduled = false; sync() })
  }
  function choose(preset: Preset, tokens?: number) {
    const t = current
    if (!t || !state || saving || !same(t, target())) return
    if (preset === "custom" && tokens === undefined) {
      editing = true; changed.Fire()
      task.defer(() => {
        if (editing && Popover.IsOpen("status") && same(t, target())) { editor.Focus(); editor.SelectAll() }
      })
      return
    }
    if (preset === state.preset && (preset !== "custom" || tokens === state.budgets.custom?.tokens)) {
      resetEditor(); changed.Fire(); return
    }
    const id = ++revision
    saving = true; changed.Fire()
    task.spawn(async () => {
      try {
        const result = await rpc<Settings>(t, "budget", tokens === undefined ? { preset } : { preset, tokens })
        if (id === revision && state) {
          state = { ...state, ...result }; error = false; resetEditor()
        }
      } catch { Toast.Error("AutoPilot", "Сервер не подтвердил смену бюджета.") }
      finally { if (id === revision) { saving = false; changed.Fire(); sync(true) } }
    })
  }
  function saveCustom() {
    const tokens = parseTokens(editor.Text())
    if (tokens && Popover.IsOpen("status")) choose("custom", tokens)
  }
  function open() {
    sync(true)
    if (!Popover.IsOpen("status")) resetEditor()
    if (current) Popover.Toggle({ id: "status", anchorKey: "ap-open", triggerKey: "ap-open", side: "top", align: "start", gap: 7 })
  }
  function launch(key: string) {
    const t = current
    if (!t?.id || !same(t, target())) return
    Popover.Close()
    task.defer(() => {
      if (!same(t, target())) return
      if (key === "swarm") {
        if (Layout.PanelState("swarm:team", t.id) === "closed") Toast.Info("Swarm", "Открой команду переключателем в чате.")
        else Layout.OpenPanel("swarm:team", { sessionId: t.id })
      } else (key === "mission-control" ? mission : meter).Get()?.open()
    })
  }
  ctx.AddSlot({ id: "progress", at: "composer.before", render(view, props) {
    const t = target()
    if (!same(t, current)) schedule()
    const version = changed.Version()
    if (!t || t.id !== (props.sessionId ?? "")) return null
    const narrow = Layout.Narrow()
    return view.Memo("progress", `${version}:${t.id}:${t.server}:${narrow}:${view.dark}`, () =>
      strip(view, same(current, t) ? state : undefined, error, narrow, open))
  } })
  ctx.AddPopover({ id: "status", title: "AutoPilot", width: 392, render(view) {
    changed.Version()
    return details(view, width(), state, error, { editor, editing, saving, choose, saveCustom }, launch, () => sync(true), {
      mission: mission.State() === "active", meter: meter.State() === "active",
    })
  } })
  ctx.AddCommand({ id: "status", title: "AutoPilot: план и бюджет", run() {
    if (!target()) Toast.Info("AutoPilot", "Выбери AutoPilot в меню Build / Plan.")
    else open()
  } })
  Sessions.RoutedChanged.Connect(schedule)
  mission.Changed.Connect(() => changed.Fire())
  meter.Changed.Connect(() => changed.Fire())
  Tabs.Changed.Connect(schedule)
  Composer.PickerChanged.Connect(schedule)
  Composer.Submitted.Connect(schedule)
  Server.Connected.Connect(up => { if (up) sync(true) })
  Server.OnEvent("session.agent.selected", { allServers: true }).Connect(() => { schedule(); task.delay(.2, schedule) })
  Server.OnEvent<Run & { data?: Run }>("rpc.autopilot.changed", { allServers: true }).Connect(e => {
    const run = e.data?.data ?? e.data
    if (run?.sessionID && typeof run.used === "number") publish(e.serverId, run)
    if (!current || current.server !== e.serverId || (run?.sessionID && current.id !== run.sessionID)) return
    if (!timer) timer = task.delay(.18, () => { timer = undefined; sync(true) })
  })
  schedule()
})
