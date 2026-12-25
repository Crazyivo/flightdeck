export type Tokens = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export type Step = {
  id?: string
  model?: { id: string; providerID: string }
  time: { created: number; firstToken?: number; streamed?: number; completed?: number }
  tokens?: Tokens
  content?: { type: string; text?: string }[]
}

export type Usage = { tokens?: Tokens; time?: { busy?: number; idle?: number } }
export type Rate = { value: number; estimated: boolean }
export type ModelRow = {
  model: string; provider: string; steps: number; count: number; ms: number; estimated: boolean
}

export function total(t: Tokens) {
  return (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
}

export function hitRate(t?: Tokens) {
  if (t?.input == null || t.cache?.read == null) return "—"
  const input = t.input + t.cache.read + (t.cache.write ?? 0)
  return input > 0 ? Math.round(100 * t.cache.read / input) + "%" : "—"
}

export function grouped(n?: number) {
  if (n == null) return "—"
  const digits = String(Math.round(n))
  let result = ""
  for (let i = 0; i < digits.length; i++) {
    if (i && (digits.length - i) % 3 === 0) result += "\u202f"
    result += digits[i]
  }
  return result
}

export function short(n: number) {
  if (n < 10000) return grouped(n)
  const unit = n >= 999950000 ? 1e9 : n >= 999950 ? 1e6 : 1e3
  const value = Math.round(10 * n / unit) / 10
  return String(value).replace(".", ",") + (unit === 1e9 ? " млрд" : unit === 1e6 ? " млн" : " тыс.")
}

export function speedLabel(rate?: Rate) {
  if (!rate) return "—"
  const n = rate.value
  return (rate.estimated ? "≈" : "") + (n < 0.1 ? "<0,1" : String(n < 10 ? Math.round(n * 10) / 10 : Math.round(n)).replace(".", ","))
}

export function latency(ms?: number) {
  if (ms == null || ms < 0) return "—"
  return (ms < 100 ? "<0,1" : String(Math.round(ms / 100) / 10).replace(".", ",")) + " с"
}

function two(n: number) {
  return n < 10 ? "0" + n : String(n)
}

// One execution spans all model steps, tool calls and waits. Read the server's original
// timestamps even after switching chats; the UI clock only triggers redraws.
export function taskTime(time: Usage["time"], now: number) {
  const start = time?.busy
  const end = time?.idle
  if (start == null) return { running: false, text: "—" }
  const running = end == null || end < start
  const seconds = Math.max(0, Math.floor(((running ? now : end) - start) / 1000))
  const hours = Math.floor(seconds / 3600)
  const text = (hours ? hours + ":" : "") + two(Math.floor(seconds / 60) % 60) + ":" + two(seconds % 60)
  return { running, text }
}

// A local calendar day can be shorter or longer than 24 hours at a UTC offset change.
const DAY = 86400000
export function calendar(now: number, offsetSeconds: (ms: number) => number) {
  const day = Math.floor((now + offsetSeconds(now) * 1000) / DAY)
  function midnight(ago: number) {
    const wall = (day - ago) * DAY
    const guess = wall - offsetSeconds(wall) * 1000
    return wall - offsetSeconds(guess) * 1000
  }
  const labels = ["Чт", "Пт", "Сб", "Вс", "Пн", "Вт", "Ср"] // Unix epoch: Thursday
  const days = []
  for (let i = 6; i >= 0; i--) {
    days.push({ label: labels[(day - i) % 7], from: midnight(i), to: i ? midnight(i - 1) : undefined })
  }
  return { days, month: midnight(29) }
}

// `completed` also includes time spent executing tools after generation stopped.
export function measure(step: Step) {
  const { tokens, time } = step
  if (!tokens || !time?.streamed) return
  const reasoning = tokens.reasoning ?? 0
  const count = (tokens.output ?? 0) + reasoning
  if (count <= 0) return
  const elapsed = time.streamed - (time.firstToken ?? time.streamed)
  let visible = 0
  if (reasoning) {
    for (const part of step.content ?? []) {
      if (part.type === "reasoning") visible += part.text?.length ?? 0
    }
  }
  // A buffered burst (e.g. 200 tokens delivered in 80 ms) measures delivery, not decoding.
  // For sub-quarter-second bursts over 500 tok/s use the end-to-end estimate instead.
  const burst = elapsed < 250 && count * 1000 > elapsed * 500
  const estimated = elapsed <= 0 || burst || count > elapsed * 3 || visible < reasoning
  const ms = estimated ? time.streamed - time.created : elapsed
  if (ms > 0) return { count, ms, value: count * 1000 / ms, estimated }
}

export function lastRate(steps: Step[]): Rate | undefined {
  for (const step of steps) {
    const rate = measure(step)
    if (rate) return rate
  }
}

export function collectModels(rows: ModelRow[], steps: Step[]) {
  for (const step of steps) {
    const model = step.model?.id
    const provider = step.model?.providerID
    const sample = measure(step)
    if (!sample || !model || !provider || !step.time.completed) continue
    let row = rows.find(r => r.model === model && r.provider === provider)
    if (!row) {
      row = { model, provider, steps: 0, count: 0, ms: 0, estimated: false }
      rows.push(row)
    }
    row.count += sample.count
    row.ms += sample.ms
    row.steps++
    if (sample.estimated) row.estimated = true
  }
}

// Weight by actual generation time, so a short burst cannot dominate the result.
export function modelSpeed(row: ModelRow) {
  return row.count * 1000 / row.ms
}

// Keep a numeric estimate only. Providers report final usage after the step.
export function estimate(chunk: string) {
  let count = 0
  for (let i = 0; i < chunk.length; i++) {
    const c = chunk.charCodeAt(i)
    if (c >= 0xdc00 && c <= 0xdfff) continue
    if (c >= 0x2e80) count += 1
    else if (c >= 0x400 && c <= 0x52f) count += 0.4
    else if (c <= 32 || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) count += 0.23
    else count += 0.5
  }
  return count
}
