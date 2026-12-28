export type Tokens = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export type Step = {
  id?: string
  model?: Model
  cost?: number
  error?: unknown
  agent?: string
  time: { created: number; firstToken?: number; streamed?: number; completed?: number }
  tokens?: Tokens
  content?: { type: string; text?: string }[]
}

export type Model = { id: string; providerID: string; variant?: string }
export type Usage = { model?: Model; cost?: number; tokens?: Tokens; time?: { busy?: number; idle?: number } }
export type ModelUsage = Usage & { model: Model; steps: number }
export type Stats = Usage & { models?: ModelUsage[]; sessions?: number; subagents?: number; prompts?: number; steps?: number; activity?: { date: string; steps: number }[] }
type Rates = { input: number; output: number; read: number; write: number; reasoning?: number; cacheFallback?: boolean }
export type Tariff = Rates & { source?: string; tiers?: (Rates & { over: number })[] }
export type Prices = Record<string, Tariff>
export type Amount = { usd: number; unknown: number; known: number; saved: number; savingsKnown: boolean; estimated?: boolean }
export type Rate = { value: number; estimated: boolean }
export type ModelRow = {
  model: string; provider: string; variant: string; steps: number; count: number; ms: number; estimated: boolean
  wait: number; waits: number; failed: number; attempts: number
}

export const modelKey = (model: Model) => `${model.providerID.length}:${model.providerID}/${model.id}`
export const rateKeys = ["input", "output", "read", "write"] as const
export function parseTariff(fields: string[]): Tariff | undefined {
  const values = fields.map(text => text.trim().replace(",", "."))
  if (values.length !== 4 || values.some(s => !/^\d{1,7}(\.\d{1,9})?$/.test(s))) return
  return { input: Number(values[0]), output: Number(values[1]), read: Number(values[2]), write: Number(values[3]) }
}

export const emptyAmount = (): Amount => ({ usd: 0, unknown: 0, known: 0, saved: 0, savingsKnown: false })
export function addAmount(a: Amount, b: Amount) {
  a.usd += b.usd; a.unknown += b.unknown; a.known += b.known
  a.saved += b.saved; a.savingsKnown ||= b.savingsKnown
  if (b.estimated) a.estimated = true
  return a
}

// The server also returns 0 for unpriced models. Only an explicit tariff
// (including a deliberate zero) or a positive receipt establishes a price.
export function charge(item: Pick<Usage, "model" | "cost" | "tokens">, prices: Prices, singleStep = false): Amount {
  const bill = emptyAmount(), t = item.tokens, base = item.model && prices[modelKey(item.model)]
  const receipt = item.cost != null && item.cost > 0 && Number.isFinite(item.cost) ? item.cost : 0
  if (t && base && total(t) > 0) {
    const read = t.cache?.read ?? 0, write = t.cache?.write ?? 0
    // A cumulative token count is not the prompt size of one request.
    const context = (t.input ?? 0) + read + write
    let rate: Rates = base
    if (singleStep && base.tiers) for (const tier of base.tiers) if (context > tier.over) rate = tier
    bill.saved = (read * (rate.input - rate.read) + write * (rate.input - rate.write)) / 1e6
    bill.savingsKnown = true
    bill.estimated = !receipt
    bill.usd = receipt || ((t.input ?? 0) * rate.input + (t.output ?? 0) * rate.output +
      (t.reasoning ?? 0) * (rate.reasoning ?? rate.output) + read * rate.read + write * rate.write) / 1e6
    bill.known = 1
  } else if (receipt) {
    bill.usd = receipt; bill.known = 1
  } else if (t && total(t)) bill.unknown = 1
  return bill
}

export function expenses(stats: Stats | undefined, prices: Prices) {
  if (!stats?.models?.length) return charge(stats ?? {}, prices)
  const amount = emptyAmount()
  let accounted = 0, receipts = 0
  for (const model of stats.models) {
    const line = charge(model, prices, model.steps === 1)
    addAmount(amount, line)
    if (!line.estimated) receipts += line.usd
    if (model.tokens) accounted += total(model.tokens)
  }
  if (stats.tokens && total(stats.tokens) > accounted) amount.unknown++
  // Some servers provide only a positive total. Prefer that receipt over a
  // computed price, but keep estimates for models outside a partial subtotal.
  if (stats.cost && Number.isFinite(stats.cost) && stats.cost > 0 && (!receipts || stats.cost > amount.usd)) {
    amount.usd = stats.cost; amount.known = Math.max(1, amount.known); amount.estimated = false
  }
  return amount
}

export function dollars(n: number) {
  if (!Number.isFinite(n) || n < 0) return "—"
  if (n > 0 && n < .0001) return "<$0,0001"
  const unit = n > 0 && n < .01 ? 10000 : 100
  const value = Math.round(n * unit), whole = Math.floor(value / unit)
  return "$" + grouped(whole) + "," + String(unit + value % unit).slice(1)
}
export function money(amount?: Amount) {
  if (!amount?.known || amount.unknown && !amount.usd) return "—"
  return (amount.unknown ? "от " : amount.estimated ? "≈" : "") + dollars(amount.usd)
}
export function change(now: number, before: number) {
  if (!before) return now ? "—" : "0%"
  const percent = Math.round(100 * (now - before) / before)
  return (percent > 0 ? "+" : "") + percent + "%"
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
  // Derive the month without assuming Date or Intl are available in the GUI VM.
  const z = day + 719468, era = Math.floor(z / 146097), doe = z - era * 146097
  const y = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const doy = doe - (365 * y + Math.floor(y / 4) - Math.floor(y / 100))
  const m = Math.floor((5 * doy + 2) / 153), elapsed = doy - Math.floor((153 * m + 2) / 5)
  const year = era * 400 + y + (m >= 10 ? 1 : 0)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const lengths = [31, 30, 31, 30, 31, 31, 30, 31, 30, 31, 31, leap ? 29 : 28]
  const previous = lengths[(m + 11) % 12]
  return { days, month: midnight(29), priorWeek: midnight(13), monthStart: midnight(elapsed), elapsed: elapsed + 1, length: lengths[m],
    priorMonth: midnight(elapsed + previous), priorEnd: midnight(elapsed + previous - Math.min(previous, elapsed + 1)) }
}

export function activityDays(now: number, activity: Stats["activity"]) {
  const last = Math.floor(now / DAY), cells = Array<number>(35).fill(0)
  for (const row of activity ?? []) {
    const [year, month, date] = row.date.split("-").map(Number)
    const y = month <= 2 ? year - 1 : year, m = month <= 2 ? month + 9 : month - 3
    const index = 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + Math.floor((153 * m + 2) / 5) + date - 1 - 719468 - last + 34
    if (index >= 0 && index < 35) cells[index] = row.steps
  }
  return cells
}

export type ChatInfo = Usage & { id: string; title?: string; agent?: string; projectID?: string; parentID?: string; metadata?: { swarmOwner?: string }; location?: { directory?: string } }
export type Group = { name: string; detail: string; count: number; tokens: number; bill: Amount; ms: number; id?: string; project?: string; prompts?: number; sessions?: number; members?: ChatInfo[]; measured?: boolean }
type Span = [number, number]
export type Activity = { start?: number; end?: number; prompts: number; spans: Span[] }

// Read timestamps only on demand. Each query is filtered by message type so
// the project view never loads tool results or a whole conversation.
export async function loadActivity(chat: ChatInfo, api: ServerService, server: string, active: () => boolean) {
  async function stamps(type: "user" | "idle") {
    const result: number[] = []
    let cursor: string | undefined
    const base = `/api/session/${api.EncodeUri(chat.id)}/message?type=${type}&limit=50&`
    while (active()) {
      const path: string = base + (cursor ? "cursor=" + api.EncodeUri(cursor) : "order=desc")
      const page = await api.RequestAsync<{ data: { time: { created: number } }[]; cursor?: { next?: string } }>("GET", path, undefined, { server, timeout: 10 })
      if (!page.ok || !page.json?.data) throw Error("timestamps")
      for (const item of page.json.data) result.push(item.time.created)
      if (page.json.data.length < 50 || !page.json.cursor?.next) return result
      if (cursor === page.json.cursor.next) throw Error("duplicate cursor")
      cursor = page.json.cursor.next
    }
    throw Error("cancelled")
  }
  const users = await stamps("user")
  return activity(chat, users, users.length ? await stamps("idle") : [])
}

// A prompt received while busy can steer the same execution. Stop at its first
// idle marker; another idle without a preceding prompt adds no time.
export function activity(chat: ChatInfo, users: number[], idle: number[]): Activity {
  const spans: Span[] = []
  users.sort((a, b) => a - b); idle.sort((a, b) => a - b)
  let i = 0
  for (const end of idle) {
    const start = users[i]
    if (start == null || start > end) continue
    spans.push([start, end])
    while (i < users.length && users[i] <= end) i++
  }
  return { start: chat.time?.busy, end: chat.time?.idle, prompts: users.length, spans }
}

export function unionTime(spans: Span[]) {
  let elapsed = 0, until = 0
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    elapsed += Math.max(0, end - Math.max(until, start))
    until = Math.max(end, until)
  }
  return elapsed
}

export function measured(chat: ChatInfo, times: Map<string, Activity>) {
  const value = times.get(chat.id)
  return value && value.start === chat.time?.busy && value.end === chat.time?.idle ? value : undefined
}

export function workTime(group: Group, times: Map<string, Activity>, now: number) {
  const spans: Span[] = []
  let prompts = 0, complete = true
  for (const chat of group.members ?? []) {
    const start = chat.time?.busy, end = chat.time?.idle
    if (start) spans.push([start, end && end >= start ? end : now])
    const value = measured(chat, times)
    if (!value) { complete = false; continue }
    for (const span of value.spans) spans.push(span)
    if (!chat.metadata?.swarmOwner && !chat.parentID) prompts += value.prompts
  }
  group.ms = unionTime(spans); group.measured = complete
  if (complete) group.prompts = prompts
}

const byCost = (a: Group, b: Group) => b.bill.usd - a.bill.usd || b.tokens - a.tokens
export function aggregate(chats: ChatInfo[], prices: Prices, now: number, owner: string, times = new Map<string, Activity>()) {
  const projects: Group[] = [], agents: Group[] = [], top: Group[] = [], seen = new Set<string>()
  const byId = new Map(chats.map(chat => [chat.id, chat]))
  const folders = new Map<string, string>()
  const teams = new Map<string, Group>()
  const roles = new Map<string, Group>()
  // Native children can inherit the worker's metadata. Their immediate parent
  // determines membership; only top-level sessions can be Swarm workers.
  const coordinators = new Set(chats.filter(c => !c.parentID && c.metadata?.swarmOwner).map(c => c.metadata!.swarmOwner!))
  function root(chat: ChatInfo) {
    const visited = new Set<string>()
    while (!visited.has(chat.id)) {
      visited.add(chat.id)
      const parent = chat.parentID || chat.metadata?.swarmOwner
      if (!parent || !byId.has(parent)) break
      chat = byId.get(parent)!
    }
    return chat.id
  }
  const team = byId.has(owner) ? root(byId.get(owner)!) : owner
  for (const chat of chats) {
    if (seen.has(chat.id)) continue
    seen.add(chat.id)
    const raw = chat.location?.directory ?? "", path = raw.split("\\").join("/").replace(/\/+$/, "")
    const directory = /^[a-z]:/i.test(path) ? path.toLowerCase() : path
    const name = path.split("/").filter(Boolean).pop() || raw || "Без проекта"
    const project = chat.projectID
    if (project) folders.set(project, folders.has(project) && folders.get(project) !== directory ? "" : directory)
    let group = projects.find(g => g.detail === directory)
    if (!group) {
      group = { name, detail: directory, count: 0, tokens: 0, bill: emptyAmount(), ms: 0, project, members: [] }
      projects.push(group)
    } else if (group.project !== project) group.project = undefined
    const tokens = chat.tokens ? total(chat.tokens) : 0, bill = charge(chat, prices)
    const start = chat.time?.busy, end = chat.time?.idle
    const ms = start ? Math.max(0, (end && end >= start ? end : now) - start) : 0
    const id = root(chat), main = byId.get(id)!, agent = chat.agent?.toLowerCase() === "autopilot" ? "AutoPilot" : chat.agent
    const role = chat.parentID ? "Подагенты" : chat.metadata?.swarmOwner ? chat.title?.startsWith("Swarm · Ревью · ") ? "Ревьюер Swarm" : "Исполнители Swarm"
      : agent === "AutoPilot" ? "AutoPilot" : coordinators.has(chat.id) ? "Координаторы Swarm" : "Основные чаты"
    let bucket = roles.get(role)
    if (!bucket) {
      bucket = { id: role, name: role, detail: "", count: 0, tokens: 0, bill: emptyAmount(), ms: 0, members: [] }
      roles.set(role, bucket)
    }
    bucket.members!.push(chat); bucket.tokens += tokens; addAmount(bucket.bill, bill)
    bucket.detail = `Сессий: ${++bucket.count}`
    if (id === team) {
      const detail = chat.parentID ? "Подагент" : chat.metadata?.swarmOwner ? "Swarm" : "Координатор"
      agents.push({ id: chat.id, count: 1, tokens, ms, bill, name: chat.id === team ? agent || "Основной чат" : chat.title?.replace(/^Swarm · /, "") || agent || "Агент", detail })
    }
    if (!chat.metadata?.swarmOwner && !chat.parentID) group.count++
    if (!chat.parentID) group.sessions = (group.sessions ?? 0) + 1
    if (!main.metadata?.swarmOwner && !main.parentID) {
      let item = teams.get(id)
      if (!item) {
        item = { id, name: main.title || "Без названия", detail: main.agent || "Чат", count: 0, tokens: 0, bill: emptyAmount(), ms: 0, members: [] }
        teams.set(id, item); top.push(item)
      }
      item.count++; item.members!.push(chat); item.tokens += tokens; addAmount(item.bill, bill)
    }
    group.members!.push(chat); group.tokens += tokens; addAmount(group.bill, bill)
  }
  for (const group of projects) if (!group.project || !group.detail || folders.get(group.project) !== group.detail) group.project = undefined
  const byRole = Array.from(roles.values())
  for (const item of [...projects, ...top, ...byRole]) workTime(item, times, now)
  return { projects: projects.sort(byCost), top: top.sort(byCost), agents: agents.sort(byCost), roles: byRole.sort(byCost) }
}

// Work from raw server messages (descending); Desktop session.cost already
// includes children. Never keep the model's content, prompts or tool payloads.
export type Entry = Pick<Step, "model" | "cost" | "time" | "tokens"> & { id: string; type: string }
export function chatCharge(chat: Usage, prices: Prices, entries?: Entry[]) {
  if (!entries?.length) return charge(chat, prices)
  const amount = emptyAmount()
  let accounted = 0
  for (const entry of entries) {
    if (entry.type !== "assistant" && entry.type !== "compaction") continue
    addAmount(amount, charge(entry, prices, true))
    if (entry.tokens) accounted += total(entry.tokens)
  }
  // Cumulative usage can include auxiliary generations with no model breakdown.
  if (chat.tokens && total(chat.tokens) > accounted) amount.unknown++
  if (chat.cost && chat.cost > 0 && Number.isFinite(chat.cost)) {
    amount.usd = chat.cost; amount.known = 1; amount.estimated = false; amount.unknown = 0
  }
  return amount
}
export function taskRows(messages: Entry[], prices: Prices, more: boolean) {
  const rows: Group[] = []
  let steps: Entry[] = []
  function finish(user?: Entry) {
    if (!steps.length) return
    const first = user ?? steps[steps.length - 1], end = steps[0].time
    const row: Group = { name: user ? `Задача · ${rows.length + 1} с конца` : "Начало задачи за пределами выборки",
      id: first.id, detail: `Шагов: ${steps.length}`, ms: Math.max(0, (end.completed ?? end.streamed ?? end.created) - first.time.created),
      bill: emptyAmount(), tokens: 0, count: steps.length }
    for (const step of steps) { addAmount(row.bill, charge(step, prices, true)); if (step.tokens) row.tokens += total(step.tokens) }
    if (!user && more) row.bill.unknown++
    rows.push(row); steps = []
  }
  for (const msg of messages) {
    if (msg.type === "user") finish(msg)
    else if ((msg.type === "assistant" || msg.type === "compaction") && (msg.tokens || msg.cost)) steps.push(msg)
  }
  finish()
  return rows.sort(byCost)
}

export function taskCharge(steps: Step[], since: number | undefined, prices: Prices, more: boolean) {
  const bill = emptyAmount()
  if (since == null) return bill
  for (const step of steps) if (step.time.created >= since) addAmount(bill, charge(step, prices, true))
  if (more && steps.length && steps[steps.length - 1].time.created >= since) bill.unknown++
  return bill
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
    if (!model || !provider || !step.time?.completed && !step.error) continue
    const variant = step.model?.variant ?? ""
    let row = rows.find(r => r.model === model && r.provider === provider && r.variant === variant)
    if (!row) {
      row = { model, provider, variant, steps: 0, count: 0, ms: 0, estimated: false, wait: 0, waits: 0, failed: 0, attempts: 0 }
      rows.push(row)
    }
    row.attempts++
    if (step.error) { row.failed++; continue }
    if (step.time.firstToken != null && step.time.firstToken >= step.time.created) {
      row.wait += step.time.firstToken - step.time.created; row.waits++
    }
    const sample = measure(step)
    if (!sample) continue
    row.count += sample.count
    row.ms += sample.ms
    row.steps++
    if (sample.estimated) row.estimated = true
  }
}

// Weight by actual generation time, so a short burst cannot dominate the result.
export function modelSpeed(row: ModelRow) {
  return row.ms ? row.count * 1000 / row.ms : 0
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
