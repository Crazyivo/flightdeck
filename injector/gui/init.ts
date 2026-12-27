import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { limit, rewrite } from "./prompt"

type Draft = { key: string; original: string; result?: string; pending?: TaskHandle }
type Mode = "empty" | "upgrade" | "waiting" | "undo"
const title = "Улучшить промпт"
const labels = { empty: "Сначала напиши промпт", upgrade: title, waiting: "Улучшаю промпт…", undo: "Вернуть исходный промпт" }

export function setup(ctx: WindowContext) {
  const composer = ctx.GetService("Composer"), tabs = ctx.GetService("Tabs"), sessions = ctx.GetService("Sessions")
  const server = ctx.GetService("Server"), toast = ctx.GetService("Toast")
  let draft: Draft | undefined

  function target() {
    if (!composer.Active()) return
    const tab = tabs.List().find(t => t.active), session = sessions.Routed()
    if (!tab || session?.parentId || (tab.sessionId ?? "") !== (session?.id ?? "") || session && session.serverId !== tab.server) return
    const directory = session?.directory || composer.Directory(), model = composer.Model()
    const key = JSON.stringify([tab.id, tab.server, directory, session?.id, composer.Agent(), model?.providerId, model?.modelId, model?.variant])
    return { key, server: tab.server, directory, model }
  }
  function valid(item: Draft) {
    return item === draft && item.key === target()?.key && composer.Text() === (item.result ?? item.original)
  }
  function replace(text: string) {
    composer.SetText(text)
    composer.SetSelection(text.length, text.length)
    composer.RevealCaret()
  }
  async function improve(item: Draft, model: ComposerModel, options: ServerRequestOptions) {
    try {
      if (!valid(item) || composer.Composing()) return
      const response = await server.RpcAsync<{ output?: { text: string }; text?: string }>("injector", "improve", {
        text: item.original, model: { providerID: model.providerId, id: model.modelId, variant: model.variant || undefined },
      }, options)
      if (!valid(item) || composer.Composing()) return
      if (!response.ok) {
        toast.Error(title, "Не удалось получить ответ. Проверь модель и подключение к серверу."); return
      }
      const text = rewrite((response.json?.output ?? response.json)?.text, item.original)
      if (!text) { toast.Info(title, "Модель вернула неподходящий текст. Черновик сохранён."); return }
      if (text === item.original.trim()) { toast.Info(title, "Модель оставила промпт без изменений."); return }
      // Desktop applies SetText at frame commit. Text() can still return the
      // original here. Use TextChanged's payload for edits and recheck on undo.
      item.pending = undefined
      item.result = text
      replace(text)
    } catch {
      if (item === draft && item.key === target()?.key) {
        item.result = undefined
        toast.Error(title, "Не удалось улучшить промпт. Проверь подключение и повтори попытку.")
      }
    } finally {
      if (item === draft) {
        if (!item.result) draft = undefined
        refresh()
      }
    }
  }
  function press() {
    const t = target()
    if (!t || composer.Composing()) return
    if (draft) {
      if (!valid(draft)) { reset(); return }
      if (!draft.result) return
      const text = draft.original
      reset(); replace(text); composer.Focus(); return
    }
    const original = composer.Text()
    if (!original.trim()) return
    if (/^[!/]/.test(original.trim()) || original.includes("\ufffc")) { toast.Info(title, "Улучшение доступно только для обычного текста."); return }
    if (original.length > limit) { toast.Info(title, "Сократи запрос до 12 000 символов."); return }
    const model = t.model
    if (!model?.modelId || !model.providerId || !t.server || !server.IsLive()) {
      toast.Info(title, "Выбери модель и проверь подключение к серверу OpenCode."); return
    }
    const item: Draft = { key: t.key, original }
    draft = item; refresh(); composer.Focus()
    item.pending = task.spawn(() => improve(item, model, { server: t.server, directory: t.directory, timeout: 90 }))
  }

  function mode(): Mode {
    if (draft) return draft.result ? "undo" : "waiting"
    return composer.Text().trim() ? "upgrade" : "empty"
  }
  function render(view: View) {
    if (sessions.Routed()?.parentId) return null
    const state = mode(), disabled = state === "empty" || state === "waiting"
    const label = labels[state], key = target()?.key
    return view.Memo("upgrade", `${key}:${state}:${view.dark}:${view.reducedMotion}`, () => {
      const act = view.Handler(() => { if (!disabled && state === mode() && key === target()?.key) press() })
      const icon = state === "waiting" ? ui.icon("refresh", { size: 15, spin: !view.reducedMotion, color: "text-base" })
        : state === "undo" ? ui.icon("outline-undo", { size: 16, color: "text-strong" })
        : ui.canvas({ w: 16, h: 16, viewBox: [16, 16], shapes: [
          { kind: "path", d: "M3 7L8 3L13 7 M3 12.5L8 8.5L13 12.5", stroke: "text-strong", strokeWidth: 1.65, cap: "round" },
        ] })
      // Take the free space before Desktop's own flexible spacer and mic slot.
      return ui.row({ grow: 100, minW: 28, justify: "end", align: "center" }, [
        ui.frame({ key: "injector-" + state, w: 28, h: 28, radius: 7, center: true, role: "button", label,
          help: state === "upgrade" ? "Улучшить промпт · отдельный запрос к выбранной модели" : label, helpSide: "top",
          opacity: state === "empty" ? .43 : 1, fill: "surface-2", border: "border-weak", hover: "surface-hover", press: "surface-press",
          disabled, cursor: disabled ? "default" : "pointer", focusable: !disabled, keys: ["Space", "Enter"], onKey: act, onPress: act }, [icon]),
      ])
    })
  }
  const add = () => ctx.AddSlot({ id: "upgrade", at: "composer.toolbar", order: 100, render })
  let slot = add(), last = mode(), owner = target()?.key
  function refresh(next = mode(), key = owner) {
    if (next === last && key === owner) return
    last = next; owner = key
    // Desktop 2.6 caches the toolbar even after Contribution.Refresh().
    task.defer(() => { slot.Withdraw(); slot = add() })
  }
  function reset() {
    const pending = draft?.pending
    draft = undefined
    if (pending) task.cancel(pending)
    refresh()
  }
  function sync() {
    const key = target()?.key
    if (draft && key !== draft.key) reset()
    refresh(mode(), key)
  }
  composer.TextChanged.Connect(text => {
    if (draft && text !== (draft.result ?? draft.original)) reset()
    if (!draft) refresh(text.trim() ? "upgrade" : "empty")
  })
  composer.Submitted.Connect(reset)
  composer.PickerChanged.Connect(() => task.defer(sync))
  sessions.RoutedChanged.Connect(() => task.defer(sync))
  tabs.Changed.Connect(() => task.defer(sync))
  ctx.AddCommand({ id: "improve", title: "Injector: улучшить промпт", run: () => { if (!draft) press() } })
}

export default plugin.defineWindow(setup)
