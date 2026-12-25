export type Tokens = { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
export type Info = {
  id: string; title?: string; parentID?: string; agent?: string; model?: { id: string; providerID: string }
  location: { directory: string }; metadata?: { swarmOwner?: string }; tokens?: Tokens
  outcome?: "succeeded" | "failed" | "interrupted"
  time: { created: number; updated: number; busy?: number; idle?: number; archived?: number }
}
export type State = "running" | "permission" | "question" | "error" | "done" | "incomplete" | "stopped" | "idle" | "unknown"
export type Filter = "all" | "running" | "waiting" | "error" | "agents"
export type Pilot = { server: string; sessionID: string; started: number; label: string; used: number; limit: number; active: boolean; phase: string; members: number }
export type Process = {
  key: string; id: string; server: string; serverName: string; title: string; directory: string; project: string
  state: State; parent?: string; swarm: boolean; model: string; agent: string; tokens?: Tokens
  started?: number; ended?: number; updated: number; errorCode?: number; active: boolean
  pilot?: Pilot
}
export type Snapshot = { rows: Process[]; partial: boolean }
export const labels: Record<State, string> = {
  running: "В работе", permission: "Разрешение", question: "Ждёт ответа", error: "Ошибка",
  done: "Готово", incomplete: "Без проверки", stopped: "Прервано", idle: "Без задач", unknown: "Нет данных",
}
export const waiting = (p: Process) => p.state === "permission" || p.state === "question"
export const ongoing = (p: Process) => waiting(p) || p.state === "running"
export const identity = (server: string, id: string) => server + "/" + id
export const total = (t: Tokens) => (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)

export function digits(n?: number) {
  if (n == null) return "—"
  const s = String(Math.round(n))
  let out = ""
  for (let i = 0; i < s.length; i++) out += (i && (s.length - i) % 3 === 0 ? "\u202f" : "") + s[i]
  return out
}

export function short(n: number) {
  if (n < 10000) return digits(n)
  const unit = n >= 999950000 ? 1e9 : n >= 999950 ? 1e6 : 1e3
  return String(Math.round(n / unit * 10) / 10).replace(".", ",") + (unit === 1e9 ? " млрд" : unit === 1e6 ? " млн" : " тыс.")
}

export function elapsed(p: Process, now: number) {
  const end = p.active ? now : p.ended
  if (!p.started || !end || end < p.started || p.state === "unknown") return "—"
  const s = Math.floor((end - p.started) / 1000)
  const two = (n: number) => (n < 10 ? "0" : "") + n
  return (s >= 3600 ? Math.floor(s / 3600) + ":" : "") + two(Math.floor(s / 60) % 60) + ":" + two(s % 60)
}

function projectName(directory: string) {
  const parts = directory.split("\\").join("/").split("/").filter(Boolean)
  return parts[parts.length - 1] || directory || "Без проекта"
}

function toRow(server: string, serverName: string, info: Info, status: SessionStatus | undefined, active: boolean | undefined, code?: number): Process {
  const directory = info.location.directory
  const swarm = !info.parentID && typeof info.metadata?.swarmOwner === "string" && !!info.metadata.swarmOwner
  const owner = swarm ? info.metadata?.swarmOwner : info.parentID
  const state: State = status === "waiting-permission" ? "permission" : status === "waiting-question" ? "question" :
    active ? "running" : active == null ? "unknown" : info.outcome === "failed" || (!info.outcome && status === "error") ? "error" :
    info.outcome === "interrupted" ? "stopped" : info.outcome === "succeeded" || info.time.idle ? "done" : "idle"
  return {
    id: info.id, key: identity(server, info.id), server, serverName, directory, project: projectName(directory),
    title: info.title?.trim() || (owner ? "Агент" : "Новая сессия"), model: info.model?.id || "", agent: info.agent || "",
    parent: owner ? identity(server, owner) : undefined, swarm, tokens: info.tokens,
    state, active: !!active, started: info.time.busy, ended: info.time.idle, updated: info.time.updated,
    errorCode: state === "error" ? code : undefined,
  }
}

async function each<T>(items: T[], run: (item: T) => Promise<void>) {
  let next = 0
  async function work() {
    while (next < items.length) await run(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, () => work()))
}

// Recent history is bounded. The separate active index also covers hidden agents
// and long-running sessions that have fallen off the first history page.
export async function collect(api: ServerService, server: string, name: string, known: Session[]): Promise<Snapshot> {
  let partial = false
  const read = async <T>(path: string) => {
    try {
      const r = await api.RequestAsync<T>("GET", path, undefined, { server, timeout: 6 })
      if (r.ok && r.json != null) return r.json
    } catch { /* Keep the other servers and the parts that did load. */ }
    partial = true
    return undefined
  }
  const get = async <T>(path: string) => (await read<{ data: T }>(path))?.data
  const [recent, active, locations] = await Promise.all([
    get<Info[]>("/api/session?archived=false&order=desc&limit=100"),
    get<Record<string, unknown>>("/api/session/active"),
    read<{ directory: string }[]>("/api/debug/location"),
  ])
  if (!recent || !active) partial = true
  const sessions = new Map<string, Info>()
  const local = new Map<string, Session>()
  const inspect = new Set(Object.keys(active ?? {}))
  for (const item of recent ?? []) if (item.time.archived == null) sessions.set(item.id, item)
  for (const item of known) {
    if (item.serverId !== server) continue
    local.set(item.id, item)
    if (item.status === "waiting-question" || item.status === "waiting-permission") inspect.add(item.id)
  }
  const pending = new Map<string, SessionStatus>()
  // Forms and permission requests can outlive a turn, including in unopened
  // chats. Only query already loaded workspaces; never start old projects.
  const covered = new Set<string>()
  type Request = { sessionID: string }
  const directories = Array.isArray(locations) ? locations.map(l => l.directory).filter(Boolean) : []
  await each(Array.from(new Set(directories)), async directory => {
    const scope = "?location%5Bdirectory%5D=" + api.EncodeUri(directory)
    const [permissions, forms] = await Promise.all([get<Request[]>("/api/permission/request" + scope), get<Request[]>("/api/form" + scope)])
    if (permissions && forms) covered.add(directory)
    for (const { sessionID } of forms ?? []) pending.set(sessionID, "waiting-question")
    for (const { sessionID } of permissions ?? []) pending.set(sessionID, "waiting-permission")
  })
  for (const id of pending.keys()) inspect.add(id)
  await each(Array.from(inspect), async id => {
    const path = "/api/session/" + api.EncodeUri(id)
    if (!sessions.has(id)) {
      const info = await get<Info>(path)
      if (info?.id !== id) { partial = true; return }
      sessions.set(id, info)
    }
    if (pending.has(id)) return
    if (covered.has(sessions.get(id)!.location.directory)) { pending.set(id, "idle"); return }
    const [permissions, forms] = await Promise.all([get<unknown[]>(path + "/permission"), get<unknown[]>(path + "/form")])
    if (permissions?.length) pending.set(id, "waiting-permission")
    else if (forms?.length) pending.set(id, "waiting-question")
    else if (permissions && forms) pending.set(id, "idle")
  })
  const rows: Process[] = []
  for (const info of sessions.values()) {
    const s = local.get(info.id)
    rows.push(toRow(server, name, info, pending.get(info.id) ?? s?.status, active && !!active[info.id], s?.lastErrorStatus))
  }
  return { rows, partial }
}

export function withPilot(rows: Process[], runs: Pilot[]) {
  const index = new Map(runs.map(r => [identity(r.server, r.sessionID), r]))
  return rows.map(p => {
    if (p.parent || p.agent.toLowerCase() !== "autopilot") return p
    const pilot = index.get(p.key)
    if (!pilot || pilot.started !== p.started || pilot.active !== p.active) return p
    let state = p.state
    if (!p.active && state === "done") {
      if (["failed", "error"].includes(pilot.phase)) state = "error"
      if (pilot.phase === "incomplete") state = "incomplete"
      if (pilot.phase === "blocked") state = "question"
      if (["stopped", "limit"].includes(pilot.phase)) state = "stopped"
    }
    return { ...p, pilot, state }
  })
}

export function select(rows: Process[], query: string, filter: Filter) {
  const names = new Map(rows.map(r => [r.key, r.title]))
  const q = query.trim().toLowerCase()
  const found = q ? rows.filter(r => [r.title, r.directory, r.agent, r.model, r.serverName, r.parent && names.get(r.parent)]
    .some(value => value && value.toLowerCase().includes(q))) : rows
  const filters = {
    all: found, running: found.filter(p => p.state === "running"), waiting: found.filter(waiting),
    error: found.filter(p => p.state === "error"), agents: found.filter(p => p.parent),
  }
  const sorted = filters[filter].slice()
  const rank = (p: Process) => waiting(p) ? 0 : p.state === "running" ? 1 : 2
  sorted.sort((a, b) => rank(a) - rank(b) || (ongoing(a) ? (a.started ?? 0) - (b.started ?? 0) : b.updated - a.updated) || (a.key < b.key ? -1 : 1))
  // Keep active workers with their coordinator, without pushing approvals down.
  const groups = new Map<string, Process[]>()
  for (const row of sorted) {
    const key = row.state === "running" ? "run:" + (row.parent || row.key) : row.key
    const group = groups.get(key)
    if (!group) groups.set(key, [row])
    else if (row.parent) group.push(row)
    else group.unshift(row)
  }
  const visible = Array.from(groups.values()).flat()
  return { visible, filters, names }
}

// A confirmation targets one turn. Refuse a stale click if the same chat has
// already finished and moved on to another user request.
export async function interrupt(api: ServerService, row: Process) {
  if (!row.active || !row.started) return false
  const path = "/api/session/" + api.EncodeUri(row.id)
  const options = { server: row.server, timeout: 8 }
  const check = await api.RequestAsync<{ data: Info }>("GET", path, undefined, options)
  const info = check.json?.data
  if (!check.ok || !info || info.id !== row.id || info.location.directory !== row.directory) throw Error("session")
  if (info.time.busy !== row.started || (info.time.idle ?? 0) >= row.started) return false
  const result = await api.RequestAsync<{ interrupted: boolean }>("POST", path + "/interrupt?resume=false", undefined, options)
  if (!result.ok || typeof result.json?.interrupted !== "boolean") throw Error("interrupt")
  return result.json.interrupted
}
