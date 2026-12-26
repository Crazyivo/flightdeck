import ui from "@opencode/ui"

type Note = { id: string; text: string; by: "agent" | "user"; time: number }
export type State = {
  sessionID: string; revision: number; error?: string; space: string; auto: boolean
  spaces: { id: string; name: string; count: number }[]; notes: Note[]
}
export type Page = "list" | "spaces" | "create" | "add" | "edit" | "delete" | "remove"
export type Fields = { op: string; text?: string; space?: string; id?: string; auto?: boolean }
type Actions = {
  page: Page; note: string; editor: Editor; directory: string; error: string; pending: boolean; stale: boolean
  close(): void; refresh(): void; change(fields: Fields): void; navigate(page: Page, key?: string): void
}
const ink = "text-strong", muted = "text-base"
const row = { w: "full", align: "center", gap: 8 } as const
const detail = (text: string) => ui.text(text, { size: 12, color: muted, lineHeight: 18, w: "full", wrap: true })
const heading = (text: string) => ui.text(text, { role: "heading", color: ink, size: 14, weight: "semibold", minW: 0, grow: 1, wrap: true })
const rule = () => ui.box({ w: "full", h: 1, fill: "border-weak" })

export function launcher(view: View, active: boolean, open: () => void) {
  const press = view.Handler(open), color = active ? "text-chrome" : "text-muted"
  return ui.col({ w: "full" }, [ui.frame({ key: "cx-open", role: "button", label: "Cortex", help: "Память подпроекта для этого чата",
    w: "full", h: 28, radius: 6, px: 8, align: "center", direction: "row", gap: 8, focusable: true, cursor: "pointer",
    fill: active ? "surface-selected" : undefined, hover: "surface-hover", press: "surface-press", onPress: press, keys: ["Enter", "Space"], onKey: press }, [
    ui.canvas({ w: 16, h: 16, viewBox: [18, 18], shapes: [
      { kind: "path", d: "M2 5.6 9 2l7 3.6L9 9.2zM2 9l7 3.6L16 9M2 12.4 9 16l7-3.6", stroke: color, strokeWidth: 1.35, cap: "round", join: "round" },
    ] }), ui.text("Cortex", { color, size: 13, weight: active ? "medium" : "regular" }),
  ])])
}

export function panel(view: View, state: State | undefined, a: Actions) {
  const { page, pending, editor, navigate, change } = a, active = state?.spaces.find(s => s.id === state.space)
  const button = (key: string, text: string, onPress: () => void, primary = false, disabled = false) =>
    ui.button({ key: "cx-" + key, text, size: "small", variant: primary ? "contrast" : "outline", disabled: disabled || pending, onPress })
  const cancel = () => button("cancel", "Отмена", () => navigate("list"))
  function content(s: State) {
    const space = s.space, note = s.notes.find(n => n.id === a.note)
    if (["create", "edit", "add"].includes(page)) {
      const create = page === "create", text = editor.Text(), max = create ? 48 : 280
      const label = create ? "Название подпроекта" : page === "add" ? "Новое решение" : "Изменить решение"
      const invalid = text.length > max || !text.trim() || text === note?.text || a.stale
      const save = () => { if (!invalid && !pending) change({ op: page, text, space, id: note?.id }) }
      return ui.col({ w: "full", gap: 12 }, [
        ui.row(row, [heading(label)]),
        detail(create ? "Например, «Keephit Сайт» и «Keephit Бот» могут хранить разные решения в одной папке." : `Подпроект: ${active?.name}. Изменения увидят другие чаты этого подпроекта.`),
        ui.field({ key: "cx-input", label, editor, w: "full", h: create ? 36 : 106, multiline: !create, readOnly: pending,
          invalid: text.length > max, placeholder: create ? "Например, Keephit Сайт…" : "Например, цены храним в копейках…", onSubmit: save }),
        ui.row(row, [ui.text(`${text.length} / ${max}`, { size: 12, color: muted, tabular: true, grow: 1, role: "status" }), cancel(),
          button("save", create ? "Создать и выбрать" : "Сохранить", save, true, invalid)]),
        detail(create ? "Выбор включит автозапись и передачу решений модели в этом чате." : "Модель получит текст записи. Не добавляй ключи, пароли и личные данные."),
      ])
    }
    if (page === "delete" || page === "remove") return ui.col({ w: "full", gap: 12 }, [
      ui.row(row, [heading(page === "delete" ? "Удалить решение во всех чатах подпроекта?" : "Удалить пустой подпроект?")]),
      detail(note?.text ?? active?.name ?? ""), detail("Удаление нельзя отменить. Прошлые сообщения чатов сохранятся."),
      ui.row({ ...row, justify: "end" }, [cancel(), button("confirm", "Удалить", () => change({ op: page, id: note?.id, space }), true, a.stale)]),
    ])
    if (!active || page === "spaces") return ui.col({ w: "full", gap: 12, minH: 0, shrink: true }, [
      ui.row(row, [heading("Подпроект этого чата"), active && button("back", "Назад", () => navigate("list"))]),
      detail("Выбери подпроект. Build и AutoPilot получат его решения со следующей задачи и смогут сохранять новые автоматически."),
      active && detail("История чата останется прежней. Для другой темы лучше открыть новый чат."),
      !s.sessionID && detail("Откроется новый чат. Текст и вложения останутся в исходном черновике."),
      s.spaces.length > 0 && ui.col({ key: "cx-spaces", w: "full", scrollY: true, maxH: 290, minH: 0, shrink: true, gap: 4 }, s.spaces.map(item =>
        ui.row({ ...row, py: 6 }, [ui.text(item.name, { grow: 1, minW: 0, color: ink, size: 13, wrap: true }),
          ui.text(`${item.count} / 32`, { tabular: true, color: muted, size: 12 }),
          item.id === space ? ui.text("Выбран", { color: ink, weight: "medium", size: 12 }) :
            button("pick-" + item.id, "Выбрать", () => change({ op: "select", space: item.id })),
        ]))),
      ui.row({ ...row, wrap: true }, [button("create", "Создать подпроект", () => navigate("create"), !s.spaces.length, s.spaces.length >= 20),
        active && button("detach", "Отключить в чате", () => change({ op: "detach" }))]),
    ])
    return ui.col({ w: "full", gap: 12, minH: 0, shrink: true }, [
      ui.row(row, [heading(active.name), button("spaces", "Сменить", () => navigate("spaces")),
        button("detach", "Отключить", () => change({ op: "detach" }))]),
      ui.row(row, [ui.text("Автозапись в этом чате", { size: 13, color: ink, grow: 1, minW: 0, wrap: true }),
        ui.switch({ key: "cx-auto", label: "Автозапись в этом чате", checked: s.auto, disabled: pending,
          onChange: e => { if (typeof e.checked === "boolean") change({ op: "auto", auto: e.checked, space }) } })]),
      detail(s.auto ? "Агент может добавлять до трёх решений за задачу. Модель видит до шести записей подпроекта." : "Модель видит до шести записей. Добавлять новые можно вручную."),
      rule(), ui.row(row, [heading(`Решения · ${s.notes.length} / 32`), button("add", "Добавить", () => navigate("add"), true, s.notes.length >= 32)]),
      !s.notes.length ? ui.col({ w: "full", gap: 12 }, [detail("Здесь появятся решения по подпроекту. Первое можно добавить вручную."),
        ui.row(row, [button("remove", "Удалить пустой подпроект", () => navigate("remove"))])]) :
        ui.col({ key: "cx-notes", w: "full", scrollY: true, maxH: 330, minH: 0, shrink: true, gap: 11 }, s.notes.map((n, i) =>
          ui.col({ w: "full", gap: 7 }, [i > 0 && rule(),
            ui.text(n.text, { w: "full", color: ink, wrap: true, selectable: true, size: 13, lineHeight: 19 }),
            ui.row(row, [ui.text(n.by === "agent" ? "Агент" : "Вручную", { grow: 1, minW: 0, size: 12, color: muted }),
              button("edit-" + i, "Изменить", () => navigate("edit", n.id)), button("delete-" + i, "Удалить", () => navigate("delete", n.id))]),
          ]))),
    ])
  }
  return ui.col({ w: "full", minH: 0, shrink: true, gap: 14, pad: 20 }, [
    ui.row(row, [ui.text("Cortex", { size: 18, weight: "semibold", color: ink, role: "heading" }),
      ui.text(a.directory.split(/[\\/]/).filter(Boolean).slice(-1)[0] || a.directory, { grow: 1, minW: 0, truncate: true, help: a.directory, color: muted, size: 12 }),
      (page === "list" || !!a.error || a.stale) && button("refresh", "Обновить", a.refresh),
      ui.button({ key: "cx-close", label: "Закрыть Cortex", variant: "ghost", icon: "close", size: "small", onPress: view.Handler(a.close) })]),
    rule(), state && content(state),
    pending && ui.text("Обновляю память…", { role: "status", size: 12, color: muted }),
    (!!a.error || a.stale) && ui.text(a.error || "Память изменилась в другом чате. Скопируй несохранённый текст перед обновлением списка.", { role: "alert", color: ink, size: 13, w: "full", wrap: true }),
  ])
}
