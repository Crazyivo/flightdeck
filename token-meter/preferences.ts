import ui from "@opencode/ui"
import { addAmount, charge, emptyAmount, grouped, modelKey, money, parseTariff, rateKeys, short } from "./metrics"
import type { Model, Prices, Tariff } from "./metrics"
import { note, pair, palette } from "./panels"

type Update = { current: string; version?: string; supported: boolean; safe: boolean; queued: boolean; available: boolean; offline?: boolean
  rows: { id: string; managed: boolean; outdated: boolean; version: string; latest: string }[] }
type Extra = { rows: { model: Model; calls: number; input: number; output: number }[] }
const labels = { speed: "Скорость", wait: "Первый токен", cache: "Кэш", tokens: "Токены", cost: "Стоимость", timer: "Таймер", context: "Контекст" }
type Field = keyof typeof labels
const fields = Object.keys(labels) as Field[]
const rates = ["Ввод", "Вывод и рассуждения", "Чтение кэша", "Запись кэша"]
const repo = "https://github.com/Crazyivo/flightdeck/releases/latest"
const names: Record<string, string> = { accelerator: "Accelerator", autopilot: "AutoPilot", swarm: "Swarm", "mission-control": "Mission Control",
  "token-meter": "Token Meter", cortex: "Cortex", injector: "Injector", vector: "Vector", mirofish: "MiroFish" }
const row = { w: "full", align: "center", justify: "between", gap: 6 } as const

export function preferences(ctx: WindowContext, redraw: () => void, open: () => void) {
  const store = ctx.GetService("Store"), server = ctx.GetService("Server"), toast = ctx.GetService("Toast")
  const sessions = ctx.GetService("Sessions"), system = ctx.GetService("System")
  const visible = store.Value<Field[]>("indicators", fields.filter(k => k !== "context"))
  const notify = store.Value("notify", true), auto = store.Value("auto-install", false)
  const checked = store.Value("last-check", 0), announced = store.Value("announced", "")
  const editors = rateKeys.map(() => ctx.CreateEditor())
  const manual = store.Value<Record<string, Prices>>("prices", {})
  manual.Changed.Connect(redraw)
  visible.Changed.Connect(redraw)
  notify.Changed.Connect(redraw)
  auto.Changed.Connect(redraw)
  let catalog: Prices = {}, target: Model | undefined, serverId = "", generation = 0, priceStatus = ""
  let initial: string[] = [], loading = false, loadedAt = 0
  let updates: Update | undefined, checking = false, error = "", updating = false
  let extras: { name: string; data?: Extra }[] = [], request = 0
  const prices = (id: string) => ({ ...(id === serverId ? catalog : {}), ...manual.Get()["server:" + id] })
  async function rpc<T>(session: Session, plugin: string, op: string) {
    const response = await server.RpcAsync<T | { output: T }>(plugin, op, {}, { server: session.serverId, directory: session.directory, timeout: op === "schedule" ? 120 : op === "updates" ? 60 : 30 })
    const value = response.json
    if (!response.ok || !value) throw Error("RPC")
    return (typeof value === "object" && "output" in value ? value.output : value) as T
  }
  function load(reset = true) {
    const s = sessions.Routed(), version = ++generation
    const next = s?.serverId ?? ""
    if (reset || serverId !== next) { catalog = {}; serverId = next; extras = []; request++; target = undefined }
    loading = false
    if (!s || !server.IsLive()) return
    loading = true
    task.spawn(async () => {
      try {
        const { rows } = await rpc<{ rows: { model: Model; rate: Tariff }[] }>(s, "token-meter", "prices")
        if (version !== generation) return
        const next: Prices = {}
        for (const r of rows) next[modelKey(r.model)] = r.rate
        catalog = next
        loadedAt = system.Now()
        // A slow reply may arrive after the form has opened or been edited.
        if (target && !manual.Get()["server:" + serverId]?.[modelKey(target)] &&
          editors.every((e, i) => e.Text() === initial[i])) fill(catalog[modelKey(target)])
      } catch { /* Manual rates and server receipts still work independently. */ }
      finally { if (version === generation) { loading = false; redraw() } }
    })
  }
  function loadExtras(s: Session) {
    const version = ++request
    extras = []
    for (const name of ["Injector", "MiroFish"]) task.spawn(async () => {
      let data: Extra | undefined
      try { data = await rpc<Extra>(s, name.toLowerCase(), "usage") } catch { /* Standalone or disabled plugin. */ }
      if (version === request) { extras.push({ name, data }); redraw() }
    })
  }
  function extraRows(view: View, prices: Prices) {
    const c = palette(view.dark)
    return ui.col({ w: "full", gap: 7 }, [
      ...extras.map(({ name, data }) => {
        const bill = emptyAmount()
        let tokens = 0, calls = 0
        for (const item of data?.rows ?? []) {
          const input = Math.ceil(item.input / 3), output = Math.ceil(item.output / 3)
          tokens += input + output; calls += item.calls
          addAmount(bill, charge({ model: item.model, tokens: { input, output } }, prices))
        }
        return pair(c, name, !data ? "Нет данных" : `${calls} выз. · ≈${short(tokens)} ток. · ${money(bill)}`)
      }),
      note(c, "Injector и MiroFish: с загрузки плагина в этой папке, примерно 3 символа на токен. Отдельно от чатов."),
    ])
  }
  function fill(rate?: Tariff) {
    initial = rateKeys.map(k => rate ? String(rate[k]) : "")
    editors.forEach((e, i) => { if (e.Text() !== initial[i]) e.SetText(initial[i]) })
  }
  function edit(s: Session, model?: Model) {
    target = model ?? (s.modelId && s.providerId ? { providerID: s.providerId, id: s.modelId } : undefined)
    priceStatus = ""
    fill(target && prices(s.serverId)[modelKey(target)])
  }
  function tariff(view: View, session: Session) {
    const c = palette(view.dark), model = target
    if (!model) return note(c, "Выбери модель в чате или нажми карандаш в разделе «Модели».")
    const key = modelKey(model), scope = "server:" + session.serverId, configured = manual.Get()[scope]?.[key]
    function save(reset: boolean) {
      if (model !== target || session.serverId !== sessions.Routed()?.serverId) return
      const list = { ...manual.Get()[scope] }, rate = parseTariff(editors.map(e => e.Text()))
      if (reset) delete list[key]
      else if (rate) list[key] = rate
      else { priceStatus = "Введи 4 неотрицательных числа. Можно использовать запятую."; redraw(); return }
      manual.Set({ ...manual.Get(), [scope]: list }); edit(session, model)
      priceStatus = reset ? "Ручные цены удалены." : "Тариф сохранён. Оценки пересчитаны."
      redraw()
    }
    const name = model.providerID + " / " + model.id
    const rate: Tariff | undefined = configured ?? catalog[key]
    const source = configured ? "Вручную" : rate?.source ? "Models.dev" : rate ? "OpenCode" : loading ? "Загрузка…" : "Нет тарифа"
    return ui.col({ w: "full", gap: 11 }, [
      ui.text(name, { size: 14, weight: "semibold", color: c.ink, w: "full", wrap: true }),
      pair(c, "USD за 1 млн токенов", source),
      rate?.source && note(c, `Оценка по тарифу ${rate.source}. У твоего провайдера цена может отличаться.`),
      ...editors.map((editor, i) => ui.row(row, [ui.text(i === 1 && rate?.reasoning != null ? "Вывод" : rates[i], { size: 12, color: c.body, minW: 0, grow: 1, wrap: true }),
        ui.field({ key: "meter-rate-" + i, editor, w: 116, label: rates[i], placeholder: "0,00…" })])),
      rate?.reasoning != null && pair(c, "Рассуждения", String(rate.reasoning)),
      ui.row(row, [ui.button({ key: "meter-clear", text: "Сбросить", size: "small", variant: "ghost", disabled: !configured, onPress: view.Handler(() => save(true)) }),
        ui.button({ key: "meter-save", text: "Сохранить", size: "small", onPress: view.Handler(() => save(false)) })]),
      priceStatus ? note(c, priceStatus) : null,
      ...(rate?.tiers ?? []).map(t => note(c, `Свыше ${grouped(t.over)} токенов за шаг: ввод $${t.input}, вывод $${t.output}, кэш $${t.read} / $${t.write}${t.reasoning != null ? `, рассуждения $${t.reasoning}` : ""}.`)),
      rate?.tiers && note(c, "Для сумм без разбивки по шагам и для ручных цен действует единый тариф."),
      (rate?.cacheFallback || rate?.tiers?.some(t => t.cacheFallback)) && note(c, "Если цена кэша не указана, используется цена ввода."),
      note(c, "Положительная стоимость от OpenCode имеет приоритет. Ручные цены действуют для этой модели и провайдера на выбранном сервере. Сброс возвращает автоматический тариф."),
    ])
  }
  function schedule() {
    const s = sessions.Routed()
    if (!s || !server.IsLive() || !server.IsLocal() || s.serverId !== "local" || updating || !updates?.supported || !updates.available || updates.queued || !updates.safe) return
    updating = true; error = ""; redraw()
    task.spawn(async () => {
      try {
        const result = await rpc<{ queued: boolean }>(s, "token-meter", "schedule")
        if (!result.queued) throw Error("Queue")
        if (updates) updates.queued = true
        toast.Success("FlightDeck", "Обновление подготовлено. Закрой OpenCode и CLI в течение суток.")
      } catch { error = "Обновление не подготовлено. Проверь сеть, права и локальные изменения."; toast.Error("FlightDeck", error) }
      finally { updating = false; redraw() }
    })
  }
  function check(force = false) {
    const s = sessions.Routed()
    if (!s || s.serverId !== "local" || !server.IsLive() || !server.IsLocal() || checking || updating) return
    const last = checked.Get(), started = system.Now(), age = started - last
    if (!force && (!notify.Get() && !auto.Get() || last > 0 && age >= 0 && age < 12 * 3600000)) return
    checked.Set(started)
    checking = true; error = ""; redraw()
    task.spawn(async () => {
      try {
        const data = await rpc<Update>(s, "token-meter", "updates")
        if (!server.IsLive() || !server.IsLocal() || sessions.Routed()?.serverId !== "local") {
          if (checked.Get() === started) checked.Set(0)
          return
        }
        updates = data
        if (!data.supported) return
        const old = data.rows.filter(r => r.outdated)
        const key = (data.available ? data.version : data.current) + ":" + old.map(r => r.id + r.version + ">" + r.latest).join(",")
        if (!data.queued && (data.available || old.length) && announced.Get() !== key && notify.Get()) {
          announced.Set(key)
          toast.Show({ title: data.available ? "Доступен FlightDeck " + data.version : "Есть устаревшие плагины", duration: 15,
            description: old.map(r => names[r.id] ?? r.id).join(", ") || "Обновление пакета для Windows", actions: [{ label: "Подробнее", run: open }] })
        }
        if (auto.Get() && data.available && !data.queued && data.safe) schedule()
      } catch { updates = undefined; error = "Не удалось проверить выпуск. Проверь GitHub и доступ к серверной части Token Meter." }
      finally { checking = false; redraw() }
    })
  }
  function background() {
    check()
    if (!loading && serverId && system.Now() - loadedAt >= 86400000) load(false)
    task.delay(3600, background)
  }
  task.delay(8, background)
  function settings(view: View, updateTab: boolean) {
    const c = palette(view.dark), local = server.IsLive() && server.IsLocal() && sessions.Routed()?.serverId === "local"
    function toggle(key: string, label: string, checked: boolean, set: (v: boolean) => void, disabled = false) {
      return ui.row(row, [ui.text(label, { color: c.body, size: 13, grow: 1, minW: 0, wrap: true }),
        ui.switch({ key: "meter-" + key, label, checked, disabled, onChange: e => { if (typeof e.checked === "boolean") { set(e.checked); redraw() } } })])
    }
    if (!updateTab) {
      const chosen = visible.Get()
      return ui.col({ w: "full", gap: 12 }, [
        ui.text("Верхняя строка чата", { color: c.ink, size: 15, weight: "semibold" }),
        ...fields.map(key => toggle("field-" + key, labels[key], chosen.includes(key),
          on => visible.Set(fields.filter(f => f === key ? on : chosen.includes(f))), chosen.length === 1 && chosen.includes(key))),
        note(c, "В узких окнах длинная строка сокращается. Все показатели доступны в сводке."),
      ])
    }
    if (!local) return note(c, "Обновления доступны на локальном сервере OpenCode для Windows.")
    const state = updates
    return ui.col({ w: "full", gap: 8 }, [
      ui.row(row, [ui.text("FlightDeck" + (state ? " " + state.current : ""), { color: c.ink, size: 15, weight: "semibold" }),
        ui.button({ key: "meter-check", text: checking ? "Проверяю…" : "Проверить", disabled: checking || updating, size: "small", onPress: view.Handler(() => check(true)) })]),
      toggle("notify", "Уведомления о версиях", notify.Get(), v => { notify.Set(v); if (v) check(true) }),
      toggle("auto", "Автоустановка после выхода", auto.Get(), v => { auto.Set(v); if (v) check(true) }, updating),
      error ? note(c, error) : null,
      state && !state.supported && note(c, "Установка вручную. Для обновлений нужен Install.bat версии 0.12.0 или новее."),
      state?.offline && note(c, "Не удалось проверить GitHub. Сравнение с установленным пакетом."),
      state?.supported && !state.offline && pair(c, "Стабильная версия", state.available ? state.version! : "Пакет актуален"),
      ...(state?.rows ?? []).map(r => pair(c, (names[r.id] ?? r.id) + (r.version && !r.managed ? " · отдельно" : ""), !r.version ? "Не установлен" : r.version + (r.outdated ? " → " + r.latest : ""))),
      state?.available && state.safe && !state.queued && ui.button({ key: "meter-install", text: updating ? "Проверяю ZIP…" : "Обновить после выхода", disabled: updating || checking, onPress: view.Handler(schedule) }),
      state?.available && !state.safe && note(c, "Версия одного из плагинов новее выпуска. Автоустановка остановлена."),
      state?.queued && note(c, "В очереди на 24 часа. Закрой Desktop и CLI. Переключатель меняет только будущие обновления."),
      ui.button({ key: "meter-github", text: "Открыть выпуск на GitHub", variant: "ghost", size: "small", onPress: view.Handler(() => system.OpenExternal(repo)) }),
      note(c, (notify.Get() || auto.Get() ? "Проверка GitHub каждые 12 часов. " : "Проверка только по кнопке. ") + "Обновляются только плагины пакета. При локальных правках установка отменяется."),
    ])
  }
  return { visible, load, prices, edit, tariff, loadExtras, extraRows, settings, check,
    showUpdates: () => { if (notify.Get() || auto.Get()) check(!updates) },
    hasUpdate: () => sessions.Routed()?.serverId === "local" && updates && !updates.queued && (updates.available || updates.rows.some(r => r.outdated)) }
}
