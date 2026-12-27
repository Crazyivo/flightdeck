import ui from "@opencode/ui"
import { bot, graph, mark, palette, pilot, standby, swarm } from "./map"
import { acceptsNote, elapsed, metrics, reviewStatus, tabs, workerStatus } from "./state"
import type { Board, Person, Post, Tab } from "./state"

export type Actions = {
  page: string; tab: Tab; cursor?: number; editor: Editor; offline: boolean; pending: boolean; error: string
  show: (name: string, focus?: boolean) => void; seek: (index: number) => void; compose: () => void
  now: number; requestAgent: () => void; send: () => void; stop: () => void; retry: () => void
  pause: () => void; resume: () => void
}

const kinds = { brief: "Задание", message: "Сообщение", notice: "Объявление", handoff: "Передано", result: "Результат", error: "Ошибка" }
const icons = { map: "fork", "map:links": "branch", board: "bullet-list" }

function summary(view: View, b: Board, width: number) {
  const c = palette(view.dark)
  const counts = { working: 0, waiting: 0, done: 0, stopped: 0, error: 0 }
  for (const p of b.people) counts[p.state]++
  const states = (Object.keys(counts) as Person["state"][]).filter(s => counts[s])
  const limits = [b.parallel != null && `Лимит ${b.parallel}`, b.peak != null && `Пик ${b.peak}`].filter(Boolean).join(" · ")
  const compact = width < states.length * 94 + (limits ? 120 : 0)
  const items = states.map(state => {
    const n = counts[state], color = state === "working" || state === "error" ? c.fg : c.dim
    const word = { working: "в работе", waiting: n === 1 ? "ждёт" : "ждут", done: n === 1 ? "готов" : "готовы",
      stopped: n === 1 ? "остановлен" : "остановлены", error: n === 1 ? "ошибка" : n < 5 ? "ошибки" : "ошибок" }[state]
    return ui.row({ align: "center", gap: 5 }, [mark(state, color, 13),
      ui.text(`${n} ${word}`, { size: compact ? 11 : 12, color, weight: "medium", tabular: true })])
  })
  return ui.row({ w: "full", gap: compact ? 10 : 18, align: "center", wrap: true, role: "status" }, [
    ...items, !!limits && ui.text(limits, { size: compact ? 11 : 12, color: c.text, tabular: true }),
  ])
}

// One tick per board entry. Only the preview is historical; agent states stay live.
function history(view: View, posts: Post[], width: number, index: number, a: Actions) {
  const c = palette(view.dark), last = posts.length - 1
  const w = width - 124, step = w / posts.length
  const shapes: CanvasOp[] = []
  const ticks = Math.min(10, Math.floor(step / 5))
  posts.forEach((post, i) => {
    const x = step * (i + .5), h = { brief: 4, message: 8, notice: 5, result: 10, handoff: 9, error: 11 }[post.kind]
    for (let k = 1; k < ticks; k++) {
      const u = x + k * step / ticks
      if (u < w) shapes.push({ kind: "line", from: [u, 11], to: [u, 17], width: 1, color: c.wire })
    }
    shapes.push({ kind: "line", from: [x, 14 - h], to: [x, 14 + h], width: Math.min(2, step * .65), color: i <= index ? c.dim : c.wire })
  })
  shapes.push({ kind: "rect", rect: [step * (index + .5) - 1.5, 1, 3, 26], radius: 1.5, fill: c.fg })
  const seek = (e: UiEvent) => {
    if (e.nx === undefined) return
    const i = Math.max(0, Math.min(last, Math.floor(e.nx * posts.length)))
    if (i !== index) a.seek(i)
  }
  return ui.row({ w: "full", align: "center", gap: 5, role: "group", label: `История сообщений: ${index + 1} из ${posts.length}` }, [
    ui.iconButton({ key: "prev-post", icon: "chevron-left", label: "Предыдущее сообщение", variant: "ghost", size: "small", w: 26, disabled: index === 0, onPress: () => a.seek(index - 1) }),
    ui.canvas({ key: "post-track", w, h: 28, shapes, cursor: "pointer", onPointerDown: seek,
      onPointerMove: e => { if (e.buttons === 1) seek(e) }, help: "Выбрать сообщение на доске" }),
    ui.iconButton({ key: "next-post", icon: "chevron-right", label: "Следующее сообщение", variant: "ghost", size: "small", w: 26, disabled: index === last, onPress: () => a.seek(index + 1) }),
    index === last ? ui.text(`${index + 1} / ${posts.length}`, { w: 56, tabular: true, color: c.text, size: 11, textAlign: "end" }) :
      ui.button({ key: "last-post", text: "К концу", variant: "ghost", size: "small", onPress: () => a.seek(last) }),
  ])
}

export function panel(view: View, props: PanelProps, b: Board, a: Actions) {
  const c = palette(view.dark), narrow = props.width < 400
  const pad = narrow ? 10 : 18
  const live = b.phase === "running" || b.phase === "planning"
  const member = b.people.find(p => p.name === a.page), director = a.page === "core"
  const detail = !!member || director, list = a.page === "board", empty = !b.people.length
  const split = a.tab !== "board" && !empty && props.width >= 870
  const map = split || (!list && !detail)
  const width = Math.max(220, Math.min(split ? 1120 : 716, Math.floor(props.width)))
  const side = split ? Math.round(width * .38) : width, field = split ? width - side - 1 : width
  const name = (id: string) => id === "core" ? "Координатор" : id === "user" ? "Ты" : id === "all" ? "Все" : b.people.find(p => p.name === id)?.focus || id
  const divider = () => ui.box({ w: "full", h: 1, fill: c.line })
  const muted = (text: string) => ui.text(text, { w: "full", color: c.dim, size: 12, lineHeight: 18, wrap: true })
  const heading = (text: string) => ui.text(text, { w: "full", size: 16, lineHeight: 21, color: c.fg, role: "heading", weight: "semibold", wrap: true })
  const running = b.people.filter(p => p.state === "working")
  const review = reviewStatus(b), assignments = b.assignments ?? []
  const expansion = assignments.slice().reverse().find(item => item.kind === "expand")
  const canAdd = b.phase === "running" && (b.slots?.available ?? 0) > 0
  const status = {
    ready: "Жду задачу", planning: "Координатор изучает задачу", done: b.people.some(p => p.state === "error") ? "Есть ошибки. Проверь доску" : empty ? "Координатор ответил сам" : "Работа завершена",
    stopped: "Работа остановлена", error: "Проверь сообщения на доске", paused: "На паузе · продолжение запустит новый запрос в этом чате",
    running: running.length > 1 ? "Агенты работают параллельно" : running.length ? `В работе: ${running[0].focus}` :
      b.people.some(p => p.state === "waiting") ? "Задания ожидают запуска" : "Координатор проверяет результаты",
  }[b.phase]
  function progress() {
    const info = b.progress
    if (!info?.total) return null
    const links = b.people.filter(p => p.helping && p.state === "working").map(p => `@${p.name} → @${p.helping}`)
    return ui.col({ w: "full", gap: 5, role: "status", key: "team-progress" }, [
      ui.text(`Выполнено поручений: ${info.completed} из ${info.total}`, { color: c.text, size: 12, tabular: true, wrap: true, w: "full" }),
      ui.row({ w: "full", gap: 2 }, Array.from({ length: info.total }, (_, i) => ui.box({ grow: 1, h: 3, fill: i < info.completed ? c.fg : c.wire }))),
      links.length > 0 && muted("Помощь: " + links.join(", ")),
    ])
  }
  function checks() {
    const labels = { pending: "Ожидает проверки", passed: "Подтверждено", failed: "Ошибка", blocked: "Заблокировано" }
    return ui.col({ w: "full", gap: 8 }, [
      !!b.budget && muted(`Осталось: ${b.budget.tokens} токенов · ${b.budget.steps} шагов. Резерв: ${b.budget.reserve}.`),
      !!b.requirements?.length && heading("Требования"),
      ...(b.requirements ?? []).map(r => ui.col({ w: "full", gap: 3 }, [
        ui.text(r.text, { w: "full", wrap: true, size: 13, color: c.fg }), muted(labels[r.status] + (r.evidence ? " · " + r.evidence : "")),
      ])),
      !!b.facts?.length && heading("Память команды"),
      ...(b.facts ?? []).map(f => muted(`@${f.from} · ${f.text}`)),
    ])
  }
  function tab(id: Tab) {
    const selected = a.tab === id, press = view.Handler(() => a.show(id)), color = selected ? c.field : c.text
    return ui.frame({ key: "tab-" + id, h: 29, px: width < 260 ? 3 : width < 320 ? 5 : 10, direction: "row", center: true, gap: 6,
      radius: 6, fill: selected ? c.fg : c.field, hover: selected ? c.fg : c.active, role: "tab", label: tabs[id] + (selected ? ", выбрано" : ""),
      cursor: "pointer", focusable: true, onPress: press, keys: ["Enter", "Space"], onKey: press }, [
      !narrow && ui.icon(icons[id], { size: 14, color }), ui.text(tabs[id], { size: 12, weight: "semibold", color }),
    ])
  }
  function capacity() {
    const slots = b.slots
    if (!slots) return null
    return ui.row({ w: "full", align: "center", gap: 6, key: "team-slots", role: "group", label: "Места для исполнителей" }, [
      ui.text(`Занято ${slots.used} из ${slots.limit} · Доступно ${slots.available}`, {
        size: narrow ? 11 : 12, weight: "medium", color: c.fg, grow: 1, minW: 0, wrap: true, tabular: true }),
      canAdd && ui.button({ key: "request-agent", text: width < 290 ? "+" : "+ Агент", size: "small", variant: "outline",
        label: "Попросить координатора добавить агента", help: "Открыть черновик запроса координатору", onPress: a.requestAgent }),
    ])
  }
  function journalLink() {
    const press = view.Handler(() => a.show("core"))
    const title = expansion ? `Расширение +${expansion.names.length}` : "История назначений"
    const reason = expansion?.reason || (expansion ? expansion.names.map(n => "@" + n).join(", ") : "")
    const label = reason ? `${title} · ${reason}. Открыть историю назначений` : title
    return ui.frame({ key: "team-history", role: "button", label, help: label, cursor: "pointer", focusable: true,
      keys: ["Enter", "Space"], onKey: press, onPress: press, direction: "row", align: "center", gap: 7,
      w: "full", h: 28, radius: 5, hover: c.active }, [
      ui.text(title, { size: 12, color: c.fg, weight: "medium" }),
      reason ? ui.text(reason, { size: 12, color: c.dim, grow: 1, minW: 0, truncate: true }) : ui.box({ grow: 1 }),
      ui.icon("chevron-right", { color: c.text, size: 13 }),
    ])
  }
  function journal() {
    let count = 0
    const rows = assignments.map((item, i) => {
      const before = count
      if (item.kind === "add" || item.kind === "expand") count += item.names.length
      const title = { add: `Старт: ${count}`, expand: `Расширение: ${before} → ${count}`,
        reassign: "Новое задание", review: "Итоговая проверка" }[item.kind]
      const at = elapsed(item.at - assignments[0].at)
      const people = item.tasks?.length ? item.tasks.map(p => `@${p.name} · ${p.focus}`) : item.names.map(n => "@" + n)
      return ui.col({ key: `assignment-${i}`, w: "full", gap: 3 }, [
        ui.text(i ? `${title} · +${at}` : title, { w: "full", size: 12, color: c.fg, weight: "medium", tabular: true, wrap: true }),
        muted(people.join(", ")),
        !!item.transferFrom?.length && muted("Файлы от: " + item.transferFrom.map(n => "@" + n).join(", ")),
        !!item.reason && ui.text(item.reason, { color: c.text, size: 12, lineHeight: 18, w: "full", wrap: true, selectable: true }),
      ])
    })
    return ui.col({ w: "full", gap: 10, key: "assignments" }, [divider(), heading("История назначений"), ...rows.reverse()])
  }
  function message(post: Post, i: number) {
    const index = b.people.findIndex(p => p.name === post.from)
    const target = post.kind === "notice" ? "Только на доске" : post.kind === "handoff" && post.from === "core"
      ? "Запрос остался у координатора" : post.to.map(name).join(", ")
    const from = name(post.from), label = `${from} → ${target}`
    const address = post.kind === "brief" || (post.from === "user" && post.to.length === 1) ? post.to[0] : post.from
    const jump = !detail && (address === "core" || b.people.some(p => p.name === address))
      ? view.Handler(() => a.show(address)) : undefined
    return ui.row({ key: `post-${i}`, w: "full", gap: 11, py: 12 }, [
      ui.frame({ w: 31, h: 31, radius: 16, center: true, fill: c.muted, border: c.line }, [index >= 0 ? bot(index, c.fg, 17) :
        post.from === "core" ? pilot(view, false, 29) : ui.icon("prompt", { size: 16, color: c.text })]),
      ui.col({ grow: 1, minW: 0, gap: 5 }, [
        ui.frame({ key: `route-${i}`, direction: "row", align: "center", gap: 6, w: "full", help: label, label,
          ...(jump && { role: "button", cursor: "pointer", focusable: true, keys: ["Enter", "Space"], onKey: jump, onPress: jump,
            hover: c.active, radius: 4, label: `${label} · Открыть: ${name(address)}`, help: `${label} · Открыть: ${name(address)}` } as const) }, [
          ui.text(from, { color: c.fg, size: 12, weight: "semibold", maxW: Math.round((side - 2 * pad - 42) * .4), truncate: true }),
          ui.icon("arrow-right", { size: 12, color: c.dim }),
          ui.text(target, { size: 12, color: c.dim, grow: 1, minW: 0, truncate: true }),
          (side >= 430 || post.kind === "error") && ui.text(kinds[post.kind], { color: post.kind === "error" ? c.fg : c.dim, size: 11 }),
          !!jump && ui.icon("chevron-right", { size: 12, color: c.dim }),
        ]),
        ui.text(post.text, { w: "full", color: c.text, size: 13, lineHeight: 19, wrap: true, selectable: true }),
      ]),
    ])
  }
  const currentBrief = member && b.posts.slice().reverse().find(p => p.kind === "brief" && p.to.includes(member.name) && p.text === member.brief)
  const posts = !detail ? b.posts : b.posts.filter(p => p !== currentBrief &&
    (p.from === a.page || p.to.includes(a.page) || p.deferred?.includes(a.page) || p.to.includes("all")))
  const showInput = live && !empty && (list || director || (member && acceptsNote(member)))
  const index = Math.min(a.cursor ?? Infinity, b.posts.length - 1)
  const showPrevious = index > 0 && index === b.posts.length - 1 && props.height >= (narrow ? 950 : 910)
  function feed() {
    if (!posts.length) return ui.col({ align: "center", w: "full", gap: 12, py: 32 }, [
      ui.icon("speech-bubble", { size: 24, color: c.dim }), ui.text("Сообщений пока нет", { color: c.dim }),
    ])
    return ui.virtualList({ key: "posts", w: "full", scrollY: false, count: posts.length, estimatedRowHeight: 84,
      version: `${props.sessionId}:${a.page}:${b.version}:${posts.length}:${side}:${view.dark}`,
      rowKey: i => `post-${posts.length - 1 - i}`,
      renderRow(i) {
        const at = posts.length - 1 - i
        return ui.col({ w: "full", px: pad }, [i > 0 && divider(), message(posts[at], at)])
      },
    })
  }
  function mapView() {
    if (empty) return ui.col({ w: "full", align: "center", gap: 14, pt: Math.max(0, Math.min(100, (props.height - 540) / 2)), pb: 32 }, [
      standby(view, width, live),
      ui.text(status, { color: c.fg, size: 18, weight: "semibold", role: "heading", wrap: true, textAlign: "center" }),
      ui.text(b.phase === "ready" ? "Опиши задачу в чате. Координатор выберет роли и соберёт команду." : live ? "Здесь появится команда, если задачу можно разделить." : "Следующую задачу можно отправить в чат.",
        { color: c.dim, size: 13, lineHeight: 20, w: Math.min(width - 2 * pad, 280), wrap: true, textAlign: "center" }),
      !!review && ui.text(`Тестировщик: ${review}`, { color: c.text, size: 12, w: width - pad * 2, wrap: true, textAlign: "center" }),
      b.phase === "ready" && props.placement === "side" && ui.button({ key: "swarm-compose", text: "Перейти в чат", icon: "arrow-left", variant: "outline", onPress: a.compose }),
    ])
    const extra = (b.slots ? 34 : 0) + (review ? 24 : 0) + (assignments.length ? 34 : 0) + (b.progress?.total ? 40 : 0)
    return ui.col({ w: field, fill: c.field, pb: 6 }, [
      ui.col({ w: "full", px: pad, pt: 14, pb: 6, gap: 6 }, [
        heading(b.title || "Команда"), progress(), capacity(), summary(view, b, field - 2 * pad),
        !!review && muted(`Тестировщик: ${review}`), assignments.length > 0 && journalLink(),
      ]),
      a.tab === "map:links" ? graph(view, b, field, a.show, a.page) : swarm(view, b, field, props.height - (split ? 182 : narrow ? 313 : 290) - extra, a.show, a.page),
    ])
  }
  function inspector() {
    const stats = member ? metrics(member, a.now) : []
    const assignment = member && assignments.slice().reverse().find(item => item.names.includes(member.name))
    return ui.col({ w: "full", px: pad, gap: 12, py: 16 }, [
      ui.row({ w: "full", align: "center", gap: 14 }, [member ?
        ui.frame({ w: 52, h: 52, radius: 26, center: true, fill: c.muted, border: c.line }, [bot(b.people.indexOf(member), c.fg, 28)]) : pilot(view, live, 60),
        ui.col({ grow: 1, minW: 0, gap: 5 }, [heading(member ? `${member.role} · ${member.focus}` : "Координатор"),
          member ? ui.row({ align: "center", w: "full", gap: 7 }, [mark(member.state, c.text),
            ui.text(`${workerStatus(b, member).text}  ·  @${member.name}`, { grow: 1, minW: 0, wrap: true, color: c.text, size: 12 })]) : muted(status),
        ]),
      ]),
      stats.length > 0 && ui.row({ key: "worker-metrics", w: "full", gap: 10, wrap: true, role: "group", label: "Последний запуск и общий расход" },
        stats.map(text => ui.text(text, { color: c.text, tabular: true, size: 12 }))),
      !!member?.recovery && muted("Причина автоповтора: " + member.recovery.reason),
      !!member?.effortReason && ui.col({ w: "full", gap: 4 }, [
        ui.text(`Effort · ${member.effort && member.effort !== "default" ? member.effort.toUpperCase() : "Как в чате"}${member.nextEffort ? " → " + member.nextEffort.toUpperCase() : ""}`, { w: "full", size: 13, weight: "semibold", wrap: true, color: c.fg }),
        muted(member.effortReason),
      ]),
      !!member?.instructions && muted("Специализация: " + member.instructions),
      !!member?.criteria && muted("Критерий: " + member.criteria),
      !!member?.helping && muted("Помощь: @" + member.helping),
      !!member?.checkFor && muted("Перекрёстная проверка: @" + member.checkFor),
      !!member?.council && muted("Консилиум · независимое мнение"),
      !!member?.after.length && muted("Зависит от: " + member.after.map(name).join(", ")),
      !!assignment?.reason && muted("Причина: " + assignment.reason),
      !!member?.files.length && muted("Файлы: " + member.files.join(", ")),
      director && !split && capacity(),
      !!review && (director || member?.reviewer || (!!b.reviewerID && member?.sessionID === b.reviewerID)) && muted(`Тестировщик: ${review}`),
      director && muted("Распределяет задачи, проверяет результаты и отвечает в чате."),
      director && !!b.slots && muted(`Работают: ${b.slots.running} · Свободно для запуска: ${b.slots.free}`),
      director && !!b.parallel && muted(`Одновременно: до ${b.parallel}.${b.peak != null ? ` Пик: ${b.peak}.` : ""} Объединено повторных запросов: ${b.merged ?? 0}.`),
      director && checks(), director && assignments.length > 0 && journal(),
      divider(),
      member && ui.text(member.brief, { size: 13, lineHeight: 20, color: c.fg, wrap: true, w: "full", selectable: true }),
    ])
  }
  const back = () => ui.button({ key: "back", variant: "ghost", size: "small", icon: "arrow-left", text: split ? "Доска команды" : tabs[a.tab], onPress: () => a.show(a.tab) })
  function input() {
    const prompt = member ? `Поручение @${member.name}` : director ? "Сообщение координатору" : "Сообщение всем агентам"
    return ui.row({ w: side, px: pad, py: 10, gap: 8, align: "center" }, [
      ui.field({ key: "swarm-note", editor: a.editor, grow: 1, minW: 0, placeholder: prompt + "…", label: prompt, onSubmit: a.send }),
      ui.button({ key: "send-note", icon: "arrow-up", label: "Отправить", disabled: a.pending, onPress: a.send }),
    ])
  }
  return ui.col({ w: "full", h: "full", fill: c.bg, align: "center", clip: true }, [
    ui.row({ w: width, align: "center", gap: width < 260 ? 3 : 8, px: pad, py: 10, wrap: true }, [
      detail && !split ? back() :
        ui.row({ gap: 2, pad: 3, radius: 9, fill: c.field, border: c.line, role: "group", label: "Просмотр" }, [tab("map"), !empty && tab("map:links"), tab("board")]),
      ui.box({ grow: 1 }),
      b.phase === "running" && !empty && ui.button({ key: "swarm-pause", variant: "ghost", size: "small", text: "Пауза", label: "Приостановить команду", disabled: a.pending, onPress: a.pause }),
      b.phase === "paused" && ui.button({ key: "swarm-resume", size: "small", text: "Продолжить", label: "Продолжить с контрольной точки новым запросом", help: "Начать новый запрос с сохранёнными поручениями. AutoPilot получит бюджет нового запроса.", disabled: a.pending, onPress: a.resume }),
      live && ui.button({ key: "swarm-stop", variant: "outline", size: "small", text: width >= 260 ? "Стоп" : undefined, icon: width < 260 || width >= 300 ? "stop" : undefined,
        label: "Остановить команду", disabled: a.pending, onPress: a.stop, help: "Остановить координатора и исполнителей" }),
    ]),
    !!b.storageError && ui.col({ w: width, role: "alert", px: pad, pb: 8 }, [muted("Не удалось сохранить контрольную точку на диск. Не закрывай OpenCode.")]),
    !!a.error && ui.col({ w: width, role: "alert", gap: 8, px: pad, pb: 10 }, [muted(a.error), ui.button({ text: "Повторить", size: "small", onPress: a.retry })]),
    divider(),
    ui.row({ w: width, grow: 1, minH: 0 }, [
      ui.col({ key: map ? a.tab : a.page, w: field, h: "full", scrollY: true, fill: split || (map && empty) ? c.field : c.bg, enter: view.reducedMotion ? undefined : "fade" }, [
        map && mapView(),
        !split && detail && inspector(),
        list && ui.col({ w: "full", px: pad, pt: 16, gap: 8 }, [heading(b.title || "Доска команды"),
          !empty && progress(), !empty && capacity(), !!review && muted(`Тестировщик: ${review}`), checks(), assignments.length > 0 && journalLink(), divider()]),
        !map && feed(),
        map && !split && !!b.posts.length && ui.col({ w: "full" }, [divider(),
          b.posts.length > 1 && ui.col({ w: "full", px: pad, pt: 7, gap: 6 }, [history(view, b.posts, width - pad * 2, index, a), divider()]),
          ui.col({ w: "full", px: pad }, [message(b.posts[index], index),
            showPrevious && divider(), showPrevious && message(b.posts[index - 1], index - 1),
          ]),
        ]),
      ]),
      split && ui.box({ w: 1, h: "full", fill: c.line }),
      split && ui.col({ w: side, h: "full" }, [
        ui.col({ key: `side-${a.page}`, w: "full", grow: 1, minH: 0, scrollY: true }, [
          ui.col({ w: "full", px: pad, pt: 16, gap: 12 }, [detail ? back() : heading("Доска команды"), divider()]),
          detail && inspector(), feed(),
        ]),
        showInput && input(),
      ]),
    ]),
    !split && showInput && input(),
    divider(), ui.row({ w: width, px: pad, py: 11, align: "center", gap: 8, role: "status" }, [
      ui.box({ w: 6, h: 6, radius: 3, fill: live ? c.fg : c.wire, loop: live && !view.reducedMotion ? "blink:2:0.4" : undefined }),
      ui.text(b.phase === "ready" ? "Агенты используют дополнительные токены" : live && b.followUpsLeft === 0 ? `${status}. Лимит повторных запусков исчерпан` : status, { color: c.text, size: 12, grow: 1, minW: 0, wrap: true }),
      a.offline && ui.text("Демо", { color: c.dim, size: 11 }),
    ]),
  ])
}
