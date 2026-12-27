import plugin from "@opencode/plugin"
import { launcher, panel } from "./view"
import type { State, Page, Fields, Preview } from "./view"

type Target = { server: string; directory: string; sessionID: string; tab: string }
type Message = { type: string; time: { created: number }; text?: string; outcome?: string }
type Result = Pick<State, "sessionID" | "revision" | "space" | "error"> & { suggested: string[]; other: string[] }
const same = (a?: Target, b?: Target) => a?.server === b?.server && a?.directory === b?.directory && a?.sessionID === b?.sessionID && a?.tab === b?.tab

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService("Server"), Sessions = ctx.GetService("Sessions"), Tabs = ctx.GetService("Tabs")
  const Dialog = ctx.GetService("Dialog"), Composer = ctx.GetService("Composer"), Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor(), id = "memory"
  let current: Target | undefined, state: State | undefined, page: Page = "list", note = "", error = ""
  let pending = false, newer = 0, request = 0
  let preview: Preview | undefined
  function target(): Target | undefined {
    const session = Sessions.Routed(), tab = Tabs.List().find(t => t.active)
    if (!tab || session?.parentId || (tab.sessionId ?? "") !== (session?.id ?? "") || session && tab.server !== session.serverId) return
    const directory = session?.directory || tab.directory || Composer.Directory()
    if (directory && tab.server) return { server: tab.server, directory, sessionID: session?.id ?? "", tab: tab.id }
  }
  function reset() {
    current = state = preview = undefined; request++; pending = false; newer = 0
    page = "list"; note = error = ""; editor.SetText(""); changed.Fire()
  }
  function close() { Dialog.Close(); reset() }
  function route() { if (current && !same(current, target())) close() }
  function navigate(next: Page, key = "") {
    if (pending) return
    page = next; note = key; error = ""
    if (page === "list") preview = undefined
    editor.SetText(next === "edit" ? state?.notes.find(n => n.id === key)?.text ?? "" : next === "amend" ? preview?.items[Number(key)] ?? "" : "")
    changed.Fire()
    if (["create", "edit", "add", "amend"].includes(page)) task.defer(() => { if (current && page === next) editor.Focus() })
    else if (next === "list" && state && newer > state.revision) sync()
  }
  // The server plugin receives compacted context only. Desktop can read the
  // original user messages on demand, without loading tool or assistant output.
  function scan() {
    const t = current, s = state
    if (pending || !t?.sessionID || !s?.auto || !s.space || newer > s.revision || !same(t, target())) return
    const index = ++request, valid = () => request === index && same(t, target()) && current === t
    const options = { server: t.server, directory: t.directory, timeout: 8 }
    pending = true; page = "history"; preview = undefined; error = ""; changed.Fire()
    task.spawn(async () => {
      try {
        const rows: { type: string; created: number; text?: string; outcome?: string }[] = []
        let cutoff = 0
        for (const type of ["agent-switched", "location-switched", "idle", "user"]) {
          const limit = type === "user" || type === "idle" ? 100 : 1
          const path = `/api/session/${Server.EncodeUri(t.sessionID)}/message?type=${type}&order=desc&limit=${limit}`
          const r = await Server.RequestAsync<{ data: Message[] }>("GET", path, undefined, options)
          if (!valid()) return
          if (!r.ok || !r.json?.data) throw Error("history")
          const list = r.json.data
          if (list.length === limit) cutoff = Math.max(cutoff, list[list.length - 1].time.created)
          for (const m of list) {
            if (m.type !== type || typeof m.time?.created !== "number") throw Error("message")
            const row = { type, created: m.time.created }
            if (type === "user") rows.push({ ...row, text: m.text && m.text.length <= 4000 ? m.text : "" })
            else if (type === "idle") rows.push({ ...row, outcome: m.outcome })
            else rows.push(row)
          }
        }
        const input = { sessionID: t.sessionID, revision: s.revision, space: s.space, rows, cutoff }
        const r = await Server.RpcAsync<Result & { output?: Result }>("cortex", "preview", input, options)
        if (!valid()) return
        const data = r.json?.output ?? r.json
        if (data?.error) { error = data.error; return }
        if (!r.ok || !data || data.sessionID !== t.sessionID || data.revision !== s.revision || data.space !== s.space || !data.suggested || !data.other) throw Error("preview")
        preview = { items: [...data.suggested, ...data.other], count: data.suggested.length, more: !data.suggested.length, selected: [] }
      } catch {
        if (valid()) error = "Не удалось прочитать историю этого чата. Попробуй ещё раз."
      } finally { if (valid()) { pending = false; changed.Fire() } }
    })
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
        if (!data.spaces || !data.notes || typeof data.revision !== "number") throw Error("state")
        if (start ? !data.sessionID || (fields?.op === "detach" ? data.space !== "" : !data.space) : data.sessionID !== t.sessionID) throw Error("session")
        if (start) {
          const empty = Composer.IsEmpty()
          close()
          const opened = Tabs.Open({ sessionId: data.sessionID, server: t.server, focus: true })
          if (!opened) Toast.Info("Cortex", "Чат создан. Открой его в списке чатов.")
          else if (empty && opened !== t.tab) Tabs.Close(t.tab)
          else if (!empty) Toast.Info("Cortex", "Текст и вложения остались в исходном черновике.")
          return
        }
        state = data; page = "list"; preview = undefined; note = ""; editor.SetText("")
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
  ctx.AddCommand({ id: "open", title: "Cortex: память папки и подпроектов", run: open })
  ctx.AddDialog({ id, title: "Cortex", size: "tall", onDismiss: reset, render(view) {
    const owner = current, captured = state, found = preview
    if (!owner) return null
    const valid = () => owner === current && captured === state && same(owner, target())
    return view.Memo("memory", `${changed.Version()}:${editor.Version()}:${view.dark}`, () => panel(view, captured, {
      page, note, editor, directory: owner.directory, error, pending, stale: !!captured && newer > captured.revision,
      preview: found, scan: () => { if (valid()) scan() },
      select: (i, value) => {
        if (!valid() || !found || preview !== found || !captured || pending) return
        if (i < 0) found.more = !found.more
        else if (found.items[i]) {
          if (value) found.items[i] = value
          if (found.selected.includes(i) && !value) found.selected = found.selected.filter(n => n !== i)
          else if (!found.selected.includes(i) && found.selected.length + captured.notes.length < 32) found.selected.push(i)
          if (value) navigate("history")
        }
        changed.Fire()
      },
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
