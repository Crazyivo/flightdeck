import { randomUUID } from 'node:crypto'
import { providers } from '../gui/types.ts'
import type { Hit, Plan, Provider, Report, Snapshot, Source, Step } from '../gui/types.ts'
import { catalog, InputError, page, parseQuery, route } from './route.ts'
import { connectors, type Connectors } from './sources.ts'
import { clean, SourceError } from './http.ts'

type Options = {
  api?: Connectors; disabled?: Provider[]; onChange?: (revision: number) => void
  timeout?: number; ttl?: number
}
type Batch = { hits: Hit[]; fallback: boolean }

// Round robin gives every source a place. A duplicate counts as corroborating provenance only.
export function merge(batches: Hit[][], limit: number) {
  const known = new Map<string, Hit>()
  for (let i = 0; i < Math.max(0, ...batches.map(b => b.length)); i++) {
    for (const list of batches) {
      const item = list[i]
      if (!item) continue
      const key = item.url.replace(/\/$/, '')
      const previous = known.get(key)
      if (previous) {
        if (previous.source !== item.source && !previous.also?.includes(item.source)) (previous.also ??= []).push(item.source)
        if (!previous.snippet) previous.snippet = item.snippet
      } else if (known.size < limit) known.set(key, { ...item })
    }
  }
  return [...known.values()]
}

export class Vector {
  private readonly api: Connectors
  private readonly options: Options
  private readonly sources: Source[]
  private readonly active = new Map<string, AbortController>()
  private readonly history: Report[] = []
  private readonly cache = new Map<string, { expires: number; fetchedAt: string; hits: Hit[] }>()
  // A slower, older request must never replace or invalidate a newer refresh.
  private readonly cacheWriters = new Map<string, Step>()
  private revision = 0

  constructor(options: Options = {}) {
    this.options = options
    this.api = options.api ?? connectors()
    this.sources = providers.map(id => {
      const [title, description] = catalog[id], available = id !== 'web' || this.api.web
      return { id, title, description, available, enabled: available && !options.disabled?.includes(id), calls: 0, success: 0, cached: 0, meanMs: 0 }
    })
  }
  private changed() { this.revision++; this.options.onChange?.(this.revision) }
  private enabled() { return new Set(this.sources.filter(s => s.enabled).map(s => s.id)) }
  private trim() {
    const now = Date.now()
    for (const [key, entry] of this.cache) if (entry.expires <= now) this.cache.delete(key)
    while (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!)
  }
  status() {
    this.trim()
    return { sources: this.sources.map(s => ({ ...s })), cacheSize: this.cache.size, revision: this.revision }
  }
  snapshot(id?: string): Snapshot {
    const report = (id && this.history.find(r => r.id === id)) || this.history[0]
    return { ...this.status(), history: this.history.map(({ hits, ...r }) => r), ...(report ? { report } : {}) }
  }
  setEnabled(id: Provider, enabled: boolean) {
    const s = this.sources.find(v => v.id === id)
    if (!s?.available || typeof enabled !== 'boolean') throw new InputError('Источник недоступен.')
    if (this.active.size) throw new InputError('Дождись завершения поиска или останови его.')
    s.enabled = enabled
    this.cache.clear()
    this.changed()
  }
  clear() {
    if (this.active.size) throw new InputError('Сначала останови активные запросы.')
    this.cache.clear()
    this.history.length = 0
    for (const s of this.sources) s.calls = s.success = s.cached = s.meanMs = 0
    this.changed()
  }
  stop(id: string) { this.active.get(id)?.abort() }
  close() { for (const c of this.active.values()) c.abort() }
  plan(input: unknown, deep = false): Plan { return route(parseQuery(input), this.enabled(), deep) }

  async run(input: unknown, mode: Report['mode'], origin: Report['origin'], signal?: AbortSignal): Promise<Report> {
    const q = parseQuery(input), allowed = this.enabled(), plan = route(q, allowed, mode === 'research')
    if (mode === 'read' && plan.topic !== 'page') throw new InputError('Укажи поддерживаемую HTTPS-ссылку.')
    if (this.active.size >= 5) throw new InputError('Пять запросов уже выполняются. Дождись завершения одного из них.')
    signal?.throwIfAborted()
    const controller = new AbortController(), id = randomUUID()
    const cancel = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const options: Report['options'] = { topic: q.topic ?? 'auto' }
    if (q.sources) options.sources = [...q.sources]
    if (q.limit) options.limit = q.limit
    const job: Report = { id, query: plan.topic === 'page' ? plan.phrase : q.query, mode: plan.topic === 'page' ? 'read' : mode, origin, time: Date.now(), ms: 0, count: 0, phase: 'running', plan, steps: [], hits: [], options }
    this.active.set(id, controller)
    this.history.unshift(job)
    if (this.history.length > 20) this.history.splice(this.history.findLastIndex(item => item.phase !== 'running'), 1)
    this.changed()
    const execute = async (source: Provider, kind: Step['kind'], phrase: string): Promise<Batch> => {
      const step: Step = { source, kind, phase: 'running', ms: 0, count: 0 }
      const start = Date.now(), stats = this.sources.find(s => s.id === source)!
      job.steps.push(step)
      this.changed()
      const key = JSON.stringify([source, kind === 'read', phrase])
      const timeout = AbortSignal.timeout(this.options.timeout ?? 10000)
      const combined = AbortSignal.any([cancel, timeout])
      let network = false
      try {
        cancel.throwIfAborted()
        const entry = this.cache.get(key)
        if (!q.refresh && entry && entry.expires > start) {
          stats.cached++
          step.cached = true; step.fetchedAt = entry.fetchedAt; step.phase = 'ok'; step.count = entry.hits.length
          return { hits: entry.hits, fallback: false }
        }
        if (q.refresh) this.cache.delete(key)
        network = true
        this.cacheWriters.set(key, step)
        const hits = kind === 'read' ? await this.api.read(phrase, combined) : await this.api.search(source, phrase, combined)
        combined.throwIfAborted()
        const received = Date.now()
        step.fetchedAt = new Date(received).toISOString()
        step.count = hits.length; step.phase = hits.length ? 'ok' : 'empty'
        if (this.cacheWriters.get(key) === step) {
          this.cache.delete(key)
          if (hits.length) this.cache.set(key, { hits, fetchedAt: step.fetchedAt, expires: received + (this.options.ttl ?? 300000) })
          this.trim()
        }
        return { hits, fallback: hits.length === 0 }
      } catch (e) {
        if (cancel.aborted) { step.phase = 'stopped'; return { hits: [], fallback: false } }
        step.phase = 'error'
        step.error = timeout.aborted ? 'Источник не ответил вовремя' : e instanceof SourceError ? e.message : 'Ошибка сети или формата данных'
        return { hits: [], fallback: !(e instanceof InputError) }
      } finally {
        if (this.cacheWriters.get(key) === step) this.cacheWriters.delete(key)
        step.ms = Date.now() - start
        if (network && !cancel.aborted) {
          stats.calls++
          if (step.phase === 'ok' || step.phase === 'empty') stats.success++
          stats.meanMs = Math.round(stats.meanMs + (step.ms - stats.meanMs) / stats.calls)
        }
        this.changed()
      }
    }
    try {
      // Expose partial results immediately; keep final ranking independent of response order.
      const batches: Hit[][] = plan.primary.map(() => [])
      let fallback: Promise<void> | undefined
      const collect = async (source: Provider, index: number, kind: Step['kind']) => {
        const batch = await execute(source, kind, plan.phrase)
        if (cancel.aborted) return
        if (batch.hits.length) {
          batches[index] = batch.hits
          job.hits = merge(batches, q.limit ?? 8)
          job.count = job.hits.length
          this.changed()
        }
        if (kind === 'search' && batch.fallback && plan.fallback.length && !fallback) {
          fallback = collect(plan.fallback[0], plan.primary.length, 'fallback')
        }
      }
      await Promise.all(plan.primary.map((s, i) => collect(s, i, plan.topic === 'page' ? 'read' : 'search')))
      await fallback
      if (mode === 'research' && plan.topic !== 'page' && !cancel.aborted) {
        // Only inspect URLs owned by the same selected provider. No secondary arbitrary web requests.
        const used = new Set<Provider>()
        const readable = job.hits.filter(h => {
          if (used.has(h.source) || page(h.url)?.source !== h.source || !allowed.has(h.source)) return false
          used.add(h.source)
          return true
        }).slice(0, 3)
        await Promise.all(readable.map(async hit => {
          const { hits } = await execute(hit.source, 'read', hit.url)
          if (hits[0]?.excerpt) {
            hit.excerpt = clean(hits[0].excerpt, 1600)
            if (hit.source === 'stack' && hits[0].detail) hit.detail = hits[0].detail
          }
          else hit.readError = 'Полный текст недоступен. Используй только описание.'
        }))
      }
      job.phase = cancel.aborted ? 'stopped' : job.count ? 'ok' : job.steps.some(s => s.phase === 'error') ? 'error' : 'empty'
      if (cancel.aborted) { job.hits = []; job.count = 0 }
      return job
    } finally {
      if (job.phase === 'running') job.phase = 'error'
      job.ms = Date.now() - job.time
      this.active.delete(id)
      this.changed()
    }
  }
}
