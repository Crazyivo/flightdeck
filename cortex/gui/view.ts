import ui from "@opencode/ui"

type Note = { id: string; text: string; by: "agent" | "user"; time: number }
type Space = { id: string; name: string; count: number }
export type State = {
  sessionID: string; revision: number; error?: string; space: string; auto: boolean
  folder?: Space; spaces: Space[]; notes: Note[]
}
export type Page = "list" | "spaces" | "create" | "add" | "edit" | "delete" | "remove" | "history" | "amend"
export type Fields = { op: string; text?: string; space?: string; id?: string; auto?: boolean; texts?: string[] }
export type Preview = { items: string[]; count: number; more: boolean; selected: number[] }
type Actions = {
  page: Page; note: string; editor: Editor; directory: string; error: string; pending: boolean; stale: boolean
  preview?: Preview; scan(): void; select(i: number, value?: string): void
  close(): void; refresh(): void; change(fields: Fields): void; navigate(page: Page, key?: string): void
}
const ink = "text-strong", muted = "text-base"
const row = { w: "full", align: "center", gap: 8 } as const
const detail = (text: string) => ui.text(text, { size: 12, color: muted, lineHeight: 18, w: "full", wrap: true })
const heading = (text: string) => ui.text(text, { role: "heading", color: ink, size: 14, weight: "semibold", minW: 0, grow: 1, wrap: true })
const rule = () => ui.box({ w: "full", h: 1, fill: "border-weak" })

export function launcher(view: View, active: boolean, open: () => void) {
  const press = view.Handler(open), color = active ? "text-chrome" : "text-muted"
  return ui.col({ w: "full" }, [ui.frame({ key: "cx-open", role: "button", label: "Cortex", help: "Память папки и подпроектов",
    w: "full", h: 28, radius: 6, px: 8, align: "center", direction: "row", gap: 8, focusable: true, cursor: "pointer",
    fill: active ? "surface-selected" : undefined, hover: "surface-hover", press: "surface-press", onPress: press, keys: ["Enter", "Space"], onKey: press }, [
    ui.canvas({ w: 16, h: 16, viewBox: [18, 18], shapes: [
      { kind: "path", d: "M2 5.6 9 2l7 3.6L9 9.2zM2 9l7 3.6L16 9M2 12.4 9 16l7-3.6", stroke: color, strokeWidth: 1.35, cap: "round", join: "round" },
    ] }), ui.text("Cortex", { color, size: 13, weight: active ? "medium" : "regular" }),
  ])])
}

export function panel(view: View, state: State | undefined, a: Actions) {
  const { page, pending, editor, navigate, change } = a
  const button = (key: string, text: string, onPress: () => void, primary = false, disabled = false) =>
    ui.button({ key: "cx-" + key, text, size: "small", variant: primary ? "contrast" : "outline", disabled: disabled || pending, onPress })
  const cancel = () => button("cancel", "Отмена", () => navigate(page === "amend" ? "history" : "list"))
  function content(s: State) {
    const space = s.space, note = s.notes.find(n => n.id === a.note)
    const choices = s.folder ? [s.folder, ...s.spaces] : s.spaces
    const active = choices.find(item => item.id === space), common = s.folder?.id === space, draft = !s.sessionID
    if (page === "history") {
      const p = a.preview, total = p?.selected.length ?? 0, free = 32 - s.notes.length
      const save = () => {
        if (p && total && total <= free && !a.stale && !pending) change({ op: "import", space, texts: p.selected.map(i => p.items[i]) })
      }
      return ui.col({ w: "full", minH: 0, shrink: true, gap: 12 }, [
        ui.row(row, [heading("Из истории чата"), button("back", "Назад", () => navigate("list"))]),
        detail(`До 100 твоих сообщений из завершённых задач. Проверь текст: выбранные записи увидят другие чаты и модель. Куда: ${active?.name}.`),
        p && !p.items.length && detail("Подходящих сообщений в этой памяти пока нет."),
        p && p.items.length > 0 && ui.col({ key: "cx-found", w: "full", scrollY: true, maxH: 310, minH: 0, shrink: true, gap: 10 }, [
          p.count > 0 && detail(`Возможные решения · ${p.count}`),
          ...p.items.slice(0, p.more ? p.items.length : p.count).map((text, i) => {
            const checked = p.selected.includes(i), disabled = !checked && total >= free
            return ui.col({ w: "full", gap: 7 }, [
              i === p.count && detail("Остальные сообщения"),
              ui.row(row, [ui.switch({ key: "cx-check-" + i, label: "Выбрать: " + text, checked, disabled: disabled || pending || a.stale,
                onChange: e => { if (typeof e.checked === "boolean" && checked !== e.checked) a.select(i) } }),
                ui.text(text, { grow: 1, minW: 0, size: 13, lineHeight: 19, color: ink, wrap: true, selectable: true }),
                button("amend-" + i, "Править", () => navigate("amend", String(i)), false, disabled || a.stale)]), rule(),
            ])
          }),
        ]),
        p && p.items.length > p.count && p.count > 0 && ui.row(row, [button("more", p.more ? "Скрыть остальные" : `Другие сообщения · ${p.items.length - p.count}`, () => a.select(-1))]),
        p && p.items.length > 0 && ui.row(row, [ui.text(`Выбрано ${total} из ${free} доступных`, { grow: 1, minW: 0, size: 12, color: muted, wrap: true }),
          button("import", "Сохранить выбранные", save, true, !total || a.stale)]),
      ])
    }
    if (["create", "edit", "add", "amend"].includes(page)) {
      const create = page === "create", text = editor.Text(), max = create ? 48 : 280
      const label = create ? "Название подпроекта" : page === "add" ? "Новое решение" : "Изменить решение"
      const invalid = text.length > max || !text.trim() || text === note?.text || a.stale
      const save = () => {
        if (invalid || pending) return
        if (page === "amend") a.select(Number(a.note), text.trim())
        else change({ op: page, text, space, id: note?.id })
      }
      return ui.col({ w: "full", gap: 12 }, [
        ui.row(row, [heading(label)]),
        detail(create ? "У подпроекта будут свои решения. Их увидят только чаты, в которых ты его выберешь." :
          common ? "Изменения увидят все чаты с памятью этой папки." : `Подпроект: ${active?.name}. Изменения увидят другие чаты этого подпроекта.`),
        ui.field({ key: "cx-input", label, editor, w: "full", h: create ? 36 : 106, multiline: !create, readOnly: pending,
          invalid: text.length > max, placeholder: create ? "Например, Keephit Сайт…" : "Например, цены храним в копейках…", onSubmit: save }),
        ui.row(row, [ui.text(`${text.length} / ${max}`, { size: 12, color: muted, tabular: true, grow: 1, role: "status" }), cancel(),
          button("save", create ? "Создать и выбрать" : page === "amend" ? "Выбрать" : "Сохранить", save, true, invalid)]),
        detail(create ? "Выбор включит автозапись и передачу решений модели в этом чате." : "Модель получит текст записи. Не добавляй ключи, пароли и личные данные."),
      ])
    }
    if (page === "delete" || page === "remove") return ui.col({ w: "full", gap: 12 }, [
      ui.row(row, [heading(page === "remove" ? "Удалить пустой подпроект?" : common ? "Удалить решение из памяти папки?" : "Удалить решение во всех чатах подпроекта?")]),
      detail(note?.text ?? active?.name ?? ""), detail("Удаление нельзя отменить. Прошлые сообщения чатов сохранятся."),
      ui.row({ ...row, justify: "end" }, [cancel(), button("confirm", "Удалить", () => change({ op: page, id: note?.id, space }), true, a.stale)]),
    ])
    if (!active || page === "spaces") return ui.col({ w: "full", gap: 12, minH: 0, shrink: true }, [
      ui.row(row, [heading(active || draft ? "Память чата" : "Память отключена"), active && button("back", "Назад", () => navigate("list"))]),
      detail(s.folder ? "Память папки общая для чатов. Для отдельной темы можно создать подпроект." : "Выбери подпроект для этого чата."),
      detail(draft ? "При выборе подпроекта откроется новый чат. Текст и вложения останутся в черновике." :
        "Выбор включит автозапись со следующей задачи. История чата сохранится."),
      choices.length > 0 && ui.col({ key: "cx-spaces", w: "full", scrollY: true, maxH: 290, minH: 0, shrink: true, gap: 4 }, choices.map(item =>
        ui.row({ ...row, py: 6 }, [ui.text(item.name, { grow: 1, minW: 0, color: ink, size: 13, wrap: true }),
          ui.text(`${item.count} / 32`, { tabular: true, color: muted, size: 12 }),
          item.id === space ? ui.text("Сейчас", { color: ink, weight: "medium", size: 12 }) :
            button("pick-" + item.id, "Выбрать", () => change({ op: "select", space: item.id }), !active && item.id === s.folder?.id),
        ]))),
      ui.row(row, [button("create", "Создать подпроект", () => navigate("create"), !choices.length, s.spaces.length >= 20)]),
    ])
    return ui.col({ w: "full", gap: 12, minH: 0, shrink: true }, [
      ui.row(row, [heading(active.name), button("spaces", common ? "Подпроекты" : "Сменить", () => navigate("spaces")),
        button("detach", draft ? "Чат без памяти" : "Отключить", () => change({ op: "detach" }))]),
      common && detail("Build и AutoPilot используют общие решения в чатах этой папки."),
      draft ? detail("Автозапись включена. Если откроешь отдельный чат без памяти, текст и вложения останутся здесь.") :
        ui.row(row, [ui.text("Автозапись в этом чате", { size: 13, color: ink, grow: 1, minW: 0, wrap: true }),
        ui.switch({ key: "cx-auto", label: "Автозапись в этом чате", checked: s.auto, disabled: pending,
          onChange: e => { if (typeof e.checked === "boolean") change({ op: "auto", auto: e.checked, space }) } })]),
      !draft && detail(s.auto ? "Cortex сохраняет до трёх решений за задачу. Модель видит до шести записей." : "Модель видит до шести записей. Добавлять новые можно вручную."),
      rule(), ui.row(row, [heading(`Решения · ${s.notes.length} / 32`), !draft && s.auto && button("history", "Из истории", a.scan, false, s.notes.length >= 32 || a.stale),
        !draft && button("add", "Добавить", () => navigate("add"), true, s.notes.length >= 32)]),
      !s.notes.length ? ui.col({ w: "full", gap: 12 }, [detail(s.auto ? "Здесь появятся решения и правила, о которых вы договоритесь в чате." : "Здесь пока нет решений."),
        !common && !draft && ui.row(row, [button("remove", "Удалить пустой подпроект", () => navigate("remove"))])]) :
        ui.col({ key: "cx-notes", w: "full", scrollY: true, maxH: 330, minH: 0, shrink: true, gap: 11 }, s.notes.map((n, i) =>
          ui.col({ w: "full", gap: 7 }, [i > 0 && rule(),
            ui.text(n.text, { w: "full", color: ink, wrap: true, selectable: true, size: 13, lineHeight: 19 }),
            ui.row(row, [ui.text(n.by === "agent" ? "Агент" : "Вручную", { grow: 1, minW: 0, size: 12, color: muted }),
              !draft && button("edit-" + i, "Изменить", () => navigate("edit", n.id)), !draft && button("delete-" + i, "Удалить", () => navigate("delete", n.id))]),
          ]))),
    ])
  }
  return ui.col({ w: "full", minH: 0, shrink: true, gap: 14, pad: 20 }, [
    ui.row(row, [ui.text("Cortex", { size: 18, weight: "semibold", color: ink, role: "heading" }),
      ui.text(a.directory.split(/[\\/]/).filter(Boolean).slice(-1)[0] || a.directory, { grow: 1, minW: 0, truncate: true, help: a.directory, color: muted, size: 12 }),
      (page === "list" || !!a.error || a.stale) && button("refresh", "Обновить", a.refresh),
      ui.button({ key: "cx-close", label: "Закрыть Cortex", variant: "ghost", icon: "close", size: "small", onPress: view.Handler(a.close) })]),
    rule(), state && content(state),
    pending && ui.text(page === "history" && !a.preview ? "Читаю историю чата…" : "Обновляю память…", { role: "status", size: 12, color: muted }),
    (!!a.error || a.stale) && ui.text(a.error || "Память изменилась в другом чате. Скопируй несохранённый текст перед обновлением списка.", { role: "alert", color: ink, size: 13, w: "full", wrap: true }),
  ])
}
