import ui from "@opencode/ui"
import { bot, graph, palette, pilot } from "./map"
import { labels } from "./state"
import type { Board, Post } from "./state"

export type Actions = {
  page: string; editor: Editor; offline: boolean; pending: boolean; error: string
  show: (name: string, focus?: boolean) => void; send: () => void; stop: () => void; retry: () => void
}

export function panel(view: View, props: PanelProps, b: Board, a: Actions) {
  const c = palette(view.dark), narrow = props.width < 400
  const pad = narrow ? 10 : 18
  const width = Math.min(610, Math.max(220, Math.floor(props.width - pad * 2 - 4)))
  const live = b.phase === "running" || b.phase === "planning"
  const member = b.people.find(p => p.name === a.page)
  const detail = !!member || a.page === "core"
  const director = a.page === "core"
  const list = a.page === "board"
  const name = (id: string) => id === "core" ? "Координатор" : id === "user" ? "Ты" : id === "all" ? "Все" : b.people.find(p => p.name === id)?.focus || id
  const divider = () => ui.box({ w: "full", h: 1, fill: c.line })
  const muted = (text: string) => ui.text(text, { w: "full", color: c.dim, size: 12, lineHeight: 18, wrap: true })
  const running = b.people.filter(p => p.state === "working")
  const status = {
    ready: "Жду задачу", planning: "Координатор изучает задачу", done: b.people.some(p => p.state === "error") ? "Есть ошибки. Проверь доску" : b.people.length ? "Работа завершена" : "Координатор ответил сам",
    stopped: "Работа остановлена", error: "Проверь сообщения на доске",
    running: running.length > 1 ? "Агенты работают параллельно" : running.length ? `В работе: ${running[0].focus}` : "Координатор проверяет результаты",
  }[b.phase]
  function tab(id: string, title: string) {
    const selected = a.page === id, press = view.Handler(() => a.show(id))
    return ui.frame({ key: "tab-" + id, h: 28, w: 72, center: true, radius: 7, fill: selected ? c.fg : c.muted,
      hover: selected ? c.fg : c.hover, role: "tab", label: selected ? `${title}, выбрано` : title, cursor: "pointer", focusable: true, onPress: press, keys: ["Enter", "Space"], onKey: press }, [
      ui.text(title, { size: 12, weight: "semibold", color: selected ? c.bg : c.text }),
    ])
  }
  function message(post: Post, i: number) {
    const idx = b.people.findIndex(p => p.name === post.from)
    const target = post.kind === "notice" ? "· Только на доске" : post.kind === "handoff" && post.from === "core"
      ? "· Запрос остался у координатора" : "→  " + post.to.map(name).join(", ")
    return ui.col({ key: `post-${i}`, w: "full", gap: 7, py: 6 }, [
      ui.row({ align: "center", gap: 8, w: "full" }, [
        idx >= 0 && bot(idx, c.text, 18),
        ui.text(name(post.from), { color: c.fg, size: 12, weight: "semibold", minW: 0, truncate: true }),
        ui.text(target, { size: 12, color: c.dim, grow: 1, minW: 0, truncate: true }),
      ]), ui.text(post.text, { w: "full", color: c.text, size: 13, lineHeight: 19, wrap: true, selectable: true }),
    ])
  }
  const posts = b.posts.filter(p => !detail || p.from === a.page || p.to.includes(a.page) || p.deferred?.includes(a.page) || p.to.includes("all"))
  const latest = b.posts.slice().reverse().find(p => p.kind !== "brief")
  const showInput = live && b.people.length > 0 && (list || director || (member && !["stopped", "error"].includes(member.state)))
  const empty = !b.people.length && !list && !detail
  return ui.col({ w: "full", h: "full", px: pad, py: 14, gap: 14, fill: c.bg, clip: true }, [
    ui.row({ w: "full", align: "center", gap: 10 }, [
      detail ? ui.button({ key: "back", variant: "ghost", size: "small", text: "←  Карта", onPress: () => a.show("map") }) :
        ui.row({ gap: 2, pad: 3, radius: 10, fill: c.muted, role: "group", label: "Просмотр" }, [tab("map", "Карта"), tab("board", "Доска")]),
      ui.box({ grow: 1 }), a.offline && ui.text("Демо", { color: c.dim, size: 11 }),
      live && ui.button({ key: "swarm-stop", variant: "outline", size: "small", text: "Стоп", disabled: a.pending, onPress: a.stop, help: "Остановить координатора и исполнителей" }),
    ]),
    !!a.error && ui.col({ w: "full", role: "alert", gap: 8 }, [muted(a.error), ui.button({ text: "Повторить", size: "small", onPress: a.retry })]),
    ui.col({ w: "full", grow: 1, minH: 0, scrollY: true, align: "center" }, [
      ui.col({ key: a.page, w: width, gap: 14, pt: empty ? 60 : 6, pb: 12, enter: view.reducedMotion ? undefined : "fade" }, [
        !detail && !!b.title && ui.text(b.title, { size: 16, weight: "semibold", color: c.fg, w: "full", truncate: true }),
        empty && ui.col({ w: "full", align: "center", gap: 14 }, [pilot(view, live),
          ui.text(status, { color: c.fg, size: 16, weight: "semibold", wrap: true, textAlign: "center" }),
          ui.text(b.phase === "ready" ? "Напиши в чат. Координатор сам выберет роли и размер команды." : live ? "Здесь появится команда, если задачу можно разделить." : "Следующую задачу можно отправить в чат.",
            { color: c.dim, size: 13, lineHeight: 20, w: Math.min(width, 270), wrap: true, textAlign: "center" }),
        ]),
        !empty && !detail && !list && graph(view, b, width, a.show),
        detail && ui.col({ w: "full", gap: 12 }, [
          ui.row({ w: "full", align: "center", gap: 12 }, [member ? bot(b.people.indexOf(member), c.fg, 34) : pilot(view, live),
            ui.col({ grow: 1, minW: 0, gap: 4 }, [
              ui.text(member ? `${member.role} · ${member.focus}` : "Координатор", { size: 15, weight: "semibold", wrap: true, color: c.fg }),
              muted(member ? `@${member.name} · ${member.activity || labels[member.state]}` : status),
            ]),
          ]),
          !!member?.after.length && muted("Зависит от: " + member.after.map(name).join(", ")),
          !!member?.files.length && muted("Файлы: " + member.files.join(", ")),
          director && muted("Распределяет задачи, проверяет результаты и отвечает в чате."), divider(),
          director && !!b.parallel && muted(`Одновременно: до ${b.parallel}. Объединено повторных запросов: ${b.merged ?? 0}.`),
        ]),
        (detail || list) && ui.col({ w: "full", gap: 10 }, posts.length ? posts.slice().reverse().map(message) : [muted("Сообщений пока нет.")]),
        !detail && !list && !!latest && ui.col({ w: "full", gap: 8 }, [divider(), message(latest, 0)]),
      ]),
    ]),
    showInput && ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.field({ key: "swarm-note", editor: a.editor, grow: 1, minW: 0, placeholder: member ? `Поручение @${member.name}` : director ? "Сообщение координатору" : "Сообщение всем агентам", label: "Поручение", onSubmit: a.send }),
      ui.button({ key: "send-note", icon: "arrow-up", label: "Отправить", disabled: a.pending, onPress: a.send }),
    ]),
    divider(), ui.row({ w: "full", align: "center", gap: 8, role: "status" }, [
      ui.box({ w: 6, h: 6, radius: 3, fill: live ? c.fg : c.wire, loop: live && !view.reducedMotion ? "blink:2:0.4" : undefined }),
      ui.text(b.phase === "ready" ? "Агенты используют дополнительные токены" : live && b.followUpsLeft === 0 ? `${status}. Лимит повторных запусков исчерпан` : status, { color: c.text, size: 12, grow: 1, minW: 0, wrap: true }),
    ]),
  ])
}
