import plugin from "@opencode/plugin"
import { launcher, panel } from "./view"
import type { State, Page, Fields } from "./view"

type Target = { server: string; directory: string; sessionID: string; tab: string }
const same = (a?: Target, b?: Target) => a?.server === b?.server && a?.directory === b?.directory && a?.sessionID === b?.sessionID && a?.tab === b?.tab

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService("Server"), Sessions = ctx.GetService("Sessions"), Tabs = ctx.GetService("Tabs")
  const Dialog = ctx.GetService("Dialog"), Composer = ctx.GetService("Composer"), Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor(), id = "memory"
  let current: Target | undefined, state: State | undefined, page: Page = "list", note = "", error = ""
  let pending = false, newer = 0, request = 0
  function target(): Target | undefined {
    const session = Sessions.Routed(), tab = Tabs.List().find(t => t.active)
    if (!tab || session?.parentId || (tab.sessionId ?? "") !== (session?.id ?? "") || session && tab.server !== session.serverId) return
    const directory = session?.directory || tab.directory || Composer.Directory()
    if (directory && tab.server) return { server: tab.server, directory, sessionID: session?.id ?? "", tab: tab.id }
  }
  function reset() {
    current = state = undefined; request++; pending = false; newer = 0
    page = "list"; note = error = ""; editor.SetText(""); changed.Fire()
  }
  function close() { Dialog.Close(); reset() }
  function route() { if (current && !same(current, target())) close() }
  function navigate(next: Page, key = "") {
    if (pending) return
    page = next; note = key; error = ""
    editor.SetText(next === "edit" ? state?.notes.find(n => n.id === key)?.text ?? "" : "")
    changed.Fire()
    if (["create", "edit", "add"].includes(page)) task.defer(() => { if (current && page === next) editor.Focus() })
    else if (next === "list" && state && newer > state.revision) sync()
  }
  function sync(fields?: Fields) {
    const t = current
    if (!t || pending || !same(t, target()) || fields && !state) return
    const start = !!fields && !t.sessionID, model = start ? Composer.Model() : undefined
    const agent = start ? (Composer.Agent() || "build").toLowerCase() : ""
    if (start && (!model || !Server.IsLive() || !Composer.Active())) { error = "Выбери проект и модель в новом чате."; changed.Fire(); return }
    const payload = { revision: state?.revision, ...fields }
    const input = start && model ? { ...payload, agent, model: { providerID: model.providerId, id: model.modelId, variant: model.variant || undefined } }
      : fields ? { ...payload, sessionID: t.sessionID } : { sessionID: t.sessionID }
    const index = ++request
    pending = true; error = ""; changed.Fire()
    task.spawn(async () => {
      try {
        const result = await Server.RpcAsync<State & { output?: State }>("cortex", start ? "start" : fields ? "change" : "state", input,
          { server: t.server, directory: t.directory, timeout: 8 })
        if (index !== request || !same(t, target())) return
        const data = result.json?.output ?? result.json
        if (!result.ok || !data) throw Error("rpc")
        if (data.error) { error = data.error; return }
        if ((start ? !data.sessionID || !data.space : data.sessionID !== t.sessionID) || !data.spaces || !data.notes || typeof data.revision !== "number") throw Error("state")
        if (start) {
          const empty = Composer.IsEmpty()
          close()
          const opened = Tabs.Open({ sessionId: data.sessionID, server: t.server, focus: true })
          if (!opened) Toast.Info("Cortex", "Чат создан. Открой его в списке чатов.")
          else if (empty && opened !== t.tab) Tabs.Close(t.tab)
          else if (!empty) Toast.Info("Cortex", "Текст и вложения остались в исходном черновике.")
          return
        }
        state = data; page = "list"; note = ""; editor.SetText("")
      } catch {
        if (index === request) error = "Сервер не ответил. Проверь подключение Cortex и обнови список."
      } finally {
        if (index === request) {
          pending = false; changed.Fire()
          if (!error && fields && state && newer > state.revision) task.defer(() => { if (current === t && page === "list") sync() })
        }
      }
    })
  }
  function open() {
    if (Dialog.IsOpen(id)) { close(); return }
    reset(); current = target()
    if (!current) { Toast.Info("Cortex", "Открой основной чат или новую вкладку проекта."); return }
    Dialog.Open(id); sync()
  }
  editor.Changed.Connect(() => changed.Fire())
  ctx.AddSlot({ id: "navigation", at: "sidebar.section", order: 1, render(view) {
    const active = !!current
    return view.Memo("nav", `${changed.Version()}:${active}:${view.dark}`, () => launcher(view, active, open))
  } })
  ctx.AddCommand({ id: "open", title: "Cortex: память подпроекта", run: open })
  ctx.AddDialog({ id, title: "Cortex", size: "tall", onDismiss: reset, render(view) {
    const owner = current, captured = state
    if (!owner) return null
    const valid = () => owner === current && captured === state && same(owner, target())
    return view.Memo("memory", `${changed.Version()}:${editor.Version()}:${view.dark}`, () => panel(view, captured, {
      page, note, editor, directory: owner.directory, error, pending, stale: !!captured && newer > captured.revision,
      close, refresh: () => { if (valid()) sync() }, navigate: (p, key) => { if (valid()) navigate(p, key) },
      change: fields => { if (valid()) sync(fields) },
    }))
  } })
  Tabs.Changed.Connect(() => task.defer(route))
  Sessions.RoutedChanged.Connect(() => task.defer(route))
  Server.OnEvent("rpc.cortex.changed", { allServers: true }).Connect(event => {
    if (!current || current.server !== event.serverId || event.directory && event.directory !== current.directory) return
    const revision = (event.data?.data ?? event.data)?.revision
    if (typeof revision !== "number" || revision <= (state?.revision ?? -1)) return
    newer = Math.max(revision, newer)
    if (page === "list" && !pending) sync()
    else changed.Fire()
  })
})
