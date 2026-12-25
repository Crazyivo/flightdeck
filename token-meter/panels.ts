import ui from "@opencode/ui"
import { calendar, grouped, hitRate, measure, modelSpeed, speedLabel, total } from "./metrics"
import type { ModelRow, Step, Tokens, Usage } from "./metrics"

export type Chat = {
  version: string
  tokens?: Tokens
  started?: number
  status: ResourceStatus
  timer: { running: boolean; text: string }
  speed: string
  wait: string
  live: boolean
  samples: number[]
  estimated: boolean
}

export type Ranking = {
  server: string; rows: ModelRow[]; pending: boolean; failed: number; read: number; updated: number
}

const statsPath = "/api/experimental/session/stats?tools=none"
const darkTheme = {
  base: "#191919", inset: "#101010", raised: "#272727", line: "#303030", outline: "#3A3A3A",
  ink: "#FAFAFA", body: "#D4D4D4", secondary: "#A6A6A6", bar: "#848484", area: "#FFFFFF40", fade: "#FFFFFF00",
} as const
const lightTheme = {
  base: "#FFFFFF", inset: "#F5F5F5", raised: "#EEEEEE", line: "#DFDFDF", outline: "#D3D3D3",
  ink: "#111111", body: "#333333", secondary: "#616161", bar: "#808080", area: "#00000030", fade: "#00000000",
} as const
type Palette = typeof darkTheme | typeof lightTheme
export const palette = (dark: boolean) => dark ? darkTheme : lightTheme
const rule = (c: Palette) => ui.box({ w: "full", h: 1, fill: c.line })
const row = { w: "full", align: "center", justify: "between", gap: 6 } as const

function note(c: Palette, message: string) {
  return ui.row({ w: "full", gap: 7, align: "start", px: 2 }, [
    ui.icon("info", { size: 13, mt: 1, color: c.secondary }),
    ui.text(message, { grow: 1, minW: 0, size: 11, lineHeight: 15, wrap: true, color: c.secondary }),
  ])
}

// The graph keeps each real measurement at its own vertex. The last dot marks the newest sample.
function trace(c: Palette, values: number[], peak: number, title: string, compact: boolean) {
  const w = compact ? 164 : 222
  const h = 56
  const points = values.map((n, i) => [4 + (w - 9) * i / (values.length - 1), h - 3 - (h - 10) * n / (peak || 1)])
  const shapes: CanvasOp[] = []
  for (const y of [7, 30, 53]) {
    shapes.push({ kind: "line", from: [4, y], to: [w - 5, y], width: 1, color: c.line, dash: [2, 4] })
  }
  shapes.push({ kind: "polygon", points: [...points, [w - 5, h], [4, h]],
    gradient: { kind: "linear", from: [0, 5], to: [0, h], stops: [{ offset: 0, color: c.area }, { offset: 1, color: c.fade }] } })
  shapes.push({ kind: "polyline", points, width: 1.8, color: c.ink, join: "round", cap: "round" })
  shapes.push({ kind: "circle", center: points[points.length - 1], radius: 3.6, fill: c.ink, stroke: c.inset, strokeWidth: 1.3 })
  return ui.canvas({ label: title, role: "img", w: "full", h, viewBox: [w, h], shapes })
}

function speedChart(c: Palette, chat: Chat, steps: Step[], compact: boolean) {
  const streaming = chat.live && chat.samples.length > 1
  const values: number[] = []
  let peak = 0
  let estimated = streaming
  if (streaming) {
    for (const n of chat.samples) {
      values.push(n)
      peak = Math.max(peak, n)
    }
  } else {
    for (let i = steps.length - 1; i >= 0; i--) {
      const rate = measure(steps[i])
      if (!rate) continue
      values.push(rate.value)
      if (rate.value > peak) {
        peak = rate.value
        estimated = rate.estimated
      }
    }
  }
  const title = streaming ? "Сейчас" : `Шагов: ${values.length}`
  const peakText = `Пик ${speedLabel({ value: peak, estimated })} ток/с`
  const cache = hitRate(chat.tokens)
  const percent = cache === "—" ? 0 : Number(cache.replace("%", ""))
  const meter: UiNode[] = []
  const ticks = compact ? 10 : 15
  for (let i = 0; i < ticks; i++) {
    meter.push(ui.box({ w: 3, h: 12, radius: 1, fill: i < Math.round(percent * ticks / 100) ? c.body : c.outline }))
  }
  return ui.col({ w: "full", gap: 12, pad: compact ? 11 : 14, radius: 11, fill: c.inset }, [
    ui.row({ ...row, gap: compact ? 8 : 16 }, [
      ui.col({ gap: 4, minW: compact ? 105 : 123 }, [
        ui.text(chat.live ? "Генерация" : "Последний шаг", { size: 12, color: c.secondary }),
        ui.row({ align: "end", gap: 5 }, [
          ui.text(chat.speed, { size: chat.speed.length > 4 ? 25 : compact ? 30 : 36, color: c.ink, tabular: true, weight: "semibold" }),
          ui.text("ток/с", { size: 13, pb: compact ? 4 : 6, color: c.secondary }),
        ]),
      ]),
      values.length < 2
        ? ui.text("График появится после двух замеров", { grow: 1, minW: 0, size: 12, wrap: true, color: c.secondary })
        : ui.col({ grow: 1, w: 0, gap: 4 }, [trace(c, values, peak, title + ". " + peakText, compact),
          ui.row(row, [ui.text(title, { size: 11, color: c.secondary }),
            ui.text(peakText, { size: 11, color: c.secondary, tabular: true })]),
        ]),
    ]),
    rule(c),
    ui.row(row, [
      ui.row({ gap: 8, align: "center", help: "Время от запуска шага до первого токена модели" }, [
        ui.text("Первый токен", { size: 12, color: c.secondary }),
        ui.text(chat.wait, { size: 14, weight: "medium", tabular: true, color: c.ink }),
      ]),
      ui.box({ w: 1, h: 15, fill: c.line }),
      ui.row({ gap: 7, align: "center", help: "Доля входных токенов чата, прочитанных из кэша" }, [
        ui.text("Кэш", { size: 12, color: c.secondary }), ui.row({ gap: 2 }, meter),
        ui.text(cache, { size: 14, weight: "medium", tabular: true, color: c.ink }),
      ]),
    ]),
  ])
}

export function overview(view: View, server: ServerService, session: Session, chat: Chat, revision: number, compact: boolean) {
  const c = palette(view.dark)
  const options = { server: session.serverId }
  const stats = server.Resource<{ data: Usage }>(statsPath, revision, options)
  const path = `/api/session/${server.EncodeUri(session.id)}/message?type=assistant&order=desc&limit=12`
  const trend = server.Resource<{ data: Step[] }>(path, session.usageMessageId ?? revision, options)
  const version = `${chat.version}:${stats.generation}:${stats.status}:${trend.generation}:${trend.status}:${view.dark}:${compact}`
  return view.Memo("overview", version, () => {
    const all = stats.json?.data?.tokens
    function line(label: string, read?: (t: Tokens) => number | undefined, icon?: IconName) {
      const bold = read === total
      const color = bold ? c.ink : read ? c.body : c.secondary
      const weight = bold ? "semibold" : "regular"
      const size = read ? compact ? 12 : 13 : 12
      function cell(title: string, tokens: Tokens | undefined, status: ResourceStatus) {
        const value = tokens && read ? grouped(read(tokens)) : status === "loading" ? "…" : "—"
        return ui.text(read ? value : title, { w: compact ? 90 : 109, size: value.length > 12 ? 11 : size, tabular: true, textAlign: "end", color, weight })
      }
      return ui.row({ ...row, px: compact ? 5 : 10, h: bold ? 36 : read ? 26 : 25, radius: 8, fill: bold ? c.raised : undefined, hover: read && !bold ? c.raised : undefined }, [
        ui.row({ gap: 8, grow: 1, align: "center" }, [
          icon && !compact ? ui.icon(icon, { size: 14, color: c.secondary }) : null,
          ui.text(label, { size, color: read ? color : c.ink, weight: read ? weight : "semibold" }),
        ]),
        cell("Этот чат", chat.tokens, chat.status), cell("Все чаты", all, stats.status)])
    }
    const info = chat.status === "error" || stats.status === "error" || trend.status === "error"
      ? "Часть данных недоступна. Открой статистику ещё раз."
      : chat.live || chat.samples.length ? "Скорость уточнится после завершения шага."
      : chat.estimated ? "Скорость учитывает ожидание первого токена."
      : "Расход за всё время с учётом кэша."
    return ui.col({ w: "full", gap: 12 }, [
      speedChart(c, chat, trend.json?.data ?? [], compact),
      ui.col({ gap: 3, w: "full" }, [
        line("Токены"), rule(c), line("Ввод", t => t.input, "arrow-down-to-line"), line("Вывод", t => t.output, "arrow-up"),
        line("Рассуждения", t => t.reasoning, "outline-brain"), line("Чтение кэша", t => t.cache?.read, "download"),
        line("Запись кэша", t => t.cache?.write, "cloud-upload"), line("Всего с кэшем", total),
      ]),
      note(c, info),
    ])
  })
}

export function history(view: View, server: ServerService, system: SystemService, serverId: string, revision: number, opened: number, compact: boolean) {
  const c = palette(view.dark)
  const { days, month } = calendar(system.Now(), ms => system.UtcOffset(ms))
  function range(from: number, to?: number) {
    const path = `${statsPath}&from=${from}` + (to ? `&to=${to}` : "")
    // Closed days are immutable during a visit. Only current totals react to new steps.
    return server.Resource<{ data: Usage }>(path, to ? opened : revision, { server: serverId })
  }
  const week = days.map(d => range(d.from, d.to))
  const monthly = range(month)
  let version = `${serverId}:${month}:${monthly.status}:${monthly.generation}:${view.dark}:${compact}`
  for (const day of week) version += `:${day.status}:${day.generation}`
  return view.Memo("history", version, () => {
    const values: number[] = []
    let sum = 0
    let failed = false
    for (const day of week) {
      if (day.status === "error") failed = true
      const t = day.json?.data?.tokens
      if (!t) continue
      values.push(total(t))
      sum += total(t)
    }
    const complete = values.length === 7
    function label(res: Resource<{ data: Usage }>) {
      const t = res.json?.data?.tokens
      return t ? grouped(total(t)) : res.status === "loading" ? "…" : "—"
    }
    function period(name: string, value: string) {
      return ui.row({ ...row, px: 6, py: 4 }, [ui.text(name, { size: 13, color: c.body }),
        ui.text(value, { size: 16, weight: "semibold", color: c.ink, tabular: true })])
    }
    let max = 0
    for (const value of values) max = Math.max(value, max)
    // One scale for all seven columns keeps the labels legible even in a narrow window.
    const scale = max >= 1e9 ? 1e9 : max >= 1e6 ? 1e6 : max >= 1e4 ? 1e3 : 1
    const unit = scale === 1e9 ? "млрд токенов" : scale === 1e6 ? "млн токенов" : scale === 1e3 ? "тыс. токенов" : "токены"
    function axisLabel(value: number) {
      const amount = value / scale
      if (amount > 0 && amount < 0.01) return "<0,01"
      const precision = amount < 1 ? 100 : amount < 100 ? 10 : 1
      return String(Math.round(amount * precision) / precision).replace(".", ",")
    }
    return ui.col({ w: "full", gap: 13 }, [
      ui.col({ w: "full", fill: c.inset, radius: 11, pad: compact ? 10 : 15, gap: 4 }, [
        ui.row(row, [ui.text("Токенов сегодня", { color: c.secondary, size: 12 }),
          ui.text("Все чаты", { color: c.secondary, size: 12 })]),
        ui.text(label(week[6]), { size: compact ? 26 : 30, weight: "semibold", tabular: true, color: c.ink }),
        complete ? ui.row({ ...row, pt: 10, pb: 3 }, [
          ui.text("Расход по дням", { color: c.secondary, size: 11 }),
          ui.text(unit, { color: c.secondary, size: 11 }),
        ]) : null,
        complete ? ui.row({ ...row, gap: 1, align: "end" }, days.map((d, i) => {
          const value = values[i]
          const color = i === 6 ? c.ink : c.secondary
          const height = value ? Math.max(3, Math.round(98 * value / max)) : 0
          const caption = `${d.label}: ${grouped(value)} токенов`
          return ui.col({ grow: 1, w: 0, gap: 7, align: "center", role: "img", label: caption, help: caption }, [
            ui.text(axisLabel(value), { size: compact ? 11 : 12, tabular: true, color }),
            ui.col({ w: compact ? 24 : 30, h: 98, radius: 5, fill: c.raised, justify: "end" }, [
              height ? ui.box({ w: "full", h: height, radius: 5, fill: i === 6 ? c.ink : c.bar }) : null,
            ]),
            ui.text(d.label, { size: 12, color, weight: i === 6 ? "semibold" : "regular" }),
          ])
        })) : note(c, failed ? "Не удалось загрузить неделю. Открой панель заново." : "Загружаю историю…"),
      ]),
      period("Последние 7 дней", complete ? grouped(sum) : failed ? "—" : "…"), rule(c),
      period("Последние 30 дней", label(monthly)), rule(c),
      note(c, monthly.status === "error" ? "Нет данных за 30 дней. Открой панель заново." : "С учётом кэша. Начало дня — местная полночь."),
    ])
  })
}

export function models(view: View, rank: Ranking, page: number, move: (page: number) => void, reload: () => void) {
  const c = palette(view.dark)
  const perPage = 5
  const pages = rank.pending ? 1 : Math.max(1, Math.ceil(rank.rows.length / perPage))
  const fastest = rank.rows.length ? modelSpeed(rank.rows[0]) : 1
  const list: UiNode[] = []
  if (rank.pending) list.push(note(c, `Сравниваю модели… Чатов проверено: ${rank.read}`))
  else if (rank.rows.length === 0) list.push(note(c, rank.failed ? "Не удалось прочитать чаты. Попробуй обновить рейтинг." : "Для сравнения нужны завершённые шаги со временем генерации."))
  else {
    for (let i = page * perPage; i < Math.min(rank.rows.length, (page + 1) * perPage); i++) {
      const r = rank.rows[i]
      const value = modelSpeed(r)
      list.push(ui.row({ w: "full", px: 7, py: 6, gap: 9, align: "center", radius: 8, fill: i === 0 ? c.raised : undefined, hover: c.raised }, [
        ui.text(String(i + 1), { w: 17, textAlign: "center", tabular: true, size: 13, weight: "medium", color: i === 0 ? c.ink : c.secondary }),
        ui.col({ grow: 1, w: 0, gap: 5 }, [
          ui.row(row, [
            ui.text(r.model, { grow: 1, minW: 0, truncate: true, help: r.model, weight: "medium", size: 13, color: c.ink }),
            ui.text(speedLabel({ value, estimated: r.estimated }) + " ток/с", { tabular: true, color: c.ink, size: 14, weight: "semibold" }),
          ]),
          ui.row(row, [ui.text(r.provider, { color: c.secondary, size: 11, truncate: true, minW: 0, grow: 1 }),
            ui.text(`Шагов: ${r.steps}`, { color: c.secondary, size: 11, tabular: true })]),
          ui.box({ w: "full", h: 4, radius: 2, fill: c.line }, [
            ui.box({ w: `${Math.max(1, Math.round(100 * value / fastest))}%`, h: 4, radius: 2, fill: i === 0 ? c.ink : c.bar }),
          ]),
        ]),
      ]))
    }
  }
  return ui.col({ gap: 9, w: "full" }, [
    ui.row({ ...row, pl: 6 }, [ui.text("Скорость моделей", { size: 16, weight: "semibold", color: c.ink }),
      ui.button({ key: "meter-reload", icon: "refresh", label: "Обновить рейтинг", help: "Обновить рейтинг", size: "small", variant: "ghost", disabled: rank.pending, onPress: view.Handler(reload) })]),
    ui.col({ gap: 2, w: "full" }, list),
    pages > 1 ? ui.row(row, [
      ui.button({ key: "meter-prev", variant: "ghost", size: "small", icon: "chevron-left", label: "Назад", disabled: page === 0, onPress: view.Handler(() => move(page - 1)) }),
      ui.text(`${page + 1} из ${pages}`, { size: 12, color: c.secondary, tabular: true }),
      ui.button({ key: "meter-next", variant: "ghost", size: "small", icon: "chevron-right", label: "Далее", disabled: page + 1 >= pages, onPress: view.Handler(() => move(page + 1)) }),
    ]) : null,
    !rank.pending && rank.rows.length > 0 ? rule(c) : null,
    !rank.pending && rank.rows.length > 0 ? note(c, rank.failed
      ? `Не удалось загрузить часть чатов (${rank.failed}). Обнови рейтинг.`
      : "До 10 шагов на чат из 20 недавних чатов. В оценках (≈) учтено ожидание первого токена.") : null,
  ])
}
