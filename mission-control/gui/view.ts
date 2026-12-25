import ui from "@opencode/ui"
import { digits, elapsed, labels, ongoing, select, short, total, waiting } from "./sessions"
import type { Filter, Process } from "./sessions"

type Actions = {
  width: number; full: boolean; now: number; version: string; editor: Editor; filter: Filter; expanded: string
  loading: boolean; partial: boolean; stopped?: string; confirm?: string; writable: boolean; demo: boolean
  refresh(): void; resize(): void; reset(): void; setFilter(f: Filter): void; details(p: Process): void
  open(p: Process): void; ask(p?: Process): void; stop(): void
}

const strong = "text-strong", muted = "text-base", line = "border-weak"
const filterNames: [Filter, string][] = [["all", "Все"], ["running", "В работе"], ["waiting", "Ждут"], ["error", "Ошибки"], ["agents", "Агенты"]]
const emptyNames: Record<Filter, string> = { all: "Здесь появятся чаты и агенты", running: "Сейчас никто не работает", waiting: "Все вопросы решены", error: "Ошибок нет", agents: "Нет отдельных сессий агентов" }

export function pulse(color: Color, size: number) {
  return ui.canvas({ w: size, h: size, viewBox: [18, 18], shapes: [
    { kind: "path", d: "M1.5 9h3.6l2.5-6 3.2 12 2.3-6h3.4", stroke: color, strokeWidth: 1.4, cap: "round", join: "round" },
  ] })
}

export function launcher(view: View, selected: boolean, count: number, open: () => void) {
  const color = selected ? "text-chrome" : "text-muted"
  const press = view.Handler(open)
  return ui.col({ w: "full" }, [
    ui.frame({ key: "mc-launch", role: "button", label: "Mission Control", help: "Чаты и агенты · " + count + " активных",
      w: "full", h: 28, radius: 6, px: 8, align: "center", direction: "row", gap: 8, focusable: true,
      fill: selected ? "surface-selected" : undefined, hover: "surface-hover", press: "surface-press", onPress: press, keys: ["Enter", "Space"], onKey: press }, [
      pulse(color, 16), ui.text("Mission Control", { size: 13, weight: selected ? "medium" : "regular", color, grow: 1, minW: 0, truncate: true }),
      count > 0 && ui.text(String(count), { color, size: 12, tabular: true }),
    ]),
  ])
}

function statusIcon(p: Process, moving: boolean) {
  if (p.state === "running") return ui.row({ w: 16, h: 16, gap: 2, center: true }, [4, 10, 7, 12].map((h, i) =>
    ui.box({ w: 2, h, radius: 1, fill: strong, loop: moving ? `blink:${1 + i * .27}:0.32` : undefined })))
  const icon: IconName = p.state === "permission" ? "shield" : p.state === "question" ? "speech-bubble" :
    p.state === "error" ? "circle-exclamation" : p.state === "done" ? "circle-check" : p.state === "stopped" ? "circle-ban-sign" : "dash"
  return ui.icon(icon, { size: 16, color: waiting(p) || p.state === "error" ? strong : muted })
}

function avatar(p: Process) {
  if (!p.parent) return ui.row({ w: 28, h: 28, radius: 7, fill: "surface-2", center: true }, [
    ui.text(p.project.slice(0, 1).toUpperCase(), { color: "text-base", weight: "semibold", size: 13 }),
  ])
  return ui.canvas({ w: 28, h: 28, viewBox: [28, 28], crisp: true, shapes: [
    { kind: "path", d: "M13 4h2v4h6v3h3v9h-4v3h-3v-3h-6v3H8v-3H4v-9h3V8h6zM8 12v5h12v-5zM10 13h2v3h-2zm6 0h2v3h-2z", fillRule: "evenodd", fill: "text-base" },
  ] })
}

function detail(p: Process, a: Actions, parent?: string) {
  const t = p.tokens
  const description = p.state === "permission" ? "Открой чат, чтобы проверить запрос на разрешение." :
    p.state === "question" ? "Агенту нужен твой ответ в чате." : p.state === "error" ?
    (p.errorCode ? `Ошибка HTTP ${p.errorCode}. ` : "") + "Подробности ошибки есть в чате." : ""
  return ui.frame({ w: "full", px: 12, pt: 3, pb: 13, gap: 10, focusReturn: "mc-row-" + p.key }, [
    ui.text([p.serverName, p.directory, p.agent, p.model].filter(Boolean).join("   ·   "), { w: "full", color: muted, selectable: true, wrap: true, size: 12 }),
    !!parent && ui.text("Основной чат: " + parent, { w: "full", size: 12, color: muted, wrap: true }),
    p.pilot && ui.text(`AutoPilot · ${p.pilot.label} · Задача${p.pilot.members ? " со Swarm" : ""}: ${digits(p.pilot.used)} из ${digits(p.pilot.limit)} токенов`, { w: "full", size: 12, color: strong, wrap: true }),
    !!description && ui.text(description, { w: "full", wrap: true, color: strong, size: 13 }),
    t && ui.col({ w: "full", gap: 5 }, [
      ui.text(`Токены за сессию: ${digits(total(t))}`, { w: "full", wrap: true, color: strong, size: 13, tabular: true }),
      ui.text(`Вход ${digits(t.input)}   ·   Выход ${digits(t.output)}   ·   Рассуждения ${digits(t.reasoning)}   ·   Кэш: чтение ${digits(t.cache?.read)}, запись ${digits(t.cache?.write)}`,
        { w: "full", wrap: true, color: muted, size: 12, lineHeight: 18, tabular: true }),
    ]),
    a.confirm === p.key ? ui.col({ w: "full", gap: 9 }, [
      ui.text(p.parent ? "Прервать этот запуск агента? Зависимые задачи могут остаться без результата." :
        "Прервать текущую задачу? Связанные с ней агенты тоже могут остановиться.", { role: "alert", w: "full", wrap: true, color: strong, size: 13 }),
      ui.row({ gap: 6, wrap: true }, [ui.button({ key: "mc-cancel", variant: "outline", size: "small", text: "Отмена", onPress: () => a.ask() }),
        ui.button({ key: "mc-confirm", variant: "contrast", size: "small", text: "Остановить", onPress: a.stop })]),
    ]) : ui.row({ gap: 8, wrap: true, w: "full" }, [
      ui.button({ key: "mc-open", size: "small", icon: "arrow-up-right", variant: "contrast", text: p.swarm ? "Открыть команду" : "Открыть чат", onPress: () => a.open(p) }),
      p.active && ui.button({ key: "mc-stop", size: "small", variant: "outline", icon: "stop", text: "Стоп", disabled: !a.writable || !p.started || !!a.stopped,
        loading: a.stopped === p.key, help: a.writable ? "Остановить после подтверждения" : "Окно только для чтения", onPress: () => a.ask(p) }),
    ]),
  ])
}

export function dashboard(view: View, rows: Process[], a: Actions) {
  const compact = a.width < 540, tiny = a.width < 410, wide = a.width >= 870
  const pad = tiny ? 10 : wide ? 32 : 17
  const query = a.editor.Text()
  const { visible, filters, names } = select(rows, query, a.filter)
  const timerWidth = 68, tokenWidth = compact ? 72 : 88, stateWidth = 117, modelWidth = 161
  const label = (text: string, w?: number, right = false) => ui.text(text, { w, grow: w ? undefined : 1, minW: 0, size: 12, color: muted, truncate: true, textAlign: right ? "end" : "start" })
  const filter = ([id, name]: [Filter, string]) => {
    const on = a.filter === id, press = view.Handler(() => a.setFilter(id))
    const count = filters[id].length
    return ui.frame({ key: "mc-" + id, role: "tab", label: `${name}: ${count}`, direction: "row", align: "center", gap: 5, h: 34, px: 2,
      border: on ? strong : "#00000000", borderSides: [0, 0, 2, 0], focusable: true, keys: ["Enter", "Space"], onPress: press, onKey: press, hoverGroup: true }, [
      ui.text(name, { size: compact ? 12 : 13, weight: "medium", color: on ? strong : muted, hoverGroupColor: strong }),
      ui.text(String(count), { size: 12, color: on ? strong : muted, tabular: true }),
    ])
  }
  const renderRow = (i: number) => {
    const p = visible[i], open = a.expanded === p.key
    const parent = p.parent ? names.get(p.parent) : undefined
    const pilot = !p.parent && p.agent.toLowerCase() === "autopilot"
    const secondary = [pilot && "AutoPilot", p.pilot?.label, p.project, p.parent ? (parent || "Агент") : !wide ? p.model : ""].filter(Boolean).join("  ·  ")
    const count = p.tokens && total(p.tokens)
    const active = ongoing(p), time = elapsed(p, a.now)
    const press = view.Handler(() => a.details(p))
    return ui.col({ w: "full", radius: 8, fill: open ? "surface-1" : undefined }, [
      ui.frame({ key: "mc-row-" + p.key, direction: "row", align: "center", w: "full", minH: compact ? 74 : 60, py: 9, px: tiny ? 6 : 10, gap: 10,
        role: "button", focusable: true, label: `${p.title}. ${labels[p.state]}. ${count == null ? "" : digits(count) + " токенов."} Подробности`,
        hover: "surface-hover", press: "surface-press", radius: 8, keys: ["Enter", "Space"], onKey: press, onPress: press }, [
        !tiny && avatar(p),
        ui.col({ grow: 1, minW: 0, gap: 4 }, [
          ui.text(p.title, { size: 13, weight: "medium", color: strong, w: "full", truncate: !open, wrap: open, help: p.title }),
          ui.text(secondary, { color: muted, size: 12, w: "full", truncate: true }),
          compact && ui.row({ align: "center", gap: 5, w: "full" }, [statusIcon(p, !view.reducedMotion),
            ui.text(labels[p.state], { color: active || p.state === "error" ? strong : muted, size: 12, truncate: true, grow: 1, minW: 0 })]),
        ]),
        wide && ui.text(p.model || "—", { color: muted, size: 12, w: modelWidth, truncate: true, help: p.model }),
        !compact && ui.row({ w: stateWidth, align: "center", gap: 6 }, [statusIcon(p, !view.reducedMotion),
          ui.text(labels[p.state], { size: 12, color: active || p.state === "error" ? strong : muted, grow: 1, minW: 0, truncate: true })]),
        ui.col({ w: tokenWidth, gap: 7, align: "end" }, [
          ui.text(count == null ? "—" : short(count), { size: 12, tabular: true, color: "text-base", help: count == null ? "Нет данных" : digits(count) + " токенов с кэшем" }),
          compact && ui.text(time, { size: 12, color: muted, tabular: true }),
        ]),
        !compact && ui.text(time, { w: timerWidth, textAlign: "end", size: 12, tabular: true, color: active ? strong : muted, help: "Длительность последней задачи" }),
        ui.icon(open ? "chevron-down" : "chevron-right", { size: 14, color: muted }),
      ]),
      open && detail(p, a, parent),
    ])
  }
  const field = () => ui.field({ key: "mc-search", editor: a.editor, icon: "magnifying-glass", w: wide ? 295 : undefined,
    grow: wide ? undefined : 1, minW: 0, clearable: true, label: "Поиск по чатам и агентам", placeholder: tiny ? "Поиск…" : "Чат, проект или модель…", focusDown: "mc-list" })
  return ui.col({ w: "full", h: "full", align: "center", clip: true, fill: "bg-base" }, [
    ui.col({ w: "full", maxW: 1150, grow: 1, minH: 0, px: pad, pt: a.full ? 28 : 14, pb: 12, gap: 10 }, [
      a.full && !wide && ui.text("Mission Control", { role: "heading", color: strong, size: 18, weight: "semibold" }),
      ui.row({ w: "full", gap: 5, align: "center" }, [
        wide && pulse(strong, 24), wide && ui.text("Mission Control", { role: "heading", color: strong, size: 21, weight: "semibold", tracking: -.4, grow: 1, minW: 0, truncate: true }),
        field(), ui.button({ key: "mc-refresh", variant: "ghost", icon: "refresh", disabled: a.loading, label: "Обновить", help: "Обновить", onPress: a.refresh }),
        ui.button({ key: "mc-size", icon: a.full ? "close" : "expand", variant: "ghost", label: a.full ? "Закрыть" : "Развернуть", help: a.full ? "Вернуться" : "Развернуть на весь экран", onPress: a.resize }),
      ]),
      ui.frame({ direction: "row", w: "full", wrap: tiny, scrollX: !tiny, focusGroup: true, gap: tiny ? 7 : compact ? 10 : 19, border: line, borderSides: [0, 0, 1, 0] }, filterNames.map(filter)),
      a.partial && ui.text("Часть данных недоступна. Проверь подключение и нажми «Обновить».", { w: "full", role: "alert", wrap: true, size: 12, color: "text-base" }),
      visible.length > 0 && ui.row({ w: "full", gap: 10, px: tiny ? 6 : 10, align: "center", h: 20 }, [
        label("Чат или агент"), wide && label("Модель", modelWidth), !compact && label("Статус", stateWidth), label("Токены", tokenWidth, true),
        !compact && label("Время", timerWidth, true), ui.box({ w: 14 }),
      ]),
      visible.length > 0 ? ui.virtualList({ key: "mc-list", count: visible.length, scrollToIndex: a.expanded ? visible.findIndex(p => p.key === a.expanded) : undefined,
        estimatedRowHeight: compact ? 74 : 60, grow: 1, minH: 0, w: "full", version: a.version, rowKey: i => visible[i].key, renderRow }) :
        ui.col({ w: "full", grow: 1, center: true, gap: 12, role: "status" }, [
          pulse(muted, 32), ui.text(a.loading ? "Загружаю сессии…" : a.partial ? "Нет связи с сервером" : query ? "Совпадений нет" : emptyNames[a.filter], { color: strong, size: 14, weight: "medium", wrap: true }),
          !a.loading && (a.partial || !!query || a.filter !== "all") && ui.button({ variant: "outline", size: "small", text: a.partial ? "Повторить" : "Сбросить фильтры", key: "mc-reset", onPress: a.partial ? a.refresh : a.reset }),
        ]),
      ui.box({ w: "full", h: 1, fill: line }),
      ui.row({ w: "full", align: "center", gap: 8, role: "status" }, [
        ui.text(a.demo ? "Демо" : a.partial ? "Неполные данные" : a.loading && !rows.length ? "Загрузка…" : "Автообновление", { size: 12, color: muted }),
        ui.box({ grow: 1 }), ui.text(compact ? "С учётом кэша" : "Токены за сессию с кэшем  ·  Время последней задачи", { size: 12, color: muted, truncate: true, minW: 0, shrink: true }),
      ]),
    ]),
  ])
}
