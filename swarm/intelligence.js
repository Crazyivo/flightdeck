import { createHash } from 'node:crypto'

export const levels = ['low', 'medium', 'high', 'xhigh', 'max']

// A catalog variant can also change endpoint options. Only use named reasoning
// variants of the exact active model; never guess another provider or model.
export async function availableEfforts(ctx, model) {
  if (!ctx.model?.list || !model?.id || !model.providerID) return []
  try {
    const { data } = await ctx.model.list({}, { signal: AbortSignal.timeout(4000) })
    const match = data.find(m => m.id === model.id && m.providerID === model.providerID)
    return levels.filter(id => match?.variants?.some(v => v.id === id &&
      (v.settings?.reasoningEffort ?? v.body?.reasoning?.effort ?? v.body?.reasoning_effort ?? id) === id))
  } catch { return [] }
}

export function chooseEffort(room, p, requested, why, review = false) {
  const options = room.efforts ?? []
  const inherited = room.model?.variant
  const explain = (effort, reason) => ({ effort: effort || '', effortReason: reason })
  if (requested && options.includes(requested)) return explain(requested, why || 'Выбор координатора для этого поручения')
  if (!options.length || requested || inherited && inherited !== 'default' && !levels.includes(inherited)) {
    return explain(inherited, requested ? 'Запрошенный уровень недоступен, оставлен режим чата' : 'Настройка модели чата')
  }
  if (review || p.council) return explain(options.at(-1), review ? 'Независимая проверка результата' : 'Независимый разбор решения')
  if (p.checkFor) return explain(options.includes('high') ? 'high' : options.at(-1), 'Проверка совместимости')
  if (p.keys.length) return explain(options.includes('high') ? 'high' : options.at(-1), 'Изменение файлов проекта')
  return explain(options.includes('medium') ? 'medium' : options[0], 'Анализ без правок')
}

export function budgetOf(run, started) {
  if (!run?.active || !started || run.started !== started || ![run.used, run.limit, run.steps, run.stepLimit].every(Number.isSafeInteger)) return
  const tokens = Math.max(0, run.limit - run.used), steps = Math.max(0, run.stepLimit - run.steps)
  const reserve = Math.ceil(run.limit * .15)
  return { tokens, steps, reserve, restricted: tokens <= reserve || steps <= 4,
    reviewBlocked: tokens <= Math.ceil(run.limit * .03) || steps <= 1 }
}

// Slots belong to executions, not sessions. Park excess work before starting
// the worker's timers. Give other waiting chats first choice on a release.
export class ProviderPool {
  #providers = new Map()
  #capacity
  constructor(capacity = 9) { this.#capacity = capacity }
  claim(room, p) {
    const key = room.model?.providerID
    if (!key) return true
    let pool = this.#providers.get(key)
    if (!pool) {
      pool = { running: new Set(), queue: new Set(), cap: this.#capacity, good: 0 }
      this.#providers.set(key, pool)
    }
    if (pool.running.size >= pool.cap) {
      pool.queue.add(room)
      return false
    }
    pool.queue.delete(room)
    pool.running.add(p)
    return true
  }
  pressure(room) {
    const pool = this.#providers.get(room.model?.providerID)
    if (!pool) return
    pool.cap = Math.max(1, Math.min(pool.cap - 1, pool.running.size - 1))
    pool.good = 0
  }
  release(room, p) {
    const key = room.model?.providerID, pool = this.#providers.get(key)
    if (!pool?.running.delete(p)) return
    if (p.state === 'done' && ++pool.good >= 3) { pool.cap = this.#capacity; pool.good = 0 }
    for (const next of [...pool.queue]) {
      if (pool.running.size >= pool.cap) break
      pool.queue.delete(next)
      next.schedule()
    }
    if (!pool.running.size && !pool.queue.size) this.#providers.delete(key)
  }
  forget(room) {
    this.#providers.get(room.model?.providerID)?.queue.delete(room)
  }
}

// Detect short repeating sequences of identical calls AND responses. Different
// pages, updated search results and successful writes break the sequence.
export function repeating(w, name, input, result, advanced) {
  if (advanced || (result?.content ?? result?.output) == null || !['read', 'glob', 'grep', 'read_board'].includes(name)) {
    w.recent = []
    return false
  }
  const key = createHash('sha256').update(JSON.stringify([name, input, result?.content ?? result?.output ?? null])).digest('hex')
  const seq = w.recent ??= []
  seq.push(key)
  if (seq.length > 12) seq.shift()
  for (const width of [1, 2, 3]) {
    const n = Math.max(6, width * 4)
    if (seq.length >= n && seq.slice(-n).every((v, i, a) => i < width || v === a[i - width])) return true
  }
  return false
}

export const profileKey = (directory, model) => 'strategy:' + createHash('sha256')
  .update(JSON.stringify([directory, model.providerID, model.id, model.variant ?? ''])).digest('hex')

// Only coarse, verified numerical observations leave the originating chat.
export function strategyRows(rows) {
  if (!Array.isArray(rows)) return []
  return rows.slice(-32).filter(r => r && [r.shape, r.size, r.durationMs, r.tokens, r.writers, r.deep].every(Number.isSafeInteger) &&
    r.shape >= 0 && r.shape <= 255 && r.size >= 1 && r.size <= 9 && r.durationMs > 0 && r.tokens >= 0 &&
    r.writers >= 0 && r.writers <= r.size && r.deep >= 0 && r.deep <= r.size)
    .map(({ shape, size, durationMs, tokens, writers, deep }) => ({ shape, size, durationMs, tokens, writers, deep }))
}
