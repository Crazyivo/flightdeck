import ui from "@opencode/ui"
import { acceptsNote, workerStatus } from "./state"
import type { Board, Person } from "./state"

export const palette = (dark: boolean) => dark ? {
  bg: "#161616", field: "#0E0E0E", card: "#1C1C1C", active: "#272727", hover: "#303030", fg: "#F5F5F5",
  text: "#D1D1D1", dim: "#A6A6A6", line: "#333333", wire: "#696969", muted: "#222222", grid: "#323232",
} as const : {
  bg: "#FFFFFF", field: "#F7F7F7", card: "#FFFFFF", active: "#EFEFEF", hover: "#E6E6E6", fg: "#171717",
  text: "#333333", dim: "#606060", line: "#DCDCDC", wire: "#949494", muted: "#F2F2F2", grid: "#DADADA",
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
  "M1 1h2v2h2V2h4v1h2V1h2v4h1v4h-2v1H9v1H5v-1H2V9H0V5h1zM3 5v3h3V5zm5 0v3h3V5z",
]

export function bot(index: number, color: Color, size = 23, moving = false) {
  return ui.canvas({ w: size, h: size, viewBox: [14, 12], crisp: true,
    loop: moving ? `slide:${2.3 + index * .14}:0:-0.09` : undefined,
    shapes: [{ kind: "path", d: robots[index % robots.length], fill: color, fillRule: "evenodd" }] })
}

export function pilot(view: View, moving: boolean, size = 80) {
  const c = palette(view.dark)
  const animate = moving && !view.reducedMotion
  return ui.canvas({ w: size, h: size, viewBox: [100, 100], center: true, shapes: [
    { kind: "circle", center: [50, 50], radius: 45, fill: c.field, stroke: c.line, strokeWidth: 1 },
    { kind: "circle", center: [50, 50], radius: 36, fill: c.muted, stroke: c.dim, strokeWidth: 1 },
    { kind: "path", d: "M46 31h8v4h-8zM36 37h28v4h4v4h4v12h-4v4h-4v4H36v-4h-4v-4h-4V45h4v-4h4zM36 45v12h28V45zM42 65h4v4h-4zm12 0h4v4h-4z", fillRule: "evenodd", fill: c.fg },
  ] }, [
    ui.canvas({ w: size, h: size, pin: { top: 0, left: 0 }, viewBox: [100, 100], loop: animate ? "spin:14" : undefined, shapes: [
      { kind: "circle", center: [50, 50], radius: 48, stroke: c.wire, strokeWidth: 3, dash: [1, 3.71] },
      { kind: "arc", center: [50, 50], radius: 41, startAngle: -2.7, endAngle: -1.55, stroke: c.fg, strokeWidth: 1.6 },
      { kind: "arc", center: [50, 50], radius: 41, startAngle: .44, endAngle: 1.59, stroke: c.fg, strokeWidth: 1.6 },
    ] }),
    ui.canvas({ w: size * .18, h: size * .06, viewBox: [18, 6], loop: animate ? "slide:3:0.12:0" : undefined,
      shapes: [{ kind: "rect", rect: [0, 1, 5, 5], fill: c.fg }, { kind: "rect", rect: [13, 1, 5, 5], fill: c.fg }] }),
  ])
}

type Palette = ReturnType<typeof palette>
type Open = (name: string, focus: boolean) => void
const group = "swarm-task"

function coordinator(view: View, live: boolean, open: Open, x: number, y: number, size: number) {
  const press = view.Handler(() => open("core", false))
  return ui.dragItem({ group, data: "core", disabled: !live, w: size, h: size, pin: { left: x - size / 2, top: y - size / 2 } }, [
    ui.frame({ key: "member-core", role: "button", label: "Координатор", help: live ? "Перетащи к агенту, чтобы дать поручение" : "Координатор",
      cursor: live ? "grab" : "pointer", focusable: true, keys: ["Enter", "Space"], onKey: press, onPress: press }, [pilot(view, live, size)]),
  ])
}

export function mark(state: Person["state"], color: Color, size = 14) {
  const d = {
    working: "M1 8v4M5 4v12M9 1v18M13 5v10M17 7v6",
    done: "M2 10l5 5L18 4", waiting: "M6 4v12M14 4v12", stopped: "M4 4h12v12H4z", error: "M10 2v10M10 16v1",
  }[state]
  return ui.canvas({ w: size, h: size, viewBox: [20, 20], shapes: [
    { kind: "path", d, stroke: color, strokeWidth: state === "waiting" ? 3.5 : 2.1, cap: "round", join: "round" },
  ] })
}

function avatar(view: View, p: Person, index: number, size: number) {
  const c = palette(view.dark), active = p.state === "working", waiting = p.state === "waiting"
  const light = waiting || p.state === "error"
  const badge = Math.round(size * .37)
  return ui.canvas({ w: size, h: size, viewBox: [64, 64], center: true, shapes: [
    { kind: "circle", center: [32, 32], radius: 31, fill: c.field, stroke: active || light ? c.text : c.line,
      strokeWidth: 1, dash: waiting ? [2.5, 3.5] : undefined },
    { kind: "circle", center: [32, 32], radius: 27, fill: active ? c.fg : c.card },
  ] }, [
    bot(index, active ? c.field : p.state === "done" ? c.dim : c.fg, Math.round(size * .48)),
    ui.frame({ w: badge, h: badge, pin: { bottom: 0, right: 0 }, radius: badge / 2, center: true,
      fill: light ? c.fg : c.bg, border: light ? c.field : c.wire }, [mark(p.state, light ? c.bg : c.fg, Math.round(badge * .54))]),
  ])
}

// Keep positions stable across status changes. The outer rows curve in towards the hub.
export function orbit(count: number, width: number, available: number) {
  const size = width < 340 || (count > 6 && available < 420) ? 44 : width < 460 || (count > 6 && available < 560) ? 52 : 60
  const rows = Math.ceil(count / 2), label = 40
  const hub = width < 280 ? 60 : width < 340 ? 72 : width < 460 ? 86 : 100
  const height = Math.max(200, (size + label + 10) * rows + 18, Math.min(available, [0, 304, 390, 460, 558, 624][rows]))
  const mid = Math.round((height - label) / 2), x = Math.round(width * (count === 1 ? .265 : .5))
  const span = mid - size / 2 - 16
  const inner = Math.min(width * .18, (width - Math.max(84, hub)) / 4)
  const points = Array.from({ length: count }, (_, i) => {
    const left = count > 1 && i % 2 === 0
    const n = left ? rows : Math.floor(count / 2)
    const t = n <= 1 ? 0 : (2 * Math.floor(i / 2) / (n - 1) - 1) * (n === rows ? 1 : .84)
    const y = mid + Math.round(t * span)
    // Keep 30 pt on either side of a short label plus a 2 pt gap to the hub or its caption.
    const clearance = Math.abs(y - mid) < (hub + size) / 2 + label ? Math.max(hub / 2, 42) : 0
    const inset = count === 1 ? x : Math.min(Math.round(inner + t * t * (width * .23 - inner)), Math.floor(width / 2) - clearance - 32)
    const cx = left ? inset : width - inset
    const half = Math.min(71, inset - 2, Math.abs(cx - x) - clearance - 2)
    return { x: cx, y, w: 2 * half, h: size + label }
  })
  return { x, y: mid, height, hub, size, points }
}

function grid(c: Palette, width: number, height: number): CanvasOp[] {
  const dots: CanvasOp[] = []
  for (let y = 10; y < height; y += 20) {
    dots.push({ kind: "line", from: [width / 2 % 20, y], to: [width, y], color: c.grid, width: 1.6, cap: "round", dash: [.2, 19.8] })
  }
  return dots
}

export function standby(view: View, width: number, moving: boolean) {
  const c = palette(view.dark), height = 240
  const shapes = grid(c, width, height)
  for (const radius of [68, 96]) shapes.push({ kind: "circle", center: [width / 2, 120], radius, stroke: c.line, strokeWidth: 1, dash: [2, 5] })
  return ui.canvas({ w: width, h: height, center: true, shapes }, [pilot(view, moving, 106)])
}

export function swarm(view: View, board: Board, width: number, available: number, open: Open, selected?: string) {
  const c = palette(view.dark), live = board.phase === "running"
  const { x, y, height, hub, size, points } = orbit(board.people.length, width, available)
  const shapes = grid(c, width, height)
  const signals: UiNode[] = []
  const nodes = board.people.map((p, i) => {
    const point = points[i], sign = Math.sign(point.x - x)
    const start = point.x - sign * (size / 2 + 3), bend = (x + start) / 2
    const active = p.state === "working", waiting = p.state === "waiting"
    const stroke = active ? c.dim : waiting ? c.wire : c.line
    const d = `M${start} ${point.y}C${bend} ${point.y} ${bend} ${y} ${x} ${y}`
    shapes.push({ kind: "path", d, stroke, strokeWidth: active ? 1.4 : 1.1, dash: active ? undefined : waiting ? [4, 5] : [1.5, 4] },
      { kind: "circle", center: [start, point.y], radius: 2.3, fill: active ? c.fg : c.wire })
    if (selected === p.name) shapes.push({ kind: "circle", center: [point.x, point.y], radius: size / 2 + 3, stroke: c.fg, strokeWidth: 1.5 })
    // The tangent at the midpoint of this cubic is proportional to (dx, 2 * dy).
    if (active) {
      const dx = start - x, dy = 2 * (point.y - y)
      const distance = Math.hypot(dx, dy)
      const travel = Math.min(.012, 2.3 / distance)
      signals.push(ui.box({ w: 5, h: 5, radius: 3, fill: c.fg, pin: { left: bend - 2.5, top: (y + point.y) / 2 - 2.5 },
        loop: live && !view.reducedMotion ? `slide:${2.3 + i * .15}:${dx * travel}:${dy * travel}` : undefined }))
    }
    const press = view.Handler(() => open(p.name, false)), status = workerStatus(board, p)
    const { w, h } = point
    const title = w < 92 || board.people.some(o => o !== p && o.role === p.role) ? p.focus : p.role
    const label = `${p.role} · ${p.focus} · ${status.text}${p.effort ? ' · ' + p.effort.toUpperCase() : ''}`
    return ui.dropZone({ key: "drop-" + p.name, group, disabled: !live || !acceptsNote(p), w, h,
      pin: { left: point.x - w / 2, top: point.y - size / 2 }, onDrop: view.Handler(() => open(p.name, true)) }, [
      ui.frame({ key: "member-" + p.name, w, h, align: "center", direction: "col", radius: 10, hover: view.dark ? "#FFFFFF0D" : "#0000000A",
        label, help: `@${p.name} · ${label}`, role: "button", cursor: "pointer", focusable: true, keys: ["Enter", "Space"], onPress: press, onKey: press,
        pressScale: view.reducedMotion ? 1 : .97 }, [
        avatar(view, p, i, size),
        ui.text(title, { mt: 5, size: width < 360 ? 11 : 12, lineHeight: 17, w: "full", textAlign: "center", weight: "semibold", color: p.state === "done" ? c.text : c.fg, truncate: true }),
        ui.text(status.short, { size: 11, lineHeight: 16, w: "full", textAlign: "center", color: c.dim, truncate: true }),
      ]),
    ])
  })
  return ui.canvas({ key: "swarm-orbit", w: width, h: height, viewBox: [width, height], shapes }, [
    ...signals, ...nodes, coordinator(view, live, open, x, y, hub),
    ui.frame({ pin: { left: x - 42, top: y + hub / 2 + 4 }, w: 84, center: true, fill: selected === "core" ? c.active : c.field, radius: 4 }, [
      ui.text("Координатор", { weight: "semibold", size: width < 360 ? 11 : 12, color: c.fg }),
    ]),
  ])
}

type Point = { x: number; y: number; w: number; h: number }

// Reassignments can introduce dependencies on people added later. Keep the server's
// order within a level, and still render a malformed legacy cycle in a final row.
function layout(people: Person[], width: number) {
  const levels: Person[][] = []
  let pending = people
  while (pending.length) {
    const ready = pending.filter(p => !pending.some(o => p.after.includes(o.name)))
    if (!ready.length) { levels.push(pending); break }
    levels.push(ready)
    pending = pending.filter(p => !ready.includes(p))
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
      const h = w < 133 ? 96 : 72
      row.forEach((p, j) => points.set(p.name, {
        x: Math.round(width / 2 + (j - (row.length - 1) / 2) * space), y: top + h / 2, w, h,
      }))
      top += h + 56
    }
  }
  return { points, height: top - 26 }
}

export function graph(view: View, board: Board, width: number, open: Open, selected?: string) {
  const c = palette(view.dark), { points, height } = layout(board.people, width)
  const shapes = grid(c, width, height)
  const live = board.phase === "running"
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
    if (p.helping && p.state === "working") connect(p.name, p.helping, true)
    if (!board.people.some(o => o.after.includes(p.name))) connect(p.name, "core")
  }
  if (latest) connect(latest.from, latest.to[0], true)
  const nodes = board.people.map((p, i) => {
    const { x, y, w, h } = points.get(p.name)!
    const active = p.state === "working", stack = w < 133
    const color = active ? c.fg : p.state === "waiting" ? c.dim : c.text
    const press = view.Handler(() => open(p.name, false))
    const status = workerStatus(board, p)
    const textWidth = stack ? w - 6 : w - 47
    return ui.dropZone({ group, key: "drop-" + p.name, w, h, disabled: !live || !acceptsNote(p), pin: { left: x - w / 2, top: y - h / 2 },
      onDrop: view.Handler(() => open(p.name, true)) }, [ui.frame({
      key: "member-" + p.name, w, h, direction: stack ? "col" : "row", align: "center", justify: "center", gap: stack ? 6 : 8,
      label: `${p.role}, ${p.focus}. ${status.text}`, help: `@${p.name} · ${p.focus} · ${status.text}`, role: "button", focusable: true,
      radius: 13, fill: active ? c.active : c.card, border: p.name === selected ? c.fg : active ? c.dim : c.line, hover: c.hover,
      onPress: press, keys: ["Enter", "Space"], onKey: press, cursor: "pointer", enter: view.reducedMotion ? undefined : "fade slide-up",
    }, [bot(i, color, stack ? 22 : 24, active && live && !view.reducedMotion),
      ui.col({ w: textWidth, gap: 2 }, [
        ui.text(p.role, { size: stack ? 11 : 12, color, weight: "semibold", truncate: true, textAlign: stack ? "center" : "start", w: "full" }),
        ui.text(p.focus, { size: 11, color: active ? c.text : c.dim, truncate: true, textAlign: stack ? "center" : "start", w: "full" }),
        ui.text(active && p.helping ? `→ @${p.helping}` : status.short, { size: 11, color: c.dim, truncate: true, textAlign: stack ? "center" : "start", w: "full" }),
      ]),
      p.state === "done" && ui.icon("check", { size: 11, color: c.text, pin: { top: 6, right: 6 } }),
      (p.state === "error" || p.state === "stopped") && ui.text("!", { color: c.fg, pin: { top: 4, right: 7 } }),
    ])])
  })
  return ui.canvas({ key: "swarm-links", w: width, h: height, viewBox: [width, height], shapes }, [coordinator(view, live, open, width / 2, 44, 80), ...nodes])
}
