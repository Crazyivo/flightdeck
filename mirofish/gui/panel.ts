import ui from "@opencode/ui"

type Stance = "yes" | "maybe" | "no"
export type Filter = "all" | Stance
const positions: Stance[] = ["yes", "maybe", "no"]
const labels = { yes: "За", maybe: "Сомневаются", no: "Против" }
type Person = {
  id: number; name: string; bio: string; stance: Stance; content: string; check: string
  reply: number; parent: string; replies?: number
}
export type Review = {
  id: string; idea: string; model: string; count: number; done: number; active: number; calls: number
  stage: "running" | "simulating" | "done" | "failed" | "stopped"; error: string; engine: string
  totals: Record<Stance, number>; rows: Person[]; filter: Filter; page: number; pages: number
}
export type State = {
  editor: Editor; count: number; mode: "form" | "feed" | "delete"; loaded: boolean; pending: boolean
  review?: Review; message: string; offline: boolean; refresh: boolean
}
type Actions = {
  model: string; update(): void; fetch(page: number, filter: Filter): void; submit(): void; stop(): void
  resume(): void; clear(): void; copy(text: string): void
}
export const active = (r?: Review) => r?.stage === "running" || r?.stage === "simulating"
const row = { w: "full", gap: 8, align: "center", wrap: true } as const
const rule = () => ui.box({ w: "full", h: 1, fill: "border-weak" })
const note = (text: string) => ui.text(text, { w: "full", size: 12, lineHeight: 18, wrap: true, color: "text-base" })
const title = (text: string) => ui.text(text, { grow: 1, minW: 0, size: 16, weight: "semibold", color: "text-strong", wrap: true, role: "heading" })
const requests = (n: number) => `${n} ${n % 10 === 1 && n !== 11 ? "запрос" : n % 10 >= 2 && n % 10 <= 4 && (n < 10 || n > 20) ? "запроса" : "запросов"}`

export function panel(view: View, props: PanelProps, s: State, a: Actions) {
  const r = s.review, narrow = props.width < 385, pad = narrow ? 12 : 18
  const width = Math.max(150, Math.min(730, Math.floor(props.width)) - pad * 2)
  const colors: Color[] = view.dark ? ["#F1F1F1", "#AAAAAA", "#676767"] : ["#222222", "#808080", "#C1C1C1"]
  const button = (key: string, text: string, onPress: () => void, primary = false, disabled = false) =>
    ui.button({ key: `mf-${key}`, text, size: "small", variant: primary ? "contrast" : "outline", disabled: disabled || s.pending, onPress })
  const mode = (value: State["mode"]) => { s.mode = value; a.update() }
  const select = (n: number) => { s.count = n; a.update() }
  const sync = () => a.fetch(r?.page || 0, r?.filter || "all")
  const form = () => {
    const length = s.editor.Text().length, invalid = length > 12000
    const count = s.count, calls = count / 25
    return ui.col({ w: "full", gap: 14 }, [
      ui.row(row, [title("Проверка идеи"), !!r && button("back", "К мнениям", () => mode("feed"))]),
      ui.col({ w: "full", gap: 6 }, [
        note("Что ты делаешь, для кого и в чём сомневаешься?"),
        ui.field({ key: "mf-idea", w: "full", h: Math.max(112, Math.min(210, props.height * .23)), editor: s.editor,
          label: "Материал для проверки", multiline: true, invalid, readOnly: s.pending,
          placeholder: "Вставь описание, фрагмент проекта или ответ из чата…" }),
        ui.text(`${length} / 12 000`, { w: "full", size: 12, textAlign: "end", color: "text-base", tabular: true }),
        invalid && note("Сократи текст до 12 000 символов."),
      ]),
      ui.col({ w: "full", gap: 9 }, [
        ui.row(row, [ui.text("Участники", { grow: 1, size: 14, weight: "medium", color: "text-strong" }),
          ui.iconButton({ key: "mf-less", icon: "minus", label: "Убрать 25 участников", variant: "ghost", size: "small", disabled: count <= 25 || s.pending, onPress: () => select(count - 25) }),
          ui.text(String(count), { size: 15, weight: "semibold", tabular: true, w: 42, textAlign: "center" }),
          ui.iconButton({ key: "mf-more", icon: "plus", label: "Добавить 25 участников", variant: "ghost", size: "small", disabled: count >= 1000 || s.pending, onPress: () => select(count + 25) })]),
        ui.row({ ...row, gap: 5 }, [25, 100, 250, 500, 1000].map(n => button(String(n), String(n), () => select(n), count === n))),
        note(calls === 1 ? "Все 25 мнений придут в одном ответе модели." : `По 25 человек за запрос. Параллельно: ${Math.min(calls, 8)}.`),
      ]),
      rule(),
      ui.col({ w: "full", gap: 8 }, [
        note(a.model ? `Модель чата: ${a.model}` : "Сначала выбери модель в чате."),
        ui.button({ key: "mf-start", text: s.pending ? "Запускаю…" : `Проверить · ${requests(calls)}`, w: "full", variant: "contrast",
          disabled: invalid || !s.editor.Text().trim() || !a.model || s.pending || !s.loaded || s.offline || active(r), onPress: a.submit }),
        !!r && note("После запуска новая проверка заменит прошлую в этом чате."),
        note("Модель получит только текст из поля. Последняя проверка хранится локально в OpenCode. Не вставляй ключи и личные данные."),
        note("В одной группе мнения могут быть похожи. Это симуляция, её нельзя считать опросом людей."),
      ]),
    ])
  }
  const person = (p: Person) => {
    const stance = p.stance === "maybe" ? "Сомневаюсь" : labels[p.stance]
    const copy = () => a.copy(`${p.name} · ${p.bio}\n${stance}: ${p.content}\nЧто проверить: ${p.check}`)
    return ui.col({ key: `mf-person-${p.id}`, w: "full", gap: 7 }, [
      rule(),
      ui.col({ w: "full", pl: p.reply ? 16 : 0, gap: 5, py: 6 }, [
        !!p.reply && note(`Ответ на сообщение №${p.reply} · ${p.parent}`),
        ui.row({ w: "full", align: "center", gap: 7 }, [
          ui.text(`${p.name}  №${p.id}`, { grow: 1, minW: 0, size: 14, weight: "semibold", color: "text-strong", wrap: true }),
          ui.text(stance, { size: 12, weight: "medium", color: "text-base" }),
          ui.iconButton({ key: `mf-copy-${p.id}`, icon: "copy", size: "small", variant: "ghost", label: `Скопировать мнение №${p.id}`, onPress: copy }),
        ]),
        note(p.bio),
        ui.text(p.content, { w: "full", size: 14, lineHeight: 21, wrap: true, selectable: true, color: "text-strong" }),
        ui.text(`Что проверить: ${p.check}`, { w: "full", size: 13, lineHeight: 19, wrap: true, selectable: true, color: "text-base" }),
        !!p.replies && note(`Ответов: ${p.replies}`),
      ]),
    ])
  }
  function feed(review: Review) {
    const { stage, done, count, calls, totals, filter, page, pages, rows, engine } = review
    const live = active(review), missing = (count - done) / 25
    const status = { running: `Собираю мнения… В работе: ${review.active}`, simulating: "MiroFish собирает обсуждение…",
      done: "Проверка завершена", failed: "Проверка прервана", stopped: "Остановлено" }[stage]
    const switchTo = (key: Filter) => a.fetch(0, key)
    const pager = (id: string) => ui.row({ ...row, justify: "center" }, [
      ui.iconButton({ key: "mf-prev-" + id, icon: "chevron-left", label: "Предыдущая страница", variant: "ghost", disabled: !page, onPress: () => a.fetch(page - 1, filter) }),
      ui.text(`${page + 1} / ${pages}`, { size: 12, tabular: true }),
      ui.iconButton({ key: "mf-next-" + id, icon: "chevron-right", label: "Следующая страница", variant: "ghost", disabled: page >= pages - 1, onPress: () => a.fetch(page + 1, filter) }),
    ])
    return ui.col({ w: "full", gap: 12 }, [
      ui.row(row, [title(`${done} из ${count}`), live ? button("stop", "Остановить", a.stop) : button("new", "Новая проверка", () => mode("form"))]),
      ui.text(review.idea.length > 200 ? review.idea.slice(0, 198) + "…" : review.idea, { w: "full", size: 14, wrap: true, lineHeight: 20, selectable: true }),
      ui.col({ w: "full", gap: 5, role: "status" }, [note(status), note(`${review.model} · ${requests(calls)}${engine ? " · " + engine : ""}`),
        live && note("Можно закрыть панель. Проверка продолжится в этом чате."),
        !!review.error && note(review.error),
      ]),
      !live && stage !== "done" && button("resume", missing ? `Продолжить · ${requests(missing)}` : "Собрать ленту без запросов", a.resume),
      done > 0 && ui.col({ w: "full", gap: 10 }, [
        ui.row({ w: "full", gap: 0 }, positions.map((k, i) => ui.box({ w: width * totals[k] / done, h: 7, fill: colors[i] }))),
        ui.row({ w: "full", gap: 5 }, positions.map((k, i) => ui.col({ grow: 1, minW: 0, gap: 4 }, [
          ui.row({ align: "center", gap: 6 }, [ui.box({ w: 8, h: 8, radius: 4, fill: colors[i] }),
            ui.text(`${Math.round(totals[k] * 100 / done)}%`, { size: 18, tabular: true, weight: "semibold", color: "text-strong" })]),
          ui.text(`${labels[k]} · ${totals[k]}`, { w: "full", size: 12, wrap: true, color: "text-base" }),
        ]))),
        note("Доли среди полученных виртуальных мнений. Реальная аудитория может ответить иначе."),
        ui.row({ ...row, gap: 5 }, [button("all", "Все", () => switchTo("all"), filter === "all"),
          ...positions.map(k => button(k, labels[k], () => switchTo(k), filter === k))]),
        pages > 1 && pager("top"),
        !rows.length && note("Пока нет мнений с такой позицией."), ...rows.map(person),
        pages > 1 && pager("bottom"),
      ]),
      rule(),
      ui.row(row, [button("refresh", "Обновить", sync), !live && button("delete", "Удалить проверку", () => mode("delete"))]),
    ])
  }
  const confirm = () => ui.col({ w: "full", gap: 12 }, [ui.row(row, [title("Удалить проверку?")]),
    note("Текст и мнения исчезнут из панели этого чата. Восстановить их будет нельзя."),
    ui.row(row, [button("cancel", "Отмена", () => mode("feed")), button("clear", "Удалить", a.clear)])])
  return ui.col({ w: "full", h: "full", align: "center" }, [
    ui.col({ key: `${s.mode}-${r?.id}-${r?.filter}-${r?.page}`, w: "full", maxW: 730, grow: 1, minH: 0, scrollY: true, px: pad, py: 18, gap: 12 }, [
      !!s.message && ui.col({ w: "full", role: "alert", gap: 8 }, [note(s.message), button("retry", "Обновить", sync)]),
      !s.loaded ? !s.message && note("Открываю проверку…") : !r || s.mode === "form" ? form() : s.mode === "delete" ? confirm() : feed(r),
    ]),
  ])
}
