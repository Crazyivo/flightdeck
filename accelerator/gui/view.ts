import ui from "@opencode/ui"
import { tips } from "./advisor"
import type { Tip } from "./advisor"

export type Mode = "fast" | "balanced" | "maximum"
type Status = "pending" | "failed" | "passed"
type Summary = { mode: Mode; count: number; checked: number; eligible: number; elapsed: number; fixes: number; tokens?: number; measured: number }
type Reason = "quiet" | "game" | "memory" | "cpu"
type Run = {
  mode: Mode; active: boolean; elapsed: number; times: { model: number; tools: number; wait: number; repair: number }
  fixes: number; hints: string[]; outcome: string; manual: boolean; complete: boolean
  checks: { name: string; status: Status }[]; review: "" | Status
  reads?: number; searches?: number; firstReadMs?: number; hintHits?: number; hintCount?: number
  pressure?: Reason | ""; parallel?: number; peakChecks?: number; together?: string[]; compacted?: number; repeats?: number; cacheHits?: number; tokens?: number
  diagnostics?: { kind: string; file?: string; line?: number; expected?: string; actual?: string }[]
  symbols?: { file: string; symbol: string; line: number }[]
}
export type State = {
  sessionID: string; scope?: "chat" | "worker"; mode: Mode; note: string; repairs: string[]; runners: string[]; count: number; partial: boolean
  commands: string[]; run?: Run; storageError: boolean; monitoring: boolean; indexing: boolean; suggestions?: boolean
  quiet?: boolean; optimize?: boolean; symbolCount?: number; pairs?: string[][]; history?: Summary[]; teamCommands?: boolean
}
type Actions = {
  editor: Editor; memory: boolean; confirming: boolean; saving: boolean; error: boolean
  adviceHint: string; adviceEnabled: boolean; setAdvice: (enabled: boolean) => void
  page: (memory: boolean) => void; select: (mode: Mode) => void; save: () => void; forget: () => void; refresh: () => void
  suggest: (enabled: boolean) => void
  toggle: (key: "quiet" | "optimize", value: boolean) => void
}
const modes = { fast: "Fast", balanced: "Balanced", maximum: "Maximum" }
const help = {
  fast: "Одна основная проверка. В Swarm до 3 исполнителей одновременно.",
  balanced: "Тесты, типы и сборка, если доступны. В Swarm до 5 исполнителей одновременно.",
  maximum: "Все проверки, включая линтер. В Swarm до 8 исполнителей одновременно и отдельное место для независимого ревью.",
}
const ink = "text-strong", muted = "text-base"
const row = { w: "full", align: "center", gap: 8 } as const
const title = (s: string) => ui.text(s, { color: ink, size: 13, weight: "medium", grow: 1, minW: 0, truncate: true })
const detail = (s: string) => ui.text(s, { w: "full", color: muted, size: 12, lineHeight: 17, wrap: true })
const rule = () => ui.box({ w: "full", h: 1, fill: "border-weak" })
const time = (ms: number) => ms < 1000 ? `${Math.round(ms)} мс` : ms < 60000 ? `${String(Math.round(ms / 100) / 10).replace(".", ",")} с` : `${Math.floor(ms / 60000)} мин ${Math.floor(ms / 1000) % 60} с`
const number = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ")
const reasons = { quiet: "Тихий режим", game: "Нагрузка снижена на время игры", memory: "Мало памяти", cpu: "Процессор загружен" }

function toggle(key: "quiet" | "optimize", name: string, state: State, a: Actions) {
  if (typeof state[key] !== "boolean") return
  return ui.row(row, [title(name), ui.switch({ key: "acc-" + key, label: name, checked: state[key] === true, disabled: a.saving || state.scope !== "chat",
    onChange: e => { if (typeof e.checked === "boolean") a.toggle(key, e.checked) } })])
}

function comparison(rows: Summary[]) {
  return ui.col({ w: "full", gap: 8 }, [
    title("Сравнение режимов"),
    detail("Медианы за последние 30 задач проекта с запуска сервера. В долю проверенных входят только задачи с проверками."),
    ...rows.map(r => ui.col({ w: "full", gap: 3 }, [
      ui.row(row, [title(`${modes[r.mode]} · задач: ${r.count}`), ui.text(time(r.elapsed), { color: ink, size: 13, tabular: true, weight: "medium" })]),
      detail([r.eligible ? `Проверено: ${r.checked} из ${r.eligible}` : "Без проверок", `Сбоев: ${r.fixes}`,
        r.tokens !== undefined ? `Токены: ${number(r.tokens)}${r.measured < r.count ? ` (${r.measured} из ${r.count})` : ""}` : ""].filter(Boolean).join(" · ")),
    ])),
  ])
}

export function gauge(size: number) {
  return ui.canvas({ w: size, h: size, viewBox: [24, 24], shapes: [
    { kind: "path", d: "M4 18a10 10 0 1 1 16 0 M6 11l1.6.4 M12 6.6V8 M17.6 8.6l-5.6 7", stroke: ink, strokeWidth: 1.7, cap: "round" },
    { kind: "circle", center: [12, 15.6], radius: 1.8, fill: ink },
  ] })
}

export function advice(view: View, tip: Tip, narrow: boolean, action: string, open: () => void, dismiss: () => void) {
  const [label, reason] = tips[tip]
  const button = action && ui.button({ key: "acc-advice-open", text: action, label: `${action}: ${label}`, variant: "outline", size: "small", onPress: view.Handler(open) })
  return ui.col({ w: "full", pb: 5 }, [
    ui.row({ ...row, align: "start", px: 10, py: 7, radius: 8, fill: "surface-1" }, [
      !narrow && gauge(16),
      ui.col({ grow: 1, minW: 0, gap: 3 }, [
        ui.text(`Совет: ${label}`, { w: "full", wrap: true, role: "status", color: ink, size: 12, weight: "medium" }),
        detail(reason), narrow && button,
      ]),
      !narrow && button,
      ui.button({ key: "acc-advice-dismiss", icon: "close", label: "Скрыть совет для этого запроса", help: "Скрыть совет для этого запроса", variant: "ghost", size: "small", onPress: view.Handler(dismiss) }),
    ]),
  ])
}

function check(name: string, status: Status, review = false) {
  const label = review ? { pending: "Не завершено", failed: "Нет одобрения", passed: "Одобрено" }[status]
    : { pending: "Нет результата", failed: "Ошибка", passed: "Успешно" }[status]
  const failed = status === "failed"
  return ui.row(row, [
    ui.icon(status === "passed" ? "circle-check" : failed ? "circle-exclamation" : "dash", { size: 15, color: ink }),
    ui.text(name, { grow: 1, minW: 0, size: 12, color: ink, truncate: true, help: name, selectable: true }),
    ui.text(label, { color: failed ? ink : muted, size: 12, weight: failed ? "semibold" : "regular" }),
  ])
}

function checks(run: Run, stale: boolean) {
  const total = run.checks.length, passed = run.checks.filter(item => item.status === "passed").length
  const failed = run.checks.some(item => item.status === "failed")
  function summary() {
    if (failed) return "Проверки не прошли"
    if (run.review === "failed") return "Ревью не пройдено"
    if (run.review && run.review !== "passed") return "Ревью не завершено"
    if (run.manual) return "Нужна ручная проверка"
    if (!total) return "Нет результатов проверок"
    if (stale) return "Последние результаты"
    if (run.outcome === "failed") return "Ошибка задачи"
    if (run.outcome === "interrupted") return "Задача прервана"
    return run.complete && passed === total ? "Проверки пройдены" : "Проверки не завершены"
  }
  return ui.col({ w: "full", gap: 7 }, [
    ui.row({ ...row, wrap: true }, [
      ui.text(summary(), { role: failed || run.review === "failed" ? "alert" : "heading", color: ink, size: 13, weight: "semibold", grow: 1, wrap: true }),
      total > 0 && ui.text(`Прошло команд: ${passed} из ${total}`, { color: muted, size: 12, tabular: true }),
    ]),
    ...run.checks.map(item => check(item.name, item.status)),
    ...(run.diagnostics ?? []).map(d => detail([d.kind, d.file ? `${d.file}:${d.line}` : "",
      d.expected ? `Ожидалось ${d.expected}, получено ${d.actual}` : ""].filter(Boolean).join(" · "))),
    run.active && !!run.together?.length && detail(`Можно запустить вместе: ${run.together.join(", ")}.`),
    (run.peakChecks ?? 0) > 1 && detail(`Одновременных проверок: ${run.peakChecks}`),
    !!run.review && check("Ревью Swarm", run.review, true),
    run.manual && detail("Команды не определены. Проверь результат вручную."),
  ])
}

function discovery(run: Run) {
  const counts: string[] = []
  if (run.reads !== undefined) counts.push(`Прочитано файлов: ${run.reads}`)
  if (run.searches !== undefined) counts.push(`Поисков: ${run.searches}`)
  const offered = run.hintCount ?? run.hints.length
  if (!counts.length && run.firstReadMs === undefined && run.hintHits === undefined) return
  return ui.col({ w: "full", gap: 4 }, [
    title("Поиск файлов · координатор"),
    counts.length > 0 && ui.text(counts.join(" · "), { w: "full", wrap: true, color: muted, size: 12, tabular: true,
      help: "Разные исходные файлы проекта и вызовы glob и grep. Действия исполнителей не входят в счётчики." }),
    run.firstReadMs !== undefined && detail(`До первого чтения: ${time(run.firstReadMs)}`),
    run.hintHits !== undefined && detail(offered ? `Прочитано файлов из подсказок: ${run.hintHits} из ${offered}` : "Подсказки путей не отправлялись."),
    !!run.cacheHits && detail(`Повторных разборов кода пропущено: ${run.cacheHits}.`),
    !!run.repeats && detail(`В последнем запросе свёрнуто повторов: ${run.repeats}. Убрано символов: ${number(run.compacted ?? 0)}.`),
    !!run.symbols?.length && paths(run.symbols.map(s => `${s.symbol} · ${s.file}:${s.line}`)),
  ])
}

function timing(run: Run, width: number) {
  const bar = (name: string, ms: number) => ui.row(row, [
    ui.text(name, { size: 12, w: 96, color: muted }),
    ui.row({ grow: 1, minW: 0, h: 4, radius: 2, fill: "surface-2", clip: true }, [
      ms > 0 && ui.box({ w: Math.max(2, (width - 242) * Math.min(1, ms / Math.max(1, run.elapsed))), h: 4, radius: 2, fill: ink }),
    ]),
    ui.text(time(ms), { w: 78, color: ink, size: 12, tabular: true, textAlign: "end" }),
  ])
  return ui.col({ w: "full", gap: 8 }, [
    ui.row(row, [title(`${run.active ? "В работе" : run.outcome === "failed" ? "Ошибка" : run.outcome === "interrupted" ? "Прервано" : "Время задачи"} · ${modes[run.mode]}`),
      ui.text(time(run.elapsed), { color: ink, tabular: true, weight: "semibold", size: 16 })]),
    bar("Модель", run.times.model), bar("Инструменты", run.times.tools), bar("Ждём Swarm", run.times.wait),
    run.tokens !== undefined && detail(`Токены с учётом кэша и Swarm: ${number(run.tokens)}`),
    !!run.fixes && detail(`Сбоев проверок: ${run.fixes}. На исправление: ${time(run.times.repair)}. Это время входит в общую длительность.`),
  ])
}

function paths(files: string[]) {
  return ui.col({ w: "full", gap: 5, maxH: 96, scrollY: true }, files.map(file =>
    ui.text(file, { w: "full", size: 12, color: muted, truncate: true, help: file, selectable: true })))
}

export function panel(view: View, width: number, state: State | undefined, a: Actions) {
  const run = state?.run, text = a.editor.Text(), invalid = text.length > 480
  return ui.col({ w: width, maxH: 530, scrollY: true, gap: 12, pad: 15, radius: 14, fill: "bg-base", border: "border-weak", borderWidth: 1, shadow: "floating" }, [
    ui.frame({ ...row, direction: "row", stickyTop: 0, fill: "bg-base", py: 3 }, [gauge(21), ui.text("Accelerator", { size: 16, color: ink, role: "heading", weight: "semibold", grow: 1, minW: 0, truncate: true }),
      ui.button({ key: "acc-memory", text: a.memory ? "К задаче" : "Память", variant: "ghost", size: "small", onPress: () => a.page(!a.memory) }),
      ui.button({ key: "acc-reload", label: "Обновить индекс", help: "Обновить индекс", icon: "refresh", variant: "ghost", size: "small", disabled: a.saving, onPress: a.refresh }),
    ]),
    !a.memory && ui.col({ w: "full", gap: 4 }, [
      ui.row(row, [title("Советы перед отправкой"), ui.switch({ key: "acc-task-advice", label: "Советы перед отправкой во всех окнах",
        checked: a.adviceEnabled, onChange: e => { if (typeof e.checked === "boolean") a.setAdvice(e.checked) } })]),
      detail(a.adviceHint),
    ]),
    a.error && ui.text("Сервер не ответил. Данные могли устареть. Обнови индекс.", { role: "alert", w: "full", wrap: true, color: ink, size: 12 }),
    !state && !a.error && detail("Загрузка настроек…"),
    state?.storageError && detail("Ошибка хранилища OpenCode. Проверь настройки чата и память проекта."),
    state && !state.monitoring && detail("События сервера недоступны. Время задачи может быть неточным."),
    state && !state.scope && detail("Обнови серверную часть Accelerator для раздельных режимов чатов."),
    state?.scope === "worker" && detail("Исполнитель Swarm использует режим основного чата. Измени настройки там."),
    state?.scope === "chat" && !state.sessionID && detail("Изменение настроек чата откроет новую вкладку. Текст скопируется, вложения останутся в черновике."),
    state && (a.memory ? ui.col({ w: "full", gap: 10 }, [
      title("Заметка для этого проекта"),
      detail("Заметка доступна модели и исполнителям. Не добавляй пароли и ключи."),
      ui.field({ key: "acc-note", w: "full", h: 84, editor: a.editor, label: "Заметка о проекте", multiline: true, invalid, readOnly: a.saving,
        placeholder: "Например, где лежат компоненты…", onSubmit: a.save }),
      ui.row(row, [ui.text(invalid ? `Сократи на ${text.length - 480} симв.` : `${text.length} / 480`, { role: invalid ? "alert" : "status", size: 12, grow: 1, color: invalid ? ink : muted, tabular: true }),
        ui.button({ key: "acc-save", text: "Сохранить", disabled: invalid || a.saving || text === state.note, onPress: a.save })]),
      typeof state.suggestions === "boolean" && ui.col({ w: "full", gap: 4 }, [
        ui.row(row, [title("Подсказывать пути к файлам"),
          ui.switch({ key: "acc-suggestions", label: "Подсказывать модели пути к файлам", checked: state.suggestions !== false,
            disabled: a.saving || state.scope !== "chat", onChange: event => { if (typeof event.checked === "boolean") a.suggest(event.checked) } }),
        ]),
        detail("Для этого чата и его исполнителей со следующей задачи."),
      ]),
      toggle("optimize", "Индекс кода и сжатие повторов", state, a),
      state.optimize !== undefined && detail(!state.suggestions ? "Для индекса кода включи подсказки путей." : state.optimize ? `Объявлений в открытых файлах чата: ${state.symbolCount ?? 0}.` : "Индекс кода и сжатие отключены."),
      !!state.pairs?.length && title("Совместные изменения"),
      !!state.pairs?.length && paths(state.pairs.map(pair => pair.join("  ·  "))),
      rule(), title("Файлы после исправлений"), state.repairs.length ? paths(state.repairs) : detail("Здесь появятся пути после успешной перепроверки."),
      !!state.runners.length && detail(`Сохранённые команды: ${state.runners.join(", ")}`),
      !!run?.hints.length && title("Подобранные файлы задачи"), !!run?.hints.length && paths(run.hints),
      (!!state.note || state.repairs.length > 0 || state.runners.length > 0 || !!state.history?.length || !!state.symbolCount || !!state.pairs?.length) && ui.row(row, [
        ui.button({ key: "acc-forget", size: "small", variant: "outline", text: a.confirming ? "Удалить всю память" : "Очистить память", disabled: a.saving, onPress: a.forget }),
        a.confirming && ui.button({ key: "acc-cancel", size: "small", variant: "ghost", text: "Отмена", onPress: () => a.page(true) }),
      ]),
    ]) : ui.col({ w: "full", gap: 11 }, [
      run && checks(run, a.error || !state.monitoring),
      !state.indexing && detail(run ? "Индекс недоступен. Проверь разрешения на чтение проекта." : "Индекс и время появятся после первой задачи в Build или AutoPilot."),
      state.indexing && !run?.manual && !run?.checks.length && detail(state.commands.length ? `В проекте доступны: ${state.commands.join(", ")}.` : "Команды проверки в корне проекта не найдены."),
      run && rule(),
      ui.row(row, [title(state.sessionID ? "Режим этого чата" : "Режим нового чата"),
        state.indexing && ui.text(`Файлов: ${state.count}${state.partial ? "+" : ""}`, { size: 12, color: muted, tabular: true })]),
      ui.row({ ...row, pad: 3, gap: 3, fill: "surface-2", radius: 9 }, (["fast", "balanced", "maximum"] as const).map(mode => {
        const selected = state.mode === mode, disabled = a.saving || state.scope !== "chat"
        const press = view.Handler(() => { if (!selected && !disabled) a.select(mode) })
        return ui.frame({ key: "acc-" + mode, role: "button", label: modes[mode] + (selected ? ", выбран" : ""), help: help[mode],
          center: true, h: 31, grow: 1, w: 0, radius: 7, disabled, focusable: true, keys: ["Enter", "Space"], onKey: press, onPress: press,
          fill: selected ? ink : undefined, hover: selected ? ink : "surface-hover" }, [
          ui.text(modes[mode], { color: selected ? "bg-base" : muted, size: 12, weight: "medium" }),
        ])
      })),
      run?.active && run.mode !== state.mode && detail(`Сейчас действует ${modes[run.mode]}. ${modes[state.mode]} применится со следующей задачи к этому чату и его команде Swarm.`),
      detail(help[state.mode]), state.partial && state.indexing && detail("Часть файлов недоступна или достигнут лимит индекса."),
      toggle("quiet", "Тихий режим в этом чате", state, a),
      state.quiet !== undefined && detail(state.quiet || run?.active && run.pressure
        ? `${!state.quiet && run?.pressure ? reasons[run.pressure] + ". " : ""}Сейчас лимит Swarm — 1 исполнитель. Начатые задания продолжаются. Модель получает просьбу запускать проверки по очереди.`
        : "При высокой нагрузке или сообщении об игре лимит Swarm снижается до 1 исполнителя."),
      run && rule(), run && timing(run, width), run && discovery(run),
      !!state.history?.length && rule(), !!state.history?.length && comparison(state.history),
    ])),
  ])
}
