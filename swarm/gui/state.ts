export type Person = {
  name: string; role: string; focus: string; brief: string; after: string[]; files: string[]
  state: "waiting" | "working" | "done" | "stopped" | "error"; sessionID?: string; activity?: string
}
export type Post = { from: string; to: string[]; text: string; deferred?: string[]; kind: "brief" | "message" | "notice" | "handoff" | "result" | "error" }
export type Board = {
  enabled: boolean; title: string; phase: "ready" | "planning" | "running" | "done" | "stopped" | "error"
  people: Person[]; posts: Post[]; version: number; error?: string; followUpsLeft?: number; merged?: number; parallel?: number
}

export function empty(enabled = false): Board {
  return { enabled, title: "", phase: "ready", people: [], posts: [], version: 0 }
}

export const labels = { waiting: "Ожидает", working: "В работе", done: "Готово", stopped: "Остановлен", error: "Ошибка" }

// OpenCode Desktop's offline fixture, only for --snap. Never used on a live server.
export function fixture(): Board {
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
  return { enabled: true, title: "Плавная прокрутка чата", phase: "running", people, posts, version: 1 }
}
