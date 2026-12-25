import path from 'node:path'
import { normalize, visible } from './project.js'

export const modes = {
  fast: { parallel: 1, hints: 3 },
  balanced: { parallel: 3, hints: 6 },
  maximum: { parallel: 6, hints: 10 },
}
export const edits = new Set(['patch', 'apply_patch', 'edit', 'write'])
const docs = /\.(?:mdx?|txt|rst|adoc)$/i
const requested = {
  test: /\b(?:run|execute|rerun) (?:the |all )?(?:unit |integration )?tests?\b|(?:запуст|прогон|прогна|прогони|пройт|пройди|проверь|выполни)[^.!?\n]{0,36}тест|\b(?:npm|bun|pnpm|yarn|cargo|go|dotnet) (?:run )?test\b|\bpytest\b|\bnode --test\b/i,
  typecheck: /\btype-?check\b|проверк[ауи] типов|проверь типы/i,
  build: /\b(?:run |npm |pnpm |yarn |bun |cargo |dotnet |go )build\b|запусти сборку|проверь сборку/i,
  lint: /\blint\b|запусти линтер/i,
}
const portable = { test: ['node --test', 'python -m pytest', 'python -m unittest', 'pytest', 'go test ./...', 'cargo test', 'dotnet test'],
  build: ['cargo build', 'dotnet build', 'go build ./...'], typecheck: ['tsc --noEmit', 'cargo check'], lint: ['cargo clippy'] }
const labels = { test: 'тесты', build: 'сборка', typecheck: 'проверка типов', lint: 'линтер' }
const manifest = /^(?:package\.json|(?:pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)|go\.mod|Cargo\.toml|pyproject\.toml|pytest\.ini|\.gitignore)$/

function paths(input, directory) {
  const patch = input?.patchText ?? input?.patch ?? input?.input ?? input
  const names = typeof patch === 'string' ? Array.from(patch.matchAll(/^\*\*\* (Update File|Delete File|Add File|Move to): (.+)$/gm), m => ({ file: m[2], removed: m[1] === 'Delete File' })) : []
  const single = input?.path ?? input?.filePath ?? input?.file_path
  if (typeof single === 'string') names.push({ file: single, removed: false })
  return names.map(({ file, removed }) => ({ file: path.relative(directory, path.resolve(directory, file)).replaceAll('\\', '/'), removed }))
}

// Only exact, standalone foreground commands, in the project root. Neither
// shell output nor a successful read is evidence that a test actually ran.
export function checkName(command, checks) {
  if (typeof command !== 'string') return
  const text = command.trim().replace(/[ \t]+/g, ' ')
  for (const [key, cmd] of Object.entries(checks)) {
    if (text === cmd || (key === 'test' && text === cmd.replace(/^(npm|yarn|pnpm|bun) test$/, '$1 run test'))) return key
  }
  for (const [key, commands] of Object.entries(portable)) if (!checks[key] && commands.includes(text)) return key
}

// Merge overlapping tool calls so two parallel tests don't double wall time.
class Clock {
  elapsed = 0
  open = new Set()
  start(id, time) {
    if (!this.open.size) this.since = time
    this.open.add(id)
  }
  stop(id, time) {
    if (this.open.delete(id) && !this.open.size) this.elapsed += Math.max(0, time - this.since)
  }
  value(now) { return this.elapsed + (this.open.size ? Math.max(0, now - this.since) : 0) }
}

export class Task {
  calls = new Map()
  repairs = new Set()
  reviewFiles = new Set()
  inspectedBy = new Set()
  commands = new Map()
  passed = new Set()
  failed = new Set()
  required = new Set()
  requested = new Set()
  revision = 0
  writes = 0
  fixes = 0
  changed = false
  review = ''
  clocks = { model: new Clock(), tools: new Clock(), wait: new Clock(), repair: new Clock() }
  constructor({ sessionID, agent, started, directory, mode, checks, hints, query, swarm }) {
    Object.assign(this, { sessionID, agent, started, directory, mode, checks, hints, swarm })
    this.request(query)
  }
  request(text) {
    for (const [key, match] of Object.entries(requested)) if (match.test(text)) this.requested.add(key)
    this.update(this.checks)
  }
  update(checks) {
    if (Object.keys({ ...this.checks, ...checks }).some(k => this.checks[k] !== checks[k])) {
      this.revision++
      this.passed.clear()
      this.commands.clear()
      this.review = ''
    }
    this.checks = checks
    this.required = new Set(this.requested)
    if (!this.changed) return
    const keys = ['test', 'typecheck', 'build', 'lint'].filter(k => checks[k] && (this.mode === 'maximum' || k !== 'lint'))
    if (!keys.length && checks.lint) keys.push('lint')
    for (const key of this.mode === 'fast' ? keys.slice(0, 1) : keys) this.required.add(key)
  }
  get needsReview() { return this.changed && this.swarm && this.mode === 'maximum' }
  get pending() {
    const keys = new Set([...this.required, ...this.failed])
    return [...keys].filter(k => !this.passed.has(k))
  }
  get manual() { return this.changed && !this.required.size && !this.passed.size && !this.failed.size }
  get complete() {
    return !this.busy && !this.pending.length && this.passed.size > 0 && (!this.needsReview || this.review === 'approved')
  }
  get busy() { return this.writes > 0 || [...this.calls.values()].some(c => c.verifying) }
  command(key) { return this.commands.get(key) ?? this.checks[key] ?? labels[key] }
  before(e, time = Date.now()) {
    const worker = e.sessionID !== this.sessionID
    const clock = worker ? undefined : e.tool === 'swarm_wait' ? this.clocks.wait : this.clocks.tools
    const id = `${e.sessionID}:${e.id}`
    clock?.start(id, time)
    if (edits.has(e.tool)) this.writes++
    if (!worker && e.tool === 'swarm' && e.input?.action === 'review') this.inspectedBy.clear()
    const verifying = !worker && (e.tool === 'shell' && !!checkName(e.input?.command, this.checks) || e.tool === 'swarm' && e.input?.action === 'review')
    this.calls.set(id, { clock, revision: this.revision, overlap: this.writes > 0, verifying })
  }
  after(e, time = Date.now()) {
    const id = `${e.sessionID}:${e.id}`, call = this.calls.get(id)
    if (!call) return
    this.calls.delete(id)
    call.clock?.stop(id, time)
    const ok = e.status === 'completed'
    if (edits.has(e.tool)) {
      this.writes--
      // Even a failed multi-file edit may have partially applied.
      this.revision++
      this.passed.clear()
      this.commands.clear()
      this.review = ''
      this.inspectedBy.clear()
      const names = paths(e.input, this.directory)
      if (!names.length || names.some(({ file }) => !docs.test(file))) this.changed = true
      for (const { file: f, removed } of names) {
        if (!visible(f)) continue
        if (ok && this.swarm && this.mode === 'maximum' && !docs.test(f)) {
          const key = normalize(path.resolve(this.directory, f))
          if (removed) this.reviewFiles.delete(key)
          else if (this.reviewFiles.size < 100) this.reviewFiles.add(key)
        }
        if (removed) { this.repairs.delete(f); continue }
        if (ok && this.failed.size && this.repairs.size < 20) this.repairs.add(f)
      }
      this.update(this.checks)
      return !names.length || names.some(({ file }) => manifest.test(file) || file.endsWith('/.gitignore'))
    }
    if (e.sessionID !== this.sessionID) {
      if (ok && e.tool === 'read' && !call.overlap && call.revision === this.revision &&
          paths(e.input, this.directory).some(({ file }) => this.reviewFiles.has(normalize(path.resolve(this.directory, file))))) {
        this.inspectedBy.add(e.sessionID)
      }
      return
    }
    if (e.tool === 'autopilot' && e.input?.action === 'plan' && ok && Array.isArray(e.input.plan)) this.request(e.input.plan.join('\n'))
    if (e.tool === 'autopilot' && e.input?.action === 'check' && ok) {
      this.revision++
      this.passed.clear()
    }
    if (call.overlap || call.revision !== this.revision || this.writes) return
    if (e.tool === 'swarm' && e.input?.action === 'review' && ok) {
      this.review = 'working'
    }
    if (e.tool !== 'shell') return
    const input = e.input, meta = e.result?.metadata ?? {}
    const cwd = input?.workdir ?? input?.cwd ?? this.directory
    if (typeof cwd !== 'string' || normalize(path.resolve(this.directory, cwd)) !== normalize(this.directory)) return
    const key = checkName(input?.command, this.checks)
    if (!key) return
    this.commands.set(key, input.command.trim().replace(/[ \t]+/g, ' '))
    if (ok && (meta.exitCode ?? meta.exit ?? meta.code) === 0 && !meta.background && !input.background) {
      this.passed.add(key)
      this.failed.delete(key)
      if (!this.failed.size) this.clocks.repair.stop('fix', time)
    } else {
      if (!this.failed.size) { this.fixes++; this.clocks.repair.start('fix', time) }
      this.failed.add(key)
      this.passed.delete(key)
    }
  }
  verify() {
    if (this.busy) throw Error('Дождись окончания правок и проверок.')
    const missing = this.pending.map(k => this.command(k))
    if (this.manual) missing.push('команда проверки проекта')
    if (this.needsReview && this.review !== 'approved') missing.push('одобрение после swarm(action="review", brief="…") и swarm_wait')
    if (missing.length) throw Error(`Accelerator: не хватает проверок: ${missing.join(', ')}. Выполни их отдельно. Если недоступны или запрещены, укажи blocked.`)
  }
  guidance() {
    const missing = this.pending.map(k => this.commands.get(k) ?? this.checks[k] ?? `${k} (if applicable: ${portable[k].join(' or ')})`)
    const review = !this.needsReview || this.review === 'approved' ? '' : this.review === 'working' ? 'Wait for Swarm review.' :
      this.review ? 'Review did not approve. Read findings, correct and request review again, or report blocked.' :
        'After edits call swarm(action="review",brief="changed files to read and acceptance criteria"), then swarm_wait. Resolve findings.'
    return [missing.length ? `Pending: ${missing.join(', ')}.` : '', this.passed.size ? `Already passed: ${[...this.passed].map(k => this.command(k)).join(', ')}. Reuse until the next edit.` : '', this.manual ?
      `No known project script. Use the applicable exact command (${portable.test.join(', ')}, cargo check, tsc --noEmit, cargo build, dotnet build or go build ./...) or report unavailable.` : '', review].filter(Boolean).join(' ')
  }
  snapshot(now = Date.now()) {
    const end = this.ended ?? now
    const times = Object.fromEntries(Object.entries(this.clocks).map(([k, clock]) => [k, clock.value(end)]))
    const keys = new Set([...this.required, ...this.failed, ...this.passed])
    return { mode: this.mode, active: !this.ended, elapsed: Math.max(0, end - this.started), times, fixes: this.fixes,
      hints: this.hints, outcome: this.outcome ?? '', manual: this.manual, complete: this.complete,
      checks: [...keys].map(k => ({ name: this.command(k), status: this.failed.has(k) ? 'failed' : this.passed.has(k) ? 'passed' : 'pending' })),
      review: this.needsReview ? this.review === 'approved' ? 'passed' : this.review && this.review !== 'working' ? 'failed' : 'pending' : '' }
  }
}
