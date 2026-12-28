import ui from "@opencode/ui"
import { activityDays, addAmount, calendar, change, charge, dollars, emptyAmount, expenses, grouped, hitRate, latency, measure, modelSpeed, money, short, speedLabel, taskCharge, total } from "./metrics"
import type { Amount, Entry, Group, ModelRow, Prices, Stats, Step, Tokens, Usage } from "./metrics"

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
  bill: Amount
  context: string
  prices: Prices
  history?: { entries: Entry[]; more: boolean }
}

export type Ranking = {
  server: string; rows: ModelRow[]; pending: boolean; failed: number; read: number; updated: number
}

export const statsPath = "/api/experimental/session/stats?tools=none"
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

export function note(c: Palette, message: string) {
  return ui.row({ w: "full", gap: 7, align: "start", px: 2 }, [
    ui.icon("info", { size: 13, mt: 1, color: c.secondary }),
    ui.text(message, { grow: 1, minW: 0, size: 11, lineHeight: 15, wrap: true, color: c.secondary }),
  ])
}

export function pair(c: Palette, label: string, value: string, help?: string) {
  return ui.row({ ...row, help }, [ui.text(label, { grow: 1, minW: 0, truncate: true, size: 12, color: c.secondary }),
    ui.text(value, { size: 13, weight: "medium", tabular: true, color: c.ink })])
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
  let count = 0, duration = 0, approximate = false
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
      count += rate.count; duration += rate.ms; approximate ||= rate.estimated
      values.push(rate.value)
      if (rate.value > peak) {
        peak = rate.value
        estimated = rate.estimated
      }
    }
  }
  const title = streaming ? "Сейчас" : `Шагов: ${values.length}`
  const peakText = `Пик ${speedLabel({ value: peak, estimated })} ток/с`
  const mean = streaming ? chat.speed : duration ? speedLabel({ value: count * 1000 / duration, estimated: approximate }) : "—"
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
          ui.row(row, [ui.text(`Сред. ${mean}`, { size: 11, color: c.secondary, help: title + " · средняя скорость, ток/с" }),
            ui.text(compact ? peakText.replace(" ток/с", "") : peakText, { size: 11, color: c.secondary, tabular: true })]),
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
  const stats = server.Resource<{ data: Stats }>(statsPath, revision, options)
  const path = `/api/session/${server.EncodeUri(session.id)}/message?type=assistant&order=desc&limit=12`
  const trend = server.Resource<{ data: Step[]; cursor?: { next?: string } }>(path, session.usageMessageId ?? revision, options)
  const version = `${chat.version}:${stats.generation}:${stats.status}:${trend.generation}:${trend.status}:${view.dark}:${compact}`
  return view.Memo("overview", version, () => {
    const all = stats.json?.data?.tokens, allBill = expenses(stats.json?.data, chat.prices)
    const steps = trend.json?.data ?? [], last = steps.find(s => s.tokens)
    const task = chat.history ? taskCharge(chat.history.entries.filter(e => e.type !== "user"), chat.started, chat.prices, chat.history.more)
      : taskCharge(steps, chat.started, chat.prices, steps.length === 12 && !!trend.json?.cursor?.next)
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
    const cache = chat.bill.saved
    return ui.col({ w: "full", gap: 9 }, [
      speedChart(c, chat, steps, compact),
      ui.col({ w: "full", gap: 6, px: 6 }, [
        pair(c, "Последний шаг · задача", `${last ? money(charge(last, chat.prices, true)) : "—"}  ·  ${money(task)}`, "«От» — известная часть суммы. Для длинной задачи открой «Агенты → Задачи чата» и загрузи предыдущие шаги."),
        pair(c, "Чат · все чаты", `${money(chat.bill)}  ·  ${money(allBill)}`, "Счётчик чата может включать дополнительные расходы. После загрузки всех задач оценка уточняется по моделям. Все чаты — по шагам из статистики OpenCode."),
        pair(c, cache < 0 ? "Доплата за кэш · контекст" : "Экономия кэша · контекст", `${chat.bill.savingsKnown ? "≈" + dollars(Math.abs(cache)) : "—"}  ·  ${chat.context}`),
      ]),
      ui.col({ gap: 3, w: "full" }, [
        line("Токены"), rule(c), line("Ввод", t => t.input, "arrow-down-to-line"), line("Вывод", t => t.output, "arrow-up"),
        line("Рассуждения", t => t.reasoning, "outline-brain"), line("Чтение кэша", t => t.cache?.read, "download"),
        line("Запись кэша", t => t.cache?.write, "cloud-upload"), line("Всего с кэшем", total),
      ]),
      note(c, !chat.bill.known && chat.tokens && total(chat.tokens) ? "Для расчёта стоимости укажи цены в «Тарифах»." : info),
    ])
  })
}

export function history(view: View, server: ServerService, system: SystemService, serverId: string, revision: number, opened: number, compact: boolean, prices: Prices, usd: boolean, toggle: () => void) {
  const c = palette(view.dark), now = system.Now()
  const { days, month, monthStart, elapsed, length, priorWeek, priorMonth, priorEnd } = calendar(now, ms => system.UtcOffset(ms))
  function range(from: number, to?: number) {
    const path = `${statsPath}&from=${from}` + (to ? `&to=${to}` : "")
    // Closed days are immutable during a visit. Only current totals react to new steps.
    return server.Resource<{ data: Stats }>(path, to ? opened : revision, { server: serverId })
  }
  const week = days.map(d => range(d.from, d.to))
  const monthly = range(month), current = range(monthStart), prior = range(priorWeek, days[0].from)
  const lastMonth = range(priorMonth, priorEnd), all = server.Resource<{ data: Stats }>(statsPath, revision, { server: serverId })
  let version = `${serverId}:${month}:${usd}:${opened}:${view.dark}:${compact}`
  for (const day of [...week, monthly, current, prior, lastMonth, all]) version += `:${day.status}:${day.generation}`
  return view.Memo("history", version, () => {
    function read(res: Resource<{ data: Stats }>) {
      const data = res.json?.data
      if (!data?.tokens || res.status === "error") return
      if (!usd) return { value: total(data.tokens), text: grouped(total(data.tokens)) }
      const bill = expenses(data, prices)
      if (!bill.known && !total(data.tokens)) bill.known = 1
      return { bill, text: money(bill), value: bill.unknown || !bill.known ? undefined : bill.usd }
    }
    const daily = week.map(read), values = daily.map(d => d?.value), failed = week.some(d => d.status === "error")
    const loading = week.some(d => d.status === "loading"), complete = values.every(v => v != null)
    const sum = complete ? values.reduce<number>((sum, n) => sum + (n ?? 0), 0) : undefined
    const weekBill = emptyAmount()
    for (const day of daily) {
      if (day?.bill) addAmount(weekBill, day.bill)
      else weekBill.unknown++
    }
    const previous = read(prior)?.value, monthTotal = read(current), running = monthTotal?.value
    const previousMonth = read(lastMonth)?.value, cells = activityDays(now, all.json?.data?.activity)
    const forecast = running == null ? undefined : running * length / elapsed
    const max = Math.max(...values.map(v => v ?? 0)), peak = Math.max(1, ...cells)
    // One scale for all seven columns keeps the labels legible even in a narrow window.
    const scale = max >= 1e9 ? 1e9 : max >= 1e6 ? 1e6 : max >= 1e4 ? 1e3 : 1
    const unit = (scale === 1e9 ? "млрд " : scale === 1e6 ? "млн " : scale === 1e3 ? "тыс. " : "") + (usd ? "USD" : scale === 1 ? "токены" : "токенов")
    function axisLabel(value: number) {
      const amount = value / scale
      if (amount > 0 && amount < 0.01) return "<0,01"
      const precision = amount < 1 ? 100 : amount < 100 ? 10 : 1
      return String(Math.round(amount * precision) / precision).replace(".", ",")
    }
    return ui.col({ w: "full", gap: 9 }, [
      ui.col({ w: "full", fill: c.inset, radius: 11, pad: compact ? 10 : 15, gap: 4 }, [
        ui.row(row, [ui.text("Сегодня · все чаты", { color: c.secondary, size: 12 }),
          ui.button({ key: "meter-currency", text: usd ? "К токенам" : "В долларах", size: "small", variant: "ghost", onPress: view.Handler(toggle) })]),
        ui.text(daily[6]?.text ?? "—", { size: compact ? 24 : 28, weight: "semibold", tabular: true, color: c.ink }),
        ui.row({ ...row, pt: 6, pb: 3 }, [
          ui.text("Расход по дням", { color: c.secondary, size: 11 }),
          ui.text(unit, { color: c.secondary, size: 11 }),
        ]),
        ui.row({ ...row, gap: 1, align: "end" }, days.map((d, i) => {
          const value = values[i]
          const color = i === 6 ? c.ink : c.secondary
          const height = value ? Math.max(3, Math.round(66 * value / max)) : 0
          const caption = `${d.label}: ${daily[i]?.text ?? "—"}${usd ? "" : " токенов"}`
          return ui.col({ grow: 1, w: 0, gap: 7, align: "center", role: "img", label: caption, help: caption }, [
            ui.text(value == null ? "—" : axisLabel(value), { size: compact ? 10 : 11, tabular: true, color }),
            ui.col({ w: compact ? 24 : 30, h: 66, radius: 5, fill: c.raised, justify: "end" }, [
              height ? ui.box({ w: "full", h: height, radius: 5, fill: i === 6 ? c.ink : c.bar }) : null,
            ]),
            ui.text(d.label, { size: 12, color, weight: i === 6 ? "semibold" : "regular" }),
          ])
        })),
      ]),
      pair(c, "Вчера", (values[6] != null && values[5] != null ? change(values[6], values[5]) + "  ·  " : "") + (daily[5]?.text ?? "—"), "Изменение сегодня по сравнению со вчерашним днём · расход за вчера"),
      pair(c, "7 дней", (sum != null && previous != null ? change(sum, previous) + "  ·  " : "") + (usd ? money(weekBill) : grouped(sum)), "Изменение к предыдущим семи дням"),
      pair(c, "30 дней", read(monthly)?.text ?? "—"),
      pair(c, "С начала месяца", (running != null && previousMonth != null ? change(running, previousMonth) + "  ·  " : "") + (monthTotal?.text ?? "—"), "Изменение к тем же дням прошлого месяца"),
      pair(c, "За всё время", read(all)?.text ?? "—"),
      pair(c, "Прогноз на месяц", forecast == null ? "—" : "≈" + (usd ? dollars(forecast) : grouped(forecast)), "Среднее с начала месяца, включая сегодня, умноженное на число дней в месяце"),
      rule(c),
      all.json?.data?.activity && ui.row(row, [ui.text("Активность · 35 дней", { size: 12, color: c.body }),
        ui.row({ gap: 3 }, [0, 1, 2, 3, 4].map(w => ui.row({ gap: 2 }, cells.slice(w * 7, w * 7 + 7).map((n, i) => {
          const label = `${34 - w * 7 - i} дн. назад (UTC) · шагов: ${n}`
          return ui.box({ w: compact ? 3 : 5, h: 15, radius: 1, role: "img", label, help: label, fill: !n ? c.line : n > peak * .65 ? c.ink : n > peak * .25 ? c.secondary : c.bar })
        }))))]),
      note(c, failed ? "Ошибка загрузки. Открой историю ещё раз." : loading ? "Загружаю историю…" : usd ? "«От» — известная часть суммы. Для сравнения и прогноза нужны цены всех моделей за период." : "Дни по местному времени. Активность — шаги по UTC."),
    ])
  })
}

export type Sort = "speed" | "spend" | "price" | "steps"
export function models(view: View, rank: Ranking, page: number, move: (page: number) => void, reload: () => void, stats: Stats | undefined, prices: Prices, sort: Sort, order: (s: Sort) => void, tariff: (m: NonNullable<Usage["model"]>) => void) {
  const c = palette(view.dark)
  const perPage = 4
  const rows = (stats?.models ?? []).map(item => {
    const m = item.model
    const sample = rank.rows.find(r => r.model === m.id && r.provider === m.providerID && r.variant === (m.variant ?? ""))
    return { item, sample, speed: sample ? modelSpeed(sample) : 0, bill: charge(item, prices, item.steps === 1) }
  })
  // Failed requests can be absent from OpenCode's billable model totals.
  for (const sample of rank.rows) if (!rows.some(row => row.sample === sample)) {
    const model = { id: sample.model, providerID: sample.provider, variant: sample.variant }
    rows.push({ item: { model, steps: 0 }, sample, speed: modelSpeed(sample), bill: charge({ model }, prices) })
  }
  rows.sort((a, b) => sort === "speed" ? b.speed - a.speed : sort === "steps" ? b.item.steps - a.item.steps :
    b.bill.known - a.bill.known || (sort === "price" ? a.bill.usd / (a.item.steps || 1) - b.bill.usd / (b.item.steps || 1) : b.bill.usd - a.bill.usd))
  const pages = Math.max(1, Math.ceil(rows.length / perPage))
  page = Math.min(page, pages - 1)
  const fastest = Math.max(1, ...rows.map(r => r.speed))
  const list: UiNode[] = []
  if (rank.pending) list.push(note(c, `Сравниваю модели… Чатов проверено: ${rank.read}`))
  if (!rows.length && !rank.pending) list.push(note(c, stats ? "Нет данных о моделях." : "Нет статистики. Обнови рейтинг."))
  else {
    for (let i = page * perPage; i < Math.min(rows.length, (page + 1) * perPage); i++) {
      const { item, sample: r, speed: value, bill } = rows[i], m = item.model
      const name = m.id + (m.variant ? " · " + m.variant : "")
      list.push(ui.row({ w: "full", px: 7, py: 6, gap: 9, align: "center", radius: 8, fill: i === 0 ? c.raised : undefined, hover: c.raised }, [
        ui.text(String(i + 1), { w: 17, textAlign: "center", tabular: true, size: 13, weight: "medium", color: i === 0 ? c.ink : c.secondary }),
        ui.col({ grow: 1, w: 0, gap: 5 }, [
          ui.row(row, [
            ui.text(name, { grow: 1, minW: 0, truncate: true, help: m.providerID + "/" + name, weight: "medium", size: 13, color: c.ink }),
            ui.text(money(bill), { tabular: true, color: c.ink, size: 14, weight: "semibold" }),
            ui.button({ key: "meter-price-" + i, variant: "ghost", size: "small", icon: "edit", label: "Тариф: " + name, help: "Изменить тариф", onPress: view.Handler(() => tariff(m)) }),
          ]),
          ui.row(row, [ui.text(m.providerID, { color: c.secondary, size: 11, truncate: true, minW: 0, grow: 1 }),
            ui.text(`${short(item.steps)} шаг. · ${item.steps ? money({ ...bill, usd: bill.usd / item.steps }) : "—"} / шаг`, { color: c.secondary, size: 11, tabular: true })]),
          ui.text(r ? `${value ? speedLabel({ value, estimated: r.estimated }) : "—"} ток/с  ·  ${latency(r.waits ? r.wait / r.waits : undefined)}  ·  ошибки ${Math.round(100 * r.failed / r.attempts)}%` : "Нет замеров скорости", { color: c.body, size: 11, tabular: true, help: "Скорость · первый токен · доля неудачных шагов" }),
          ui.box({ w: "full", h: 4, radius: 2, fill: c.line }, [
            value > 0 && ui.box({ w: `${Math.max(1, Math.round(100 * value / fastest))}%`, h: 4, radius: 2, fill: i === 0 ? c.ink : c.bar }),
          ]),
        ]),
      ]))
    }
  }
  return ui.col({ gap: 9, w: "full" }, [
    ui.row({ ...row, pl: 6 }, [ui.select({ key: "meter-sort", w: 178, value: sort, label: "Сортировка моделей", options: [{ value: "speed", label: "По скорости" }, { value: "spend", label: "По расходам" }, { value: "price", label: "По цене шага" }, { value: "steps", label: "По числу шагов" }], onChange: e => order(e.value as Sort) }),
      ui.button({ key: "meter-reload", icon: "refresh", label: "Обновить рейтинг", help: "Обновить рейтинг", size: "small", variant: "ghost", disabled: rank.pending, onPress: view.Handler(reload) })]),
    ui.col({ gap: 2, w: "full" }, list),
    pages > 1 ? ui.row(row, [
      ui.button({ key: "meter-prev", variant: "ghost", size: "small", icon: "chevron-left", label: "Назад", disabled: page === 0, onPress: view.Handler(() => move(page - 1)) }),
      ui.text(`${page + 1} из ${pages}`, { size: 12, color: c.secondary, tabular: true }),
      ui.button({ key: "meter-next", variant: "ghost", size: "small", icon: "chevron-right", label: "Далее", disabled: page + 1 >= pages, onPress: view.Handler(() => move(page + 1)) }),
    ]) : null,
    note(c, rank.failed ? `Пропущено чатов: ${rank.failed}. Обнови рейтинг.` : "Расходы за всё время. Скорость, первый токен и ошибки — до 10 шагов из каждого из 20 последних чатов."),
  ])
}

export function groups(view: View, rows: Group[], page: number, move: (page: number) => void, agents: boolean, jump?: (id: string) => void) {
  const c = palette(view.dark), limit = agents ? 4 : 5, pages = Math.max(1, Math.ceil(rows.length / limit))
  page = Math.min(page, pages - 1)
  return ui.col({ w: "full", gap: 7 }, [
    ...rows.slice(page * limit, (page + 1) * limit).map(r => ui.col({ w: "full", gap: 5, pad: 9, radius: 8, fill: c.inset, help: r.detail + " · " + r.name }, [
      ui.row(row, [ui.text(r.name, { size: 13, color: c.ink, weight: "medium", minW: 0, truncate: true, grow: 1 }),
        ui.text(money(r.bill), { size: 14, weight: "semibold", color: c.ink, tabular: true }),
        jump && r.id && ui.button({ key: "meter-jump-" + r.id, size: "small", variant: "ghost", label: "Показать задачу в чате", icon: "arrow-up-right", onPress: view.Handler(() => jump(r.id!)) })]),
      pair(c, r.id ? r.detail : `Чатов: ${r.count} · запросов: ${grouped(r.prompts)}`, `${short(r.tokens)} ток. · ${r.measured === false && r.ms >= 60000 ? "от " : ""}${r.ms > 0 && r.ms < 60000 ? "<1" : Math.round(r.ms / 60000)} мин`,
        r.measured ? "По истории запросов, параллельные интервалы объединены" : "Время по загруженным задачам"),
    ])),
    !rows.length && note(c, "Пока нет данных в выбранных чатах."),
    pages > 1 && ui.row(row, [ui.button({ key: "meter-less", icon: "chevron-left", label: "Назад", variant: "ghost", size: "small", disabled: page === 0, onPress: view.Handler(() => move(page - 1)) }),
      ui.text(`${page + 1} из ${pages}`, { color: c.secondary, size: 12 }),
      ui.button({ key: "meter-more", icon: "chevron-right", label: "Далее", variant: "ghost", size: "small", disabled: page + 1 >= pages, onPress: view.Handler(() => move(page + 1)) })]),
  ])
}
