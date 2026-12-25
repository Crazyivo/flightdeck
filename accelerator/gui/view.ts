import ui from "@opencode/ui"

export type Mode = "fast" | "balanced" | "maximum"
type Status = "pending" | "failed" | "passed"
type Run = {
  mode: Mode; active: boolean; elapsed: number; times: { model: number; tools: number; wait: number; repair: number }
  fixes: number; hints: string[]; outcome: string; manual: boolean; complete: boolean
  checks: { name: string; status: Status }[]; review: "" | Status
  reads?: number; searches?: number; firstReadMs?: number; hintHits?: number; hintCount?: number
}
export type State = {
  sessionID: string; mode: Mode; note: string; repairs: string[]; runners: string[]; count: number; partial: boolean
  commands: string[]; run?: Run; storageError: boolean; monitoring: boolean; indexing: boolean; suggestions?: boolean
}
type Actions = {
  editor: Editor; memory: boolean; confirming: boolean; saving: boolean; error: boolean
  page: (memory: boolean) => void; select: (mode: Mode) => void; save: () => void; forget: () => void; refresh: () => void
  suggest: (enabled: boolean) => void
}
const modes = { fast: "Fast", balanced: "Balanced", maximum: "Maximum" }
const help = {
  fast: "Одна основная проверка. Swarm запускает по одному исполнителю.",
  balanced: "Тесты, типы и сборка, если доступны. До 3 исполнителей одновременно.",
  maximum: "Все проверки, включая линтер. С включённым Swarm — до 6 исполнителей одновременно и отдельное ревью.",
}
const ink = "text-strong", muted = "text-base"
const row = { w: "full", align: "center", gap: 8 } as const
const title = (s: string) => ui.text(s, { color: ink, size: 13, weight: "medium", grow: 1, minW: 0, truncate: true })
const detail = (s: string) => ui.text(s, { w: "full", color: muted, size: 12, lineHeight: 17, wrap: true })
const rule = () => ui.box({ w: "full", h: 1, fill: "border-weak" })
const time = (ms: number) => ms < 1000 ? `${Math.round(ms)} мс` : ms < 60000 ? `${String(Math.round(ms / 100) / 10).replace(".", ",")} с` : `${Math.floor(ms / 60000)} мин ${Math.floor(ms / 1000) % 60} с`

export function gauge(size: number) {
  return ui.canvas({ w: size, h: size, viewBox: [24, 24], shapes: [
    { kind: "path", d: "M4 18a10 10 0 1 1 16 0 M6 11l1.6.4 M12 6.6V8 M17.6 8.6l-5.6 7", stroke: ink, strokeWidth: 1.7, cap: "round" },
    { kind: "circle", center: [12, 15.6], radius: 1.8, fill: ink },
  ] })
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
    ui.row(row, [gauge(21), ui.text("Accelerator", { size: 16, color: ink, role: "heading", weight: "semibold", grow: 1, minW: 0 }),
      ui.button({ key: "acc-memory", text: a.memory ? "К задаче" : "Память", variant: "ghost", size: "small", onPress: () => a.page(!a.memory) }),
      ui.button({ key: "acc-reload", label: "Обновить индекс", help: "Обновить индекс", icon: "refresh", variant: "ghost", size: "small", disabled: a.saving, onPress: a.refresh }),
    ]),
    a.error && ui.text("Сервер не ответил. Данные могли устареть. Обнови индекс.", { role: "alert", w: "full", wrap: true, color: ink, size: 12 }),
    !state && !a.error && detail("Читаю структуру проекта…"),
    state?.storageError && detail("Не удалось сохранить память. Проверь доступ к хранилищу OpenCode."),
    state && !state.monitoring && detail("События сервера недоступны. Время задачи может быть неточным."),
    state && (a.memory ? ui.col({ w: "full", gap: 10 }, [
      title("Заметка для этого проекта"),
      detail("Заметка доступна модели и исполнителям. Не добавляй пароли и ключи."),
      ui.field({ key: "acc-note", w: "full", h: 84, editor: a.editor, label: "Заметка о проекте", multiline: true, invalid, readOnly: a.saving,
        placeholder: "Например, где лежат компоненты…", onSubmit: a.save }),
      ui.row(row, [ui.text(`${text.length} / 480`, { size: 12, grow: 1, color: muted, tabular: true }),
        ui.button({ key: "acc-save", text: "Сохранить", disabled: invalid || a.saving || text === state.note, onPress: a.save })]),
      typeof state.suggestions === "boolean" && ui.col({ w: "full", gap: 4 }, [
        ui.row(row, [title("Подсказывать пути к файлам"),
          ui.switch({ key: "acc-suggestions", label: "Подсказывать модели пути к файлам", checked: state.suggestions !== false,
            disabled: a.saving, onChange: event => { if (typeof event.checked === "boolean") a.suggest(event.checked) } }),
        ]),
        detail("Для модели и исполнителей со следующей задачи."),
      ]),
      rule(), title("Файлы после исправлений"), state.repairs.length ? paths(state.repairs) : detail("Здесь появятся пути после успешной перепроверки."),
      !!state.runners.length && detail(`Сохранённые команды: ${state.runners.join(", ")}`),
      !!run?.hints.length && title("Подобранные файлы задачи"), !!run?.hints.length && paths(run.hints),
      (state.note || state.repairs.length > 0 || state.runners.length > 0) && ui.row(row, [
        ui.button({ key: "acc-forget", size: "small", variant: "outline", text: a.confirming ? "Удалить всю память" : "Очистить память", disabled: a.saving, onPress: a.forget }),
        a.confirming && ui.button({ key: "acc-cancel", size: "small", variant: "ghost", text: "Отмена", onPress: () => a.page(true) }),
      ]),
    ]) : ui.col({ w: "full", gap: 11 }, [
      run && checks(run, a.error || !state.monitoring),
      !state.indexing && detail(run ? "Индекс недоступен. Проверь разрешения на чтение проекта." : "Индекс и время появятся после первой задачи в Build или AutoPilot."),
      state.indexing && !run?.manual && !run?.checks.length && detail(state.commands.length ? `В проекте доступны: ${state.commands.join(", ")}.` : "Команды проверки в корне проекта не найдены."),
      run && rule(),
      ui.row(row, [title(run?.active ? "Режим следующей задачи" : "Режим проекта"),
        state.indexing && ui.text(`Файлов: ${state.count}${state.partial ? "+" : ""}`, { size: 12, color: muted, tabular: true })]),
      ui.row({ ...row, pad: 3, gap: 3, fill: "surface-2", radius: 9 }, (["fast", "balanced", "maximum"] as const).map(mode => {
        const selected = state.mode === mode, press = view.Handler(() => { if (!selected && !a.saving) a.select(mode) })
        return ui.frame({ key: "acc-" + mode, role: "button", label: modes[mode] + (selected ? ", выбран" : ""), help: help[mode],
          center: true, h: 31, grow: 1, w: 0, radius: 7, disabled: a.saving, focusable: true, keys: ["Enter", "Space"], onKey: press, onPress: press,
          fill: selected ? ink : undefined, hover: selected ? ink : "surface-hover" }, [
          ui.text(modes[mode], { color: selected ? "bg-base" : muted, size: 12, weight: "medium" }),
        ])
      })),
      detail(help[state.mode]), state.partial && state.indexing && detail("Часть файлов недоступна или достигнут лимит индекса."),
      run && rule(), run && timing(run, width), run && discovery(run),
    ])),
  ])
}
