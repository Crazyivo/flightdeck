import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { advice, gauge, panel } from "./view"
import type { State } from "./view"
import { same, watchAdvisor } from "./advisor"
import type { Target } from "./advisor"

export default plugin.defineWindow(ctx => {
  const Sessions = ctx.GetService("Sessions"), Composer = ctx.GetService("Composer"), Tabs = ctx.GetService("Tabs")
  const Server = ctx.GetService("Server"), Layout = ctx.GetService("Layout"), Popover = ctx.GetService("Popover"), Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor()
  let current: Target | undefined, state: State | undefined, timer: TaskHandle | undefined
  let revision = 0, saving = false, error = false, memory = false, confirming = false, dirty = false
  function target(): Target | undefined {
    const session = Sessions.Routed()
    if (!Composer.Active() || session?.parentId) return
    const tab = Tabs.List().find(t => t.active)
    if (tab && (tab.sessionId ?? "") !== (session?.id ?? "")) return
    if (tab && session && tab.server !== session.serverId) return
    const server = session?.serverId || tab?.server
    const directory = session?.directory || Composer.Directory()
    if (server && directory) return { server, directory, sessionID: session?.id ?? "", draftTab: session ? undefined : tab?.id }
  }
  function route() {
    const t = target()
    if (same(t, current)) return
    timer?.cancel(); timer = undefined
    current = t; revision++; state = undefined
    if (Popover.IsOpen("details")) Popover.Close()
    saving = error = memory = confirming = dirty = false
    editor.SetText(""); changed.Fire()
  }
  function schedule(delay: number) {
    if (timer || !Popover.IsOpen("details")) return
    timer = task.delay(delay, () => {
      timer = undefined
      if (Popover.IsOpen("details")) sync()
    })
  }
  function sync(method = "state", fields: Record<string, string | boolean> = {}, t = current) {
    if (!t || t !== current || saving || !same(t, target())) return
    const personal = method === "configure" && fields.note === undefined && !fields.forget
    if (personal && state?.scope !== "chat") return
    const start = personal && !t.sessionID
    const model = start ? Composer.Model() : undefined
    const agent = start ? Composer.Agent() || "build" : ""
    const text = start ? Composer.Text() : ""
    if (start && (!model || !t.draftTab || !Server.IsLive())) { Toast.Info("Accelerator", "Выбери проект и модель для нового чата."); return }
    if (start && !text && !Composer.IsEmpty()) { Toast.Info("Accelerator", "Выбери режим до добавления вложений или в открытом чате."); return }
    if (start && dirty) { Toast.Info("Accelerator", "Сначала сохрани заметку проекта."); return }
    const id = ++revision
    saving = method !== "state"; changed.Fire()
    task.spawn(async () => {
      try {
        const input = start && model ? { agent, model: { providerID: model.providerId, id: model.modelId, variant: model.variant || undefined }, ...fields }
          : { sessionID: t.sessionID, ...fields }
        const result = await Server.RpcAsync<State & { output?: State }>("accelerator", start ? "start" : method, input,
          { server: t.server, directory: t.directory, timeout: 8 })
        if (revision !== id || !same(t, target())) return
        const data = result.json?.output ?? result.json
        if (!result.ok || !data || !data.mode) throw Error("rpc")
        if (start && model && t.draftTab) {
          if (!data.sessionID || data.scope !== "chat") throw Error("start")
          const now = Composer.Model()
          if (Composer.Text() !== text || !text && !Composer.IsEmpty() || (Composer.Agent() || "build") !== agent || now?.modelId !== model.modelId ||
            now?.providerId !== model.providerId || now?.variant !== model.variant) {
            Toast.Info("Accelerator", "Чат создан. Изменённый черновик остался в этой вкладке."); return
          }
          // Empty drafts are safe to close. Desktop cannot enumerate attachments;
          // keep every nonempty draft and copy text only to the new, empty chat.
          const close = Composer.IsEmpty()
          const opened = Tabs.Open({ sessionId: data.sessionID, server: t.server, focus: true })
          if (!opened) throw Error("tab")
          if (close && opened !== t.draftTab) Tabs.Close(t.draftTab)
          if (text) task.delay(.2, () => {
            if (!same(target(), { ...t, sessionID: data.sessionID, draftTab: undefined }) || !Composer.IsEmpty() || Sessions.Routed()?.busy) return
            Composer.SetText(text); Composer.Focus()
            Toast.Info("Accelerator", "Текст скопирован. Черновик и вложения остались в прежней вкладке.")
          })
          return
        }
        if (data.sessionID !== t.sessionID) throw Error("rpc")
        state = data; error = false
        if (!dirty || fields.note !== undefined || fields.forget) {
          if (editor.Text() !== data.note) editor.SetText(data.note)
          dirty = false
        }
        if (data.run?.active) schedule(1)
      } catch {
        if (revision === id) {
          error = true
          if (saving) Toast.Error("Accelerator", "Сервер не подтвердил изменения.")
        }
      } finally {
        if (revision === id) { saving = false; changed.Fire() }
      }
    })
  }
  function open() {
    route()
    if (!current) { Toast.Info("Accelerator", "Открой проект в чате."); return }
    confirming = false
    Popover.Toggle({ id: "details", anchorKey: "acc-open", triggerKey: "acc-open", side: "top", align: "start", gap: 7 })
    sync()
  }
  const advisor = watchAdvisor(ctx, target), contracts = ctx.GetService("Contracts")
  const meter = contracts.Use<{ open(): void }>("token-meter.overview")
  const mission = contracts.Use<{ open(): void }>("mission-control.overview")
  ctx.AddSlot({ id: "advice", at: "composer.before", order: 2, render(view, props) {
    const version = advisor.changed.Version(), tip = advisor.current(), t = target()
    if (!tip || !t || t.sessionID !== (props.sessionId ?? "") || props.directory && props.directory !== t.directory) return null
    // Desktop 2.6 reports the built-in server as "sidecar" in the slot and
    // "local" in Sessions/Tabs. Use the routed server key for all requests.
    if (props.server && props.server !== t.server && !(props.server === "sidecar" && t.server === "local")) return null
    const link = tip === "meter" ? meter : tip === "mission" ? mission : undefined
    if (link && link.State() !== "active") return null
    const settings = !link && !["swarm", "teamCommand", "autopilot", "folder"].includes(tip)
    const narrow = Layout.Narrow()
    return view.Memo("advice", `${version}:${tip}:${t.server}:${t.directory}:${t.sessionID}:${narrow}:${view.dark}`, () =>
      advice(view, tip, narrow, settings ? "Настройки" : link ? "Открыть" : "", () => {
        if (!advisor.matches(t, tip)) return
        if (link) { link.Get()?.open(); advisor.dismiss(); return }
        route(); memory = tip === "paths" || tip === "index"; confirming = false
        Popover.Open({ id: "details", anchorKey: "acc-open", triggerKey: "acc-open", side: "top", align: "start", gap: 7 })
        sync()
      }, () => { if (advisor.matches(t, tip)) advisor.dismiss() }))
  } })
  meter.Changed.Connect(() => advisor.changed.Fire())
  mission.Changed.Connect(() => advisor.changed.Fire())
  ctx.AddSetting({ id: "task-advice", title: "Советы перед отправкой", description: "Подсказывать режим Accelerator или плагин по тексту задачи. Черновик обрабатывается локально.",
    render(view) {
      const value = advisor.enabled
      return view.Memo("task-advice", `${value.Version()}:${view.dark}`, () => ui.switch({ key: "acc-advice", label: "Советы перед отправкой",
        checked: value.Get(), onChange: e => { if (typeof e.checked === "boolean") value.Set(e.checked) } }))
    },
  })
  editor.Changed.Connect(text => { dirty = text !== (state?.note ?? ""); confirming = false; changed.Fire() })
  ctx.AddSlot({ id: "mode", at: "composer.toolbar", order: 2, render(view) {
    if (Sessions.Routed()?.parentId) return null
    const press = view.Handler(open), narrow = Layout.Narrow()
    // The host replaces the root slot key. Keep the popover anchor inside it.
    return view.Memo("launcher", `${narrow}:${view.dark}`, () => ui.row({ align: "center" }, [ui.frame({ key: "acc-open", role: "button", label: "Accelerator", help: "Режим чата, проверки и память проекта", radius: 6,
      hover: "surface-hover", press: "surface-press", cursor: "pointer", direction: "row", h: 26, px: 5, gap: 5, align: "center", focusable: true,
      keys: ["Space", "Enter"], onKey: press, onPress: press }, [gauge(17),
      !narrow && ui.text("Accelerator", { size: 12, color: "text-base", weight: "medium" }),
    ])]))
  } })
  ctx.AddPopover({ id: "details", title: "Accelerator", width: 378, render(view) {
    const owner = current
    const configure = (fields: Record<string, string | boolean>) => { if (owner && owner === current) sync("configure", fields, owner) }
    const width = Layout.Narrow() ? 310 : 378
    const adviceHint = advisor.hint(), adviceEnabled = advisor.enabled.Get()
    const version = `${changed.Version()}:${editor.Version()}:${width}:${view.dark}:${adviceEnabled}:${adviceHint}`
    return view.Memo("details", version, () => panel(view, width, state, {
      editor, saving, error, memory, confirming,
      adviceHint, adviceEnabled, setAdvice: on => advisor.enabled.Set(on),
      page: on => { memory = on; confirming = false; changed.Fire() },
      select: mode => configure({ mode }),
      suggest: suggestions => { confirming = false; configure({ suggestions }) },
      toggle: (key, value) => { confirming = false; configure({ [key]: value }) },
      save: () => { if (editor.Text().length <= 480) configure({ note: editor.Text() }) },
      forget: () => {
        if (confirming) configure({ forget: true })
        confirming = !confirming; changed.Fire()
      },
      refresh: () => sync("refresh", {}, owner),
    }))
  } })
  ctx.AddCommand({ id: "status", title: "Accelerator: режим, проверки и память", run: open })
  Sessions.RoutedChanged.Connect(() => task.defer(route))
  Tabs.Changed.Connect(() => task.defer(route))
  Composer.PickerChanged.Connect(() => task.defer(route))
  Server.OnEvent("rpc.accelerator.changed", { allServers: true }).Connect(event => {
    const data = event.data?.data ?? event.data
    if (current?.server === event.serverId && (!event.directory || event.directory === current.directory) && (!data?.sessionID || data.sessionID === current.sessionID)) schedule(.2)
  })
})
