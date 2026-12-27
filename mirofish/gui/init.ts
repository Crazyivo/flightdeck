import plugin from "@opencode/plugin"
import { active, panel } from "./panel"
import type { Review, State } from "./panel"

type ResponseData = { sessionID: string; review: Review | null; message: string }
type Op = "state" | "start" | "resume" | "clear" | "stop"
const key = (t: Session) => t.serverId + ":" + t.id

export function setup(ctx: WindowContext) {
  const sessions = ctx.GetService("Sessions"), composer = ctx.GetService("Composer"), layout = ctx.GetService("Layout")
  const server = ctx.GetService("Server"), toast = ctx.GetService("Toast"), system = ctx.GetService("System")
  const changed = ctx.CreateSignal(), chats = new Map<string, State>()
  const update = () => changed.Fire()
  const current = (t: Session) => {
    const routed = sessions.Routed()
    return routed && key(routed) === key(t) && routed.directory === t.directory
  }
  function get(t: Session) {
    let state = chats.get(key(t))
    if (!state) {
      const editor = ctx.CreateEditor()
      editor.Changed.Connect(update)
      state = { editor, mode: "feed", count: 25, loaded: false, pending: false, refresh: false, offline: false, message: "" }
      chats.set(key(t), state)
    }
    return state
  }
  function request(t: Session, op: Op = "state", args?: Record<string, unknown>) {
    const s = get(t), previous = s.review
    if (s.pending) { if (op === "state") s.refresh = true; return }
    const input = { sessionID: t.id, ...(args ?? (op === "state" ? { page: previous?.page ?? 0, filter: previous?.filter ?? "all" } : { jobID: previous?.id })) }
    s.pending = true; update()
    task.spawn(async () => {
      try {
        const response = await server.RpcAsync<ResponseData | { output: ResponseData }>("mirofish", op, input,
          { directory: t.directory, server: t.serverId, timeout: 15 })
        const value = response.json && ("output" in response.json ? response.json.output : response.json)
        if (!response.ok || !value || value.sessionID !== t.id) throw Error("RPC")
        s.loaded = true; s.offline = false; s.message = value.message || ""
        const r = value.review ?? undefined
        s.review = r
        if (op === "clear" && !r) { s.mode = "form"; s.editor.SetText(""); s.count = 25 }
        if (r && (active(r) || op === "start" && !s.message || op === "resume")) s.mode = "feed"
        if (r && r.id !== previous?.id && (!s.editor.Text() || s.editor.Text() === previous?.idea)) { s.editor.SetText(r.idea); s.count = r.count }
        if (r && active(previous) && !active(r) && current(t)) {
          toast.Info("MiroFish", r.stage === "done" ? `Мнений: ${r.done}` : r.error || "Проверка остановлена.")
        }
      } catch {
        s.offline = true; s.message = "Сервер MiroFish не ответил. Обнови состояние перед повторным запуском."
      } finally {
        s.pending = false; update()
        if (s.refresh) { s.refresh = false; request(t) }
      }
    })
  }
  function open(text?: string) {
    const t = sessions.Routed()
    if (!t || t.parentId) { toast.Info("MiroFish", "Открой основной чат проекта."); return }
    const s = get(t)
    if (text?.trim()) {
      if (active(s.review)) toast.Info("MiroFish", "Сначала заверши текущую проверку.")
      else { s.editor.SetText(text); s.mode = "form" }
    }
    layout.OpenPanel("opinions", { sessionId: t.id, pane: "side", transition: "none" })
    request(t)
  }
  const fromDraft = () => open(composer.Text())
  ctx.AddCommand({ id: "review", title: "MiroFish: проверить идею", run: fromDraft })
  ctx.AddMenuItem({ id: "draft", menu: "composer.add", title: "Проверить в MiroFish", icon: "comment",
    when: () => !!sessions.Routed() && !sessions.Routed()?.parentId, run: fromDraft })
  ctx.AddMenuItem({ id: "message", menu: "session.message", title: "Проверить в MiroFish", icon: "comment",
    when: (_, m) => !!m?.text?.trim() && !sessions.Routed()?.parentId,
    run: (_, m) => { if (m && m.sessionId === sessions.Routed()?.id) open(m.text) } })
  ctx.AddPanel({ id: "opinions", title: "MiroFish", description: "Проверить идею на виртуальной аудитории", icon: "comment",
    pane: "side", width: 460, mobile: { kind: "tab", title: "MiroFish", order: 6 },
    onFocus(props) {
      const t = sessions.Routed()
      if (t && !t.parentId && t.id === props.sessionId) request(t)
    },
    render(view, props) {
      const t = sessions.Routed()
      if (!t || t.parentId || t.id !== props.sessionId) return null
      const s = get(t), model = composer.Model(), r = s.review
      if (!s.loaded && !s.pending && !s.offline) task.defer(() => { if (!s.loaded && !s.pending && current(t)) request(t) })
      const version = `${key(t)}:${changed.Version()}:${s.editor.Version()}:${props.width}:${props.height}:${view.dark}:${model?.providerId}:${model?.modelId}:${model?.variant}`
      return view.Memo("view", version, () => panel(view, props, s, {
        update, model: model ? [model.modelId, model.variant].filter(Boolean).join(" · ") : "",
        fetch: (page, filter) => { if (current(t)) request(t, "state", { page, filter }) },
        submit() {
          if (!current(t) || s.review !== r || s.pending || active(r) || !model) return
          const selected = composer.Model()
          if (selected?.providerId !== model.providerId || selected.modelId !== model.modelId || selected.variant !== model.variant) { update(); return }
          request(t, "start", { idea: s.editor.Text(), count: s.count, previous: r?.id ?? "",
            model: { id: model.modelId, providerID: model.providerId, variant: model.variant || undefined } })
        },
        stop: () => { if (current(t) && s.review === r) request(t, "stop") },
        resume: () => { if (current(t) && s.review === r) request(t, "resume") },
        clear: () => { if (current(t) && s.review === r) request(t, "clear") },
        copy: text => { system.CopyText(text); toast.Info("MiroFish", "Мнение скопировано.") },
      }))
    },
  })
  server.OnEvent("rpc.mirofish.open", { allServers: true }).Connect(event => {
    const t = sessions.Routed(), data = event.data?.data ?? event.data
    if (!t || t.parentId || t.serverId !== event.serverId || t.id !== data?.sessionID) return
    const s = get(t)
    s.mode = "feed"
    layout.OpenPanel("opinions", { sessionId: t.id, pane: "side", transition: "none" })
    request(t, "state", { page: 0, filter: "all" })
  })
  server.OnEvent("rpc.mirofish.changed", { allServers: true }).Connect(event => {
    const t = sessions.Routed(), data = event.data?.data ?? event.data
    if (t && event.serverId === t.serverId && data?.sessionID === t.id && chats.has(key(t))) request(t)
  })
  server.Connected.Connect(up => {
    const t = sessions.Routed()
    if (up && t && chats.has(key(t))) request(t)
  })
  composer.PickerChanged.Connect(update)
}

export default plugin.defineWindow(setup)
