import ui from "@opencode/ui"
import { labels } from "./state"
import type { Board, Person } from "./state"

export const palette = (dark: boolean) => dark ? {
  bg: "#161616", card: "#1C1C1C", active: "#282828", hover: "#323232", fg: "#F5F5F5",
  text: "#CCCCCC", dim: "#A3A3A3", line: "#363636", wire: "#656565", muted: "#222222",
} as const : {
  bg: "#FFFFFF", card: "#FAFAFA", active: "#EFEFEF", hover: "#E6E6E6", fg: "#171717",
  text: "#333333", dim: "#636363", line: "#DCDCDC", wire: "#A3A3A3", muted: "#F5F5F5",
} as const

const robots = [
  "M4 1h6v1h2v2h1v1h1v4h-2V7h-1v2H9v1H5V9H3V7H2v2H0V5h1V4h1V2h2zM2 4v3h1v1h3V7h1V5H6V4zm6 0v1H7v2h1v1h3V7h1V4zM4 5h1v2H4zm5 0h1v2H9z",
  "M2 1h2v2h2V1h2v2h2V1h2v4h1v4h-2v2H8v-1H6v1H3V9H1V5h1zM3 5v2h3V5zm5 0v2h3V5zM6 8v1h2V8z",
  "M2 1h2v1h1v1h4V2h1V1h2v2h-1v1h1v1h1v2h1v3h-2V8h-1v2H9V9H5v1H3V8H2v2H0V7h1V5h1V4h1V3H2zM3 5v2h2V5zm6 0v2h2V5zM2 10h2v1H2zm8 0h2v1h-2z",
  "M4 1h6v1h2v1h1v2h1v4h-2V4h-1V3H3v1H2v5H0V5h1V3h1V2h2zM3 5h8v4h-1v1H4V9H3zM4 6v2h2V6zm4 0v2h2V6zM11 9h1v2H7v-1h4z",
  "M4 1h6v1h2v2h2v5h-2v1h-2v1H4v-1H2V9H0V4h2V2h2zM4 3v1H3v4h1v1h6V8h1V4h-1V3zM6 5h2v2H6zM1 5h1v2H1zm11 0h1v2h-1z",
  "M1 0h1v1H1zm11 0h1v1h-1zM2 1h1v1H2zm9 0h1v1h-1zM3 2h1v1h6V2h1v1h1v2h2v1h-2v2h2v1h-2v2h-2V9H8v2H6V9H4v2H2V9H0V8h2V6H0V5h2V3h1zM4 5v2h2V5zm4 0v2h2V5z",
  "M5 1h4v1h1v1h1v1h1v1h1v2h1v2h-2v1H9v1H5v-1H2V9H0V7h1V5h1V4h1V3h1V2h1zM3 5v1H2v2h10V6h-1V5zM4 6h2v1H4zm4 0h2v1H8z",
  "M6 1h2v1h2v1h1v1h1v1h1v4h-2V8h-1v2H9V9H5v1H3V8H2v2H0V5h1V4h1V2h2zM4 5v2h2V5zm4 0v2h2V5zM2 10h2v1H2zm8 0h2v1h-2z",
  "M2 1h2v3h1V2h2v1h1v2h2v1H0V5h2V3h1V2h2v2h1zM2 7h2v2h2V7h2v2h2V7h2v3h-2v1H4v-1H2z",
]

export function bot(index: number, color: Color, size = 23, moving = false) {
  return ui.canvas({ w: size, h: size, viewBox: [14, 12], crisp: true,
    loop: moving ? `slide:${2.3 + index * .14}:0:-0.09` : undefined,
    shapes: [{ kind: "path", d: robots[index % robots.length], fill: color, fillRule: "evenodd" }] })
}

export function pilot(view: View, moving: boolean) {
  const c = palette(view.dark)
  return ui.canvas({ w: 80, h: 80, viewBox: [80, 80], center: true, shapes: [
    { kind: "circle", center: [40, 40], radius: 38, stroke: c.wire, strokeWidth: 2.5, dash: [1, 3] },
    { kind: "circle", center: [40, 40], radius: 34, stroke: c.wire, strokeWidth: 1 },
    { kind: "circle", center: [40, 40], radius: 29, fill: c.fg },
    { kind: "path", d: "M38 23h4v4h-4zM30 30h20v2h4v4h4v10h-4v2h-4v2H30v-2h-4v-2h-4V36h4v-4h4zM30 36v9h20v-9zM32 50h4v4h-4zm12 0h4v4h-4z", fillRule: "evenodd", fill: c.bg },
  ] }, [ui.canvas({ w: 13, h: 5, viewBox: [13, 5], loop: moving && !view.reducedMotion ? "slide:3:0.1:0" : undefined,
    shapes: [{ kind: "rect", rect: [0, 1, 4, 4], fill: c.bg }, { kind: "rect", rect: [9, 1, 4, 4], fill: c.bg }] })])
}

type Point = { x: number; y: number; w: number; h: number }

// A row is a visual grouping only. Several rows can work concurrently.
function layout(people: Person[], width: number) {
  const depth = new Map<string, number>()
  const levels: Person[][] = []
  for (const p of people) {
    const level = Math.max(0, ...p.after.map(id => (depth.get(id) ?? -1) + 1))
    depth.set(p.name, level)
    if (!levels[level]) levels[level] = []
    levels[level].push(p)
  }
  const points = new Map<string, Point>()
  points.set("core", { x: width / 2, y: 44, w: 80, h: 80 })
  const cols = width >= 310 ? 3 : 2
  let top = 128
  for (const level of levels) {
    for (let i = 0; i < level.length; i += cols) {
      const row = level.slice(i, i + cols)
      const space = Math.min(194, (width - 16) / row.length)
      const w = Math.floor(Math.min(158, space - (space < 125 ? 8 : 14)))
      const h = w < 133 ? 86 : 62
      row.forEach((p, j) => points.set(p.name, {
        x: Math.round(width / 2 + (j - (row.length - 1) / 2) * space), y: top + h / 2, w, h,
      }))
      top += h + 56
    }
  }
  return { points, height: top - 26 }
}

export function graph(view: View, board: Board, width: number, open: (name: string, focus: boolean) => void) {
  const c = palette(view.dark), { points, height } = layout(board.people, width)
  const shapes: CanvasOp[] = []
  const live = board.phase === "running"
  const group = "swarm-task"
  function connect(from: string, to: string, direct = false) {
    const a = points.get(from), b = points.get(to)
    if (!a || !b || a === b) return
    let x = a.x, y = a.y + a.h / 2, u = b.x, v = b.y - b.h / 2
    let d: string
    const reverseGap = a.y - a.h / 2 - (b.y + b.h / 2)
    if (direct && reverseGap > 0 && reverseGap <= 60) {
      y = a.y - a.h / 2; v = b.y + b.h / 2
      const shift = Math.sign(u - x) * Math.min(15, b.w / 6)
      x += shift; u -= shift
      d = `M${x} ${y} C${x} ${y - 28} ${u} ${v + 28} ${u} ${v}`
    } else if (v > y && v - y <= 60) {
      const shift = Math.sign(u - x) * Math.min(15, a.w / 6)
      x += shift; u -= shift
      d = `M${x} ${y} C${x} ${y + 28} ${u} ${v - 28} ${u} ${v}`
    } else if (a.y === b.y) {
      v = b.y + b.h / 2
      d = `M${x} ${y} C${x} ${y + 30} ${u} ${v + 30} ${u} ${v}`
    } else {
      const down = b.y > a.y
      const lane = (x + u < width) ? 4 : width - 4
      const sign = down ? 1 : -1
      y = a.y + sign * a.h / 2; v = b.y - sign * b.h / 2
      if (to === "core") { y = a.y + a.h / 2; u += lane === 4 ? -40 : 40; v = b.y }
      const start = y + (to === "core" ? 20 : sign * 22), end = to === "core" ? v : v - sign * 22
      d = `M${x} ${y} Q${x} ${start} ${lane + (x - lane) * .5} ${start} Q${lane} ${start} ${lane} ${start + 14 * sign} V${end - 14 * sign} Q${lane} ${end} ${lane + (u - lane) * .5} ${end} Q${u} ${end} ${u} ${v}`
    }
    const muted = board.people.some(p => p.name === to && p.state === "waiting") || to === "core"
    const stroke = direct ? c.fg : muted ? c.wire : c.dim
    shapes.push({ kind: "path", d, stroke, strokeWidth: direct ? 1.4 : 1, dash: muted ? [2, 5] : undefined },
      { kind: "circle", center: [u, v], radius: 2, fill: stroke })
  }
  const latest = board.posts.slice().reverse().find(p => p.kind === "message" && p.to.length === 1 && points.has(p.from) && points.has(p.to[0]))
  for (const p of board.people) {
    for (const id of p.after.length ? p.after : ["core"]) connect(id, p.name)
    if (!board.people.some(o => o.after.includes(p.name))) connect(p.name, "core")
  }
  if (latest) connect(latest.from, latest.to[0], true)
  const core = view.Handler(() => open("core", false))
  const nodes = board.people.map((p, i) => {
    const { x, y, w, h } = points.get(p.name)!
    const active = p.state === "working", stack = h > 70
    const color = active ? c.fg : p.state === "waiting" ? c.dim : c.text
    const press = view.Handler(() => open(p.name, false))
    const status = p.activity || labels[p.state]
    const textWidth = stack ? w - 6 : w - 47
    return ui.dropZone({ group, key: "drop-" + p.name, w, h, disabled: !live, pin: { left: x - w / 2, top: y - h / 2 },
      onDrop: view.Handler(() => open(p.name, true)) }, [ui.frame({
      key: "member-" + p.name, w, h, direction: stack ? "col" : "row", align: "center", justify: "center", gap: stack ? 6 : 8,
      label: `${p.role}, ${p.focus}. ${status}`, help: `@${p.name} · ${status}`, role: "button", focusable: true,
      radius: 13, fill: active ? c.active : c.card, border: active ? c.dim : c.line, hover: c.hover,
      onPress: press, keys: ["Enter"], onKey: press, cursor: "pointer", enter: view.reducedMotion ? undefined : "fade slide-up",
    }, [bot(i, color, stack ? 22 : 24, active && !view.reducedMotion),
      ui.col({ w: textWidth, gap: 3 }, [
        ui.text(p.role, { size: stack ? 11 : 12, color, weight: "semibold", truncate: true, textAlign: stack ? "center" : "start", w: "full" }),
        ui.text(p.focus, { size: 11, color: active ? c.text : c.dim, truncate: true, textAlign: stack ? "center" : "start", w: "full" }),
      ]),
      p.state === "done" && ui.icon("check", { size: 11, color: c.text, pin: { top: 6, right: 6 } }),
      (p.state === "error" || p.state === "stopped") && ui.text("!", { color: c.fg, pin: { top: 4, right: 7 } }),
    ])])
  })
  return ui.canvas({ w: width, h: height, viewBox: [width, height], shapes }, [
    ui.dragItem({ group, data: "core", disabled: !live, w: 80, h: 80, pin: { left: width / 2 - 40, top: 4 } }, [
      ui.frame({ key: "member-core", role: "button", label: "Координатор", help: live ? "Перетащи к агенту, чтобы дать поручение" : "Координатор",
        cursor: live ? "grab" : "pointer", focusable: true, keys: ["Enter"], onKey: core, onPress: core }, [pilot(view, live)]),
    ]), ...nodes,
  ])
}
