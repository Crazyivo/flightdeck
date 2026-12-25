import ui from "@opencode/ui"
import { grouped, parseTokens } from "./budget"
import type { Settings, Preset } from "./budget"

export type Run = {
  sessionID: string; started: number; label: string; phase: string; active: boolean; used: number; limit: number
  members: number; team: number; steps: number; fixes: number; preset: string; plan?: string[]; note?: string
}
type Controls = { editor: Editor; editing: boolean; saving: boolean; choose: (id: Preset) => void; saveCustom: () => void }
export type State = Settings & { sessionID: string; run?: Run }
const strong = "text-strong", muted = "text-base"
const row = { w: "full", align: "center", gap: 8 } as const
const rule = () => ui.box({ w: "full", h: 1, fill: "border-weak" })
const count = (n: number) => n >= 1e6 ? `${String(Math.round(n / 10000) / 100).replace(".", ",")} млн` : n >= 10000 ? `${String(Math.round(n / 100) / 10).replace(".", ",")} тыс.` : String(n)
const text = (s: string) => ui.text(s, { w: "full", wrap: true, lineHeight: 17, size: 12, color: muted })

function compass() {
  return ui.canvas({ w: 17, h: 17, viewBox: [20, 20], shapes: [
    { kind: "circle", center: [10, 10], radius: 8.2, stroke: strong, strokeWidth: 1.3 },
    { kind: "path", d: "M14.6 5.4 11.7 11.7 5.4 14.6 8.3 8.3Z M9.2 9.2 7.6 12.4 10.8 10.8Z", fill: strong, fillRule: "evenodd" },
  ] })
}
export function strip(view: View, state: State | undefined, error: boolean, narrow: boolean, open: () => void) {
  const run = state?.run, press = view.Handler(open)
  const limit = state?.budgets[state.preset]?.tokens
  const summary = run ? `${count(run.used)} / ${count(run.limit)}` : limit ? `До ${count(limit)}` : ""
  const phase = error ? "Нет связи" : run?.label ?? (state ? "План → Работа → Проверка" : "Подключение…")
  const steps = run?.phase === "plan" ? 1 : ["work", "fix"].includes(run?.phase ?? "") ? 2 : ["check", "passed", "failed"].includes(run?.phase ?? "") ? 3 : 0
  return ui.row({ w: "full", pb: 5 }, [
    ui.frame({ key: "ap-open", role: "button", label: `AutoPilot · ${phase} · ${summary}`, help: "План, ход работы и бюджет задачи",
      direction: "row", ...row, h: 32, px: 10, radius: 8, fill: "surface-1", hover: "surface-hover", press: "surface-press",
      focusable: true, keys: ["Enter", "Space"], onPress: press, onKey: press }, [
      compass(), !narrow && ui.text("AutoPilot", { color: strong, size: 12, weight: "medium" }),
      !narrow && !!steps && ui.row({ gap: 2 }, [1, 2, 3].map(i => ui.box({ w: 10, h: 3, radius: 2, fill: i <= steps ? strong : "border-base" }))),
      ui.text(phase, { size: 12, color: muted, grow: 1, minW: 0, truncate: true }),
      !error && ui.text(summary, { color: strong, size: 12, tabular: true }), ui.icon("chevron-down", { color: muted, size: 14 }),
    ]),
  ])
}

export function details(view: View, width: number, state: State | undefined, error: boolean, controls: Controls,
  launch: (key: string) => void, retry: () => void, plugins: { mission: boolean; meter: boolean }) {
  const { editor, editing, saving, choose, saveCustom } = controls
  const run = state?.run, selected = editing ? "custom" : state?.preset, budget = state && state.budgets[state.preset]
  const input = editor.Text(), tokens = parseTokens(input)
  const saved = state?.preset === "custom" && tokens === budget?.tokens
  const invalid = !!input.trim() && !tokens
  const heading = (s: string) => ui.text(s, { size: 13, weight: "medium", color: strong, grow: 1, minW: 0, truncate: true })
  return ui.col({ w: width, pad: 15, gap: 12, radius: 14, fill: "bg-base", border: "border-weak", borderWidth: 1, shadow: "floating" }, [
    ui.row(row, [compass(), ui.text("AutoPilot", { grow: 1, size: 16, weight: "semibold", color: strong }),
      ui.text(run?.label ?? "Новая задача", { color: muted, size: 12 })]),
    error && ui.row(row, [heading("Нет связи с AutoPilot"), ui.button({ key: "ap-retry", variant: "outline", size: "small", text: "Повторить", onPress: retry })]),
    run ? ui.col({ w: "full", gap: 8 }, [
      ui.row(row, [heading(`Шагов: ${run.steps}   ·   Исправлений: ${run.fixes}`),
        ui.text(`${count(run.used)} / ${count(run.limit)}`, { color: strong, size: 12, tabular: true })]),
      ui.row({ w: "full", h: 4, radius: 2, clip: true, fill: "surface-2" }, [
        ui.box({ w: Math.max(1, (width - 30) * Math.min(1, run.used / run.limit)), h: 4, radius: 2, fill: strong }),
      ]),
      !!run.members && text(`Swarm: ${run.members}  ·  На команду ушло ${count(run.team)} токенов`),
      ...(run.plan ?? []).map((s, i) => ui.row({ ...row, gap: 10 }, [
        ui.text("0" + (i + 1), { size: 11, tabular: true, color: muted }),
        ui.text(s, { grow: 1, minW: 0, color: strong, size: 12, truncate: true, help: s }),
      ])),
      !!run.note && ui.text(run.note, { size: 12, w: "full", color: muted, truncate: true, help: run.note }),
    ]) : text("Опиши цель в чате. AutoPilot составит план, выполнит работу и проверит результат. Для параллельных задач включи Swarm."),
    rule(),
    ui.row(row, [heading(run ? "Бюджет следующей задачи" : "Бюджет задачи"), ui.text("В этом проекте", { size: 11, color: muted })]),
    state && budget && ui.col({ w: "full", gap: 9 }, [
      ui.row({ ...row, gap: 4, pad: 3, radius: 9, fill: "surface-2" }, (["million", "five", "custom"] as const).map(id => {
        const on = id === selected, press = view.Handler(() => { if (!saving && (!on || id === "custom")) choose(id) })
        const caption = id === "custom" ? "Свой" : count(state.budgets[id].tokens)
        return ui.frame({ key: "ap-" + id, grow: 1, w: 0, h: 30, center: true, radius: 6, role: "button", label: "Бюджет " + caption,
          disabled: saving, focusable: true, keys: ["Enter", "Space"], onPress: press, onKey: press,
          fill: on ? strong : undefined, hover: on ? strong : "surface-hover" }, [
          ui.text(caption, { size: 12, color: on ? "bg-base" : muted, weight: "medium", tabular: true }),
        ])
      })),
      selected === "custom" && ui.row(row, [
        ui.field({ key: "ap-tokens", editor, grow: 1, minW: 0, label: "Количество токенов", placeholder: "2 500 000 или 2,5 млн",
          readOnly: saving, invalid, onSubmit: saveCustom }),
        ui.button({ key: "ap-save", text: saved ? "Сохранено" : "Сохранить", disabled: !tokens || saved || saving, onPress: saveCustom }),
      ]),
      selected === "custom" && invalid && text("Укажи больше нуля. Например: 2 500 000 или 2,5 млн."),
      selected === "custom" && !saved && text(`Лимит до сохранения: ${grouped(budget.tokens)}`),
      text(`До ${budget.steps} шагов модели · Исправлений: ${budget.fixes}. Учитываются кэш и Swarm. Расход известен после ответа, поэтому возможен перерасход.`),
    ]),
    !!state?.sessionID && (plugins.mission || plugins.meter || !!run?.members) && ui.row({ ...row, wrap: true }, [
      plugins.mission && ui.button({ key: "ap-mission", variant: "outline", size: "small", text: "Mission Control", icon: "arrow-up-right", onPress: () => launch("mission-control") }),
      plugins.meter && ui.button({ key: "ap-meter", variant: "outline", size: "small", text: "Token Meter", onPress: () => launch("token-meter") }),
      !!run?.members && ui.button({ key: "ap-swarm", variant: "ghost", size: "small", text: "Swarm", onPress: () => launch("swarm") }),
    ]),
  ])
}
