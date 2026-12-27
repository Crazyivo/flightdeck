import { createHash } from 'node:crypto'
import { fileKey, retryLimit } from './team.js'
import { chooseEffort } from './intelligence.js'

const copy = data => JSON.parse(JSON.stringify(data))
const bounded = (n, max) => Number.isInteger(n) && n >= 0 && n <= max
const ensure = ok => { if (!ok) throw Error('Контрольная точка устарела или повреждена. Проверь доску.') }

// Persist only the public board, outstanding requests and assignment edges.
// No tool transcripts, permission grants, session controllers or model options.
export function capture(room) {
  const board = room.snapshot()
  board.phase = 'paused'
  board.slots.running = board.slots.free = 0
  const pending = room.people.map((p, i) => {
    const member = board.people[i]
    const blocked = p.denied || p.permissions?.size || p.state === 'stopped' || p.state === 'error'
    if (member.state === 'working' || member.state === 'waiting') {
      member.state = blocked ? 'error' : 'waiting'
      member.waiting = blocked ? '' : 'На паузе'
      member.endedAt = Date.now()
      delete member.activity
      delete member.recovery
    }
    return { sources: p.sources, dependencies: p.dependencies, result: p.result, canWrite: p.canWrite,
      inbox: [...p.promptRequests, ...p.delivered, ...p.inbox], retries: p.retries, retryReason: p.retryReason,
      retryAt: p.retryTimer !== undefined ? p.retryAt ?? Date.now() + p.retryDelay : 0,
      assist: p.assist, assisted: p.assisted, nextReason: p.nextReason, requested: p.requested, effortLocked: p.effortLocked, redirected: p.redirected }
  })
  const { providerID, id, variant } = room.model
  const data = copy({ format: 1, at: Date.now(), started: room.started, board, pending, edited: [...room.edited],
    model: { providerID, id, variant }, agent: room.agent, messages: room.messages, seen: room.seen, reserveReview: room.reserveReview })
  ensure(JSON.stringify(data).length <= 2_000_000)
  return data
}

export function compatible(saved, session) {
  const m = session?.model
  return !!m && saved.agent === session.agent && saved.model.providerID === m.providerID && saved.model.id === m.id && saved.model.variant === m.variant
}

// Restore into an empty team without running anything. Match dependencies by
// assignment number, not just by name (a source may have been reassigned).
export function restore(room, saved) {
  const { board, pending } = copy(saved)
  ensure(!room.people.length && saved.format === 1 && board.sessionID === room.sessionID && compatible(saved, room))
  ensure(bounded(board.people.length, 9) && board.people.length === pending.length && bounded(board.turns, 27) &&
    bounded(saved.messages, 80) && bounded(saved.seen, board.posts.length) && bounded(board.facts.length, 12))
  const keys = new Set(), byName = new Map()
  const people = board.people.map((item, i) => {
    const { sessionID, recovery, waiting, ...p } = item, data = pending[i]
    ensure(/^[a-z][\w-]{0,31}$/.test(p.name) && !byName.has(p.name) && bounded(p.turns, 5) && bounded(data.retries, retryLimit) &&
      bounded(p.files.length, 20) && (!p.files.length || data.canWrite && !p.reviewer && !p.council && !p.checkFor) &&
      ['done', 'waiting', 'error', 'stopped'].includes(p.state))
    const owned = p.files.map(file => fileKey(room.host.directory, file))
    for (const key of owned) { ensure(!keys.has(key)); keys.add(key) }
    const requested = p.nextEffort || p.effort
    const model = chooseEffort(room, { ...p, keys: owned }, requested === 'default' ? undefined : requested, data.nextReason || p.effortReason, p.reviewer)
    const member = { ...p, ...data, ...model, nextEffort: undefined, nextReason: undefined, replaceable: false, keys: owned,
      controller: new AbortController(), assignment: { name: p.name, turn: p.assignmentTurn },
      promptRequests: [], delivered: [], restored: true, previousTokens: p.tokens, noticeCursor: 0 }
    byName.set(p.name, member)
    return member
  })
  ensure(people.filter(p => p.reviewer).length <= 1 && people.reduce((n, p) => n + p.turns, 0) === board.turns)
  const unresolved = new Set(people)
  for (const p of people) {
    p.sources = p.sources.map(s => {
      if (s.completed?.state === 'done' && s.completed.result) return s
      const from = byName.get(s.name)
      ensure(from && from.assignment.turn === s.turn && !from.reviewer)
      return from.assignment
    })
    if (p.state === 'waiting') {
      p.queuedAt = Date.now(); p.startedAt = p.firstTokenAt = p.endedAt = undefined
    }
  }
  while (unresolved.size) {
    const ready = [...unresolved].filter(p => p.sources.every(s => s.completed || !unresolved.has(byName.get(s.name))))
    ensure(ready.length)
    for (const p of ready) unresolved.delete(p)
  }
  const edited = new Set(saved.edited.map(file => fileKey(room.host.directory, file)))
  const reviewer = people.find(p => p.reviewer)
  Object.assign(room, { people, reviewer, edited, phase: 'running', restored: true, seen: saved.seen,
    messages: saved.messages, reserveReview: !!saved.reserveReview || !!reviewer || room.reserveReview && people.length < 9,
    posts: board.posts, facts: board.facts, requirements: board.requirements, assignments: board.assignments,
    turns: board.turns, merged: board.merged, peak: board.peak, title: board.title })
  room.invalidate()
  for (const p of people) {
    if (p.state === 'waiting' && p.turns && (p.turns >= 5 || room.followUpsLeft < 0)) room.fail(p, 'Нет повторных запусков для продолжения.')
    if (p.state === 'waiting' && p.retries && p.retryAt > Date.now()) {
      p.retryTimer = setTimeout(() => { p.retryTimer = undefined; room.schedule() }, Math.min(300_000, p.retryAt - Date.now()))
    }
  }
}

export class Checkpoints {
  #store
  #prefix
  #pending = new Map()
  constructor(storage, directory) {
    this.#store = storage
    this.#prefix = 'paused:' + createHash('sha256').update(directory).digest('hex') + ':'
  }
  async read(id) {
    await this.#pending.get(id)
    const saved = await this.#store?.get(this.#prefix + id)
    if (saved?.format === 1 && saved.board?.sessionID === id && saved.board.phase === 'paused' &&
        Array.isArray(saved.board.people) && Array.isArray(saved.board.posts) && saved.model && saved.pending) return saved
  }
  write(id, data) {
    if (!this.#store) return Promise.resolve()
    const key = this.#prefix + id
    const job = (this.#pending.get(id) ?? Promise.resolve()).catch(() => {}).then(() =>
      data || !this.#store.remove ? this.#store.set(key, data ?? null) : this.#store.remove(key))
    this.#pending.set(id, job)
    const done = () => { if (this.#pending.get(id) === job) this.#pending.delete(id) }
    job.then(done, done)
    return job
  }
  async flush() { await Promise.allSettled(this.#pending.values()) }
}
