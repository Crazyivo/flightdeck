import { createHash } from 'node:crypto'

const maxTeam = 9, maxProfiles = 64
const validSize = n => Number.isInteger(n) && n >= 1 && n <= maxTeam
const validShape = n => Number.isInteger(n) && n >= 0 && n <= 255
const validTime = n => Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER
const validID = s => typeof s === 'string' && s.length > 0 && s.length <= 1024
const digest = ids => BigInt('0x' + createHash('sha256').update(JSON.stringify(ids)).digest('hex'))

// A new Team is created each turn. Keep only a numeric key across turns,
// including the provider and variant, and never fall back to a shared scope.
function key(room) {
  const { sessionID, model } = room ?? {}
  const { providerID, id, variant = '' } = model ?? {}
  if (![sessionID, providerID, id].every(validID) || (variant !== '' && !validID(variant))) return
  return digest([sessionID, providerID, id, variant])
}

function median(values) {
  if (!values.length) return 0
  values.sort((a, b) => a - b)
  const i = Math.floor(values.length / 2)
  return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2
}

// Compare wall time within one task shape. Prefer repeatable results over
// a single lucky run. Within 10% of the fastest, favor lower cost / fewer slots.
export function suggest(rows, parallel) {
  const teams = []
  for (let size = 1; size <= parallel; size++) {
    const runs = rows.filter(r => r.size === size)
    if (runs.length) teams.push({ size, n: runs.length, ms: median(runs.map(r => r.durationMs)),
      cost: median(runs.map(r => r.tokens).filter(Boolean)) })
  }
  if (!teams.length) return rows.length ? parallel : 0
  const repeated = teams.filter(t => t.n > 1)
  const candidates = repeated.length ? repeated : teams
  const fastest = Math.min(...candidates.map(t => t.ms))
  const close = candidates.filter(t => t.ms <= fastest * 1.1)
  if (close.every(t => t.cost)) close.sort((a, b) => a.cost - b.cost)
  return close[0].size
}

export class Adaptive {
  #profiles = new Map()

  #profile(room, create = false) {
    const id = key(room)
    if (id === undefined) return
    let p = this.#profiles.get(id)
    if (!p && !create) return
    if (p) this.#profiles.delete(id)
    else {
      if (this.#profiles.size >= maxProfiles) this.#profiles.delete(this.#profiles.keys().next().value)
      p = { chat: digest(room.sessionID), runs: [], timings: [], limit: maxTeam, suspect: 0, normal: 0 }
    }
    this.#profiles.set(id, p)
    return p
  }

  clear(room) {
    const sessionID = typeof room === 'string' ? room : room?.sessionID
    if (!validID(sessionID)) return
    const chat = digest(sessionID)
    for (const [id, p] of this.#profiles) if (p.chat === chat) this.#profiles.delete(id)
  }

  record(room, { shape = 0, size, durationMs, tokens = 0, success, verified } = {}) {
    if (success !== true || verified !== true || !validShape(shape) || !validSize(size) ||
        !validTime(durationMs) || !Number.isSafeInteger(tokens) || tokens < 0) return
    const p = this.#profile(room, true)
    if (!p) return
    p.runs.push({ shape, size, durationMs, tokens })
    if (p.runs.length > 32) p.runs.shift()
  }

  // Observe one first-token latency per request, or an actual provider error.
  // Require two bad events in three. A serial slowdown alone is inconclusive.
  observe(room, { concurrent, ttftMs, failed = false } = {}) {
    if (!validSize(concurrent) || typeof failed !== 'boolean' || (!failed && !validTime(ttftMs))) return
    const p = this.#profile(room, true)
    if (!p) return
    const base = median(p.timings.filter(t => t.concurrent <= concurrent).map(t => t.ttftMs))
    const slow = !failed && base > 0 && ttftMs >= Math.max(2 * base, base + 750)
    if (failed || (slow && concurrent > 1)) {
      const limit = Math.max(1, concurrent - 1)
      if (p.suspect) {
        p.limit = Math.min(p.limit, p.suspect, limit)
        p.suspect = 0
      } else p.suspect = limit
      p.normal = 0
      return
    }
    p.timings.push({ concurrent, ttftMs })
    if (p.timings.length > 12) p.timings.shift()
    p.normal = slow ? 0 : Math.min(3, p.normal + 1)
    if (slow || p.normal >= 2) p.suspect = 0
    if (p.normal === 3) p.limit = maxTeam
  }

  // Only parallel gates new starts. History never holds back ready workers.
  advise(room, policy, shape = 0) {
    const p = this.#profile(room)
    const parallel = Math.min(validSize(policy) || policy === 0 ? policy : 1, p?.limit ?? maxTeam)
    const rows = p && validShape(shape) ? p.runs.filter(r => r.shape === shape) : []
    return { parallel, suggested: suggest(rows, parallel), samples: rows.length }
  }
}
