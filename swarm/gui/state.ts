export type Person = {
  name: string; role: string; focus: string; brief: string; after: string[]; files: string[]
  state: "waiting" | "working" | "done" | "stopped" | "error"; sessionID?: string; activity?: string
  queuedAt?: number; startedAt?: number; endedAt?: number; firstTokenAt?: number
  turns?: number; tokens?: number; assignmentTurn?: number; reviewer?: boolean
  effort?: string; effortReason?: string; nextEffort?: string; waiting?: string; instructions?: string; criteria?: string
  helping?: string; checkFor?: string; council?: boolean
  recovery?: { attempt: number; limit: number; reason: string; stopping: boolean }
}
export type Assignment = {
  kind: "add" | "expand" | "reassign" | "review"; at: number; names: string[]; reason?: string
  transferFrom?: string[]; tasks?: { name: string; focus: string }[]
}
export type Post = { from: string; to: string[]; text: string; deferred?: string[]; kind: "brief" | "message" | "notice" | "handoff" | "result" | "error" }
export type Board = {
  enabled: boolean; title: string; phase: "ready" | "planning" | "running" | "done" | "stopped" | "error" | "paused"
  progress?: { completed: number; total: number }; storageError?: boolean; restored?: boolean
  facts?: { from: string; text: string }[]; budget?: { reserve: number; tokens: number; steps: number; restricted: boolean }
  requirements?: { text: string; status: "pending" | "passed" | "failed" | "blocked"; evidence?: string }[]
  people: Person[]; posts: Post[]; version: number; error?: string; followUpsLeft?: number; merged?: number; parallel?: number
  slots?: { used: number; limit: number; available: number; running: number; free: number; reserved: boolean }
  peak?: number; assignments?: Assignment[]; reviewPending?: boolean; reviewerID?: string
  review?: "" | "waiting" | "working" | "approved" | "changes" | "error" | "stopped"
}

export function empty(enabled = false): Board {
  return { enabled, title: "", phase: "ready", people: [], posts: [], version: 0 }
}

export const labels = { waiting: "Ожидает", working: "В работе", done: "Готово", stopped: "Остановлен", error: "Ошибка" }
export const acceptsNote = (p: Person) => !p.council && p.state !== "stopped" && p.state !== "error"

// The server counts a turn at start, not when the worker enters the queue.
export function workerStatus(b: Board, p: Person) {
  const waiting = p.state === "waiting", active = p.state === "working"
  if (p.recovery && (waiting || active)) {
    const { attempt, limit, stopping } = p.recovery
    const stage = stopping ? "Ждёт остановки прошлой сессии" : waiting ? "В очереди" : p.activity || "Продолжает работу"
    return { short: `Повтор ${attempt}`, text: `Автоповтор ${attempt}/${limit} · ${stage}` }
  }
  const missing = waiting ? p.after.filter(id => !b.people.some(n => n.name === id && n.state === "done")) : []
  const turn = (p.turns ?? 0) + (waiting ? 1 : 0)
  const queue = missing.length ? `Ждёт: ${missing.map(n => "@" + n).join(", ")}` : "В очереди"
  if (waiting && b.phase === "paused") return { short: "На паузе", text: "На паузе" }
  const status = waiting ? (p.waiting && !p.waiting.startsWith("Ждёт:") ? `В очереди · ${p.waiting}` : p.waiting || queue) : active && p.activity ? p.activity : labels[p.state]
  const short = missing.length ? `Ждёт ${missing.length}` : waiting ? "В очереди" : status
  if (turn <= 1 || (!waiting && !active)) return { short, text: status }
  const assigned = p.assignmentTurn === turn
  return { short: waiting ? short : assigned ? "Новое" : "Повтор", text: `${assigned ? "Новое задание" : "Повторный запуск"} · ${status}` }
}

export function reviewStatus(b: Board) {
  if (b.phase === "paused" && (b.reviewPending || b.review === "waiting" || b.review === "working")) return "на паузе"
  if (b.reviewPending) {
    if (b.phase !== "running" && b.phase !== "planning") return "не запущен"
    return b.slots?.reserved ? "отложенный запуск · 1 место в резерве" : "отложенный запуск"
  }
  return b.review ? { waiting: "в очереди", working: "проверяет", approved: "одобрил", changes: "нужны правки",
    error: "ошибка проверки", stopped: "остановлен" }[b.review] : undefined
}

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60)
  return minutes ? `${minutes} мин ${seconds % 60} с` : `${seconds} с`
}

// Times belong to the latest run; token and turn counters span all assignments.
export function metrics(p: Person, now: number) {
  const rows: string[] = []
  const { queuedAt, startedAt, firstTokenAt, endedAt } = p
  const end = endedAt ?? (p.state === "working" || p.state === "waiting" ? now : undefined)
  const start = p.state === "waiting" && endedAt == null ? undefined : startedAt
  const stopWaiting = start ?? end
  if (queuedAt != null && stopWaiting != null) rows.push(`Ожидание: ${elapsed(stopWaiting - queuedAt)}`)
  if (start != null && end != null) rows.push(`Работа: ${elapsed(end - start)}`)
  if (start != null && firstTokenAt != null && firstTokenAt >= start) {
    const ms = firstTokenAt - start
    rows.push(`Первый токен: ${ms < 1000 ? ms + " мс" : elapsed(ms)}`)
  }
  if (p.turns != null) rows.push(`Запусков: ${p.turns}`)
  if (p.tokens != null) rows.push(`Токенов всего: ${p.tokens}`)
  return rows
}

// The colon keeps the dependency view outside the worker address namespace.
export const tabs = { map: "Карта", "map:links": "Связи", board: "Доска" }
export type Tab = keyof typeof tabs
export const isTab = (page: string): page is Tab => Object.hasOwn(tabs, page)

// OpenCode Desktop's offline fixture, only for --snap. Never used on a live server.
export function fixture(now?: number): Board {
  function member(name: string, role: string, focus: string, brief: string, state: Person["state"], ...after: string[]): Person {
    return { name, role, focus, brief, state, after, files: [] }
  }
  const people = [
    member("profile", "Аналитик", "Профиль", "Найди причину задержки при прокрутке длинного чата.", "done"),
    member("layout", "Архитектор", "Разметка", "Проверь, как измеряется высота строк.", "done"),
    member("list", "Разработчик", "Список", "Ограничь отрисовку видимой областью.", "working", "profile"),
    member("cache", "Разработчик", "Кэш", "Сохрани измеренные высоты сообщений между кадрами.", "working", "profile", "layout"),
    member("scroll", "Разработчик", "Прокрутка", "Сохрани позицию при изменении высоты строк.", "working", "layout"),
    member("speed", "Тестировщик", "Скорость", "Сравни время кадра при быстрой прокрутке.", "waiting", "list", "cache"),
    member("ui", "Тестировщик", "Интерфейс", "Проверь положение текста при загрузке изображений.", "waiting", "cache", "scroll"),
  ]
  const posts: Post[] = people.map(p => ({ from: "core", to: [p.name], text: p.brief, kind: "brief" }))
  posts.push({ from: "profile", to: ["core"], text: "При каждом скролле заново измеряются все сообщения.", kind: "result" },
    { from: "layout", to: ["core"], text: "Высота зависит от ширины окна. Учтите её при обновлении кэша.", kind: "result" },
    { from: "cache", to: ["scroll"], text: "Передам новые высоты строк до следующего кадра.", kind: "message" })
  const board: Board = { enabled: true, title: "Плавная прокрутка чата", phase: "running", people, posts, version: 1 }
  if (now != null) {
    board.progress = { completed: 2, total: people.length }
    board.requirements = [{ text: "Сохранить позицию прокрутки", status: "pending" }]
    board.facts = [{ from: "layout", text: "Высота строк зависит от ширины окна." }]
    people[3].effort = "xhigh"; people[3].effortReason = "Согласовать кэш с изменением размеров окна."
    people[3].criteria = "После изменения ширины видимая строка сохраняет позицию."
    people[2].helping = "cache"
    board.parallel = 5; board.peak = 3; board.reviewPending = true
    board.slots = { used: 7, limit: 8, available: 1, running: 3, free: 2, reserved: true }
    const assignments: Assignment[] = [
      { kind: "add", at: now - 58000, names: ["profile", "layout", "list"], reason: "Найти причину задержки и ускорить отрисовку." },
      { kind: "expand", at: now - 28000, names: ["cache", "scroll", "speed", "ui"], reason: "Кэш и прокрутку можно исправить параллельно." },
    ]
    board.assignments = assignments
    people.forEach((p, i) => {
      p.queuedAt = assignments[i < 3 ? 0 : 1].at
      p.turns = p.state === "waiting" ? 0 : 1
      p.tokens = p.turns * (2072 + i * 113)
      if (!p.turns) return
      p.startedAt = p.state === "done" ? p.queuedAt : now - 21000
      p.firstTokenAt = p.startedAt + 745
      if (p.state === "done") p.endedAt = now - 25000
    })
  }
  return board
}
