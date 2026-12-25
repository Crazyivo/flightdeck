export type Preset = "million" | "five" | "custom"
type Budget = { tokens: number; steps: number; fixes: number }
export type Settings = { preset: Preset; budgets: { million: Budget; five: Budget; custom?: Budget } }

export const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f")

// Parse decimal millions as digits so an exact token count is never rounded.
export function parseTokens(text: string): number | undefined {
  const value = text.trim().toLowerCase()
  const millions = /^(\d+)(?:[.,](\d{1,6}))?\s*(?:млн\.?|м|m)$/.exec(value)
  let n: number
  if (millions) n = Number(millions[1] + (millions[2] ?? "").padEnd(6, "0"))
  else {
    if (!/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)$/.test(value)) return
    n = Number(value.replace(/\s/g, ""))
  }
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
