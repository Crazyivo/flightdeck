import path from 'node:path'
import { Discovery } from './discovery.js'
import { normalize, visible } from './project.js'
import { Usage } from './insights.js'

export const modes = {
  fast: { parallel: 3, hints: 3 },
  balanced: { parallel: 5, hints: 6 },
  maximum: { parallel: 8, hints: 10 },
}
export const edits = new Set(['patch', 'apply_patch', 'edit', 'write'])
const docs = /\.(?:mdx?|txt|rst|adoc)$/i
// Match an instruction or a runner, not a mode name, a filename or a negated example.
const clauses = /[,;!?\n]|\.(?=\s|$)|\s+(?:but|но|а)\s+|\s+(?:and|и)\s+(?=не |don['’]t |do not |run |execute |запуст|проверь|прогони|выполни)/i
const skip = /(?<![\p{L}\d_])(?:не|без|пропусти|запрещено|объясни|расскажи|как|do not|don['’]t|never|skip|avoid|without|no need|explain|how to|what does)(?![\p{L}\d_])/iu
const requested = {
  test: /\b(?:run|execute|rerun) (?:(?:the|all|unit|integration|e2e) ){0,3}tests?\b(?![.\/-])|(?:запусти(?:ть)?|запускай|прогон(?:и|ять)|прогнать|пройти|пройди|проверь|проверить|выполни(?:ть)?) (?:[\p{L}\d-]+ ){0,3}тест(?:ы|ов|а)?(?!\p{L})|\b(?:npm|bun|pnpm|yarn|cargo|go|dotnet) (?:run )?test\b(?![:-])|\b(?:pytest|node --test|python -m unittest)\b(?![.\/-])/iu,
  typecheck: /\b(?:run|execute|pnpm|yarn|bun) type-?check\b(?![.\/-])|^type-?check$|\b(?:tsc --noEmit|cargo check)\b|проверк[ауи] типов|(?:проверь|проверить) типы/i,
  build: /\b(?:run|execute|pnpm|yarn|bun|cargo|dotnet|go) build\b(?![.\/-])|(?:запусти(?:ть)?|проверь|проверить|выполни(?:ть)?) сборку/i,
  lint: /\b(?:run|execute|pnpm|yarn|bun) lint\b(?![.\/-])|^lint$|\bcargo clippy\b|(?:запусти(?:ть)?|проверь|выполни(?:ть)?) линтер/i,
}
const prohibited = /(?:^|\s)(?:не (?:надо |нужно )?(?:запуска|запусти|выполня|проводи|прогон|прогна|проверя|собира)|без (?=запуска|проверок|тест|сборк|линтер|проверки типов)|пропусти |запрещено |(?:do not|don['’]t|never) (?:run|execute|rerun|build|test)|skip |avoid |without (?=running|tests?|checks?|building)|no (?:tests?|commands?|checks?)\b)/i
const targets = { test: /\b(?:tests?|pytest|unittest)\b|тест/i, typecheck: /\b(?:type-?check|tsc)\b|тип(?:ы|ов)/i,
  build: /\bbuild\b|сборк|собира/i, lint: /\blint\b|линтер/i }
const allChecks = /\b(?:checks?|commands?|shell|anything)\b|команд|проверок|проверки(?! типов)|ничего не запускай/i
const portable = { test: ['node --test', 'python -m pytest', 'python -m unittest', 'pytest', 'go test ./...', 'cargo test', 'dotnet test'],
  build: ['cargo build', 'dotnet build', 'go build ./...'], typecheck: ['tsc --noEmit', 'cargo check'], lint: ['cargo clippy'] }
const labels = { test: 'тесты', build: 'сборка', typecheck: 'проверка типов', lint: 'линтер' }
const manifest = /^(?:package\.json|(?:pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)|go\.mod|Cargo\.toml|pyproject\.toml|pytest\.ini|\.gitignore)$/

function paths(input, directory, isPatch = false) {
  const patch = isPatch && (input?.patchText ?? input?.patch ?? input?.input ?? input)
  const names = []
  if (typeof patch === 'string') {
    for (const [, action, file] of patch.matchAll(/^\*\*\* (Update File|Delete File|Add File|Move to): (.+)$/gm)) {
      if (action === 'Move to' && names.length) names.at(-1).removed = true
      names.push({ file, removed: action === 'Delete File' })
    }
  }
  const single = input?.path ?? input?.filePath ?? input?.file_path
  if (!names.length && typeof single === 'string') names.push({ file: single, removed: false })
  return names.map(({ file, removed }) => ({ file: path.relative(directory, path.resolve(directory, file)).replaceAll('\\', '/'), removed }))
}

// Only exact, standalone foreground commands, in the project root. Neither
// shell output nor a successful read is evidence that a test actually ran.
function canonical(command) {
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return
  return command.replace(/[ \t]+/g, ' ').replace(/^ | $/g, '').replace(/^(npm|yarn|pnpm|bun) run test$/, '$1 test')
}
export function checkName(command, checks) {
  const text = canonical(command)
  if (!text) return
  for (const [key, cmd] of Object.entries(checks)) {
    if (text === canonical(cmd)) return key
  }
  for (const [key, commands] of Object.entries(portable)) if (!checks[key] && commands.includes(text)) return key
}

function atRoot(input, directory) {
  return [input?.workdir, input?.cwd].every(dir => dir === undefined ||
    (typeof dir === 'string' && normalize(path.resolve(directory, dir)) === normalize(directory)))
}

function successfulShell(e, directory) {
  const meta = e.result?.metadata ?? {}
  const codes = [meta.exitCode, meta.exit, meta.code].filter(c => c !== undefined)
  return codes.length > 0 && codes.every(c => c === 0) && atRoot(e.input, directory) && atRoot(meta, directory) &&
    !e.input?.background && !meta.background && !meta.signal && !meta.timedOut && !meta.aborted && !meta.cancelled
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
  touched = new Set()
  receipts = new Map()
  diagnostics = new Map()
  batch = []
  symbols = []
  cacheHits = 0
  compacted = 0
  repeats = 0
  peakChecks = 0
  pressure = ''
  reviewFiles = new Set()
  inspectedBy = new Map()
  commands = new Map()
  passed = new Set()
  failures = new Map()
  unavailable = new Set()
  required = new Set()
  requested = new Set()
  excluded = new Set()
  explicit = new Set()
  revision = 0
  reviewRound = 0
  writes = 0
  verifying = 0
  fixes = 0
  changed = false
  review = ''
  clocks = { model: new Clock(), tools: new Clock(), wait: new Clock(), repair: new Clock() }
  constructor({ sessionID, agent, started, directory, mode, checks, hints, query, swarm, suggestions = true, tokens }) {
    Object.assign(this, { sessionID, agent, started, directory, mode, checks, hints, swarm, suggestions })
    this.discovery = new Discovery(directory, started)
    this.usage = new Usage(sessionID, tokens)
    this.request(query, true)
  }
  request(text, user = false) {
    if (/(?:по очереди|по одной|последовательн|не (?:запускай |выполняй )?(?:параллельн|одновременно)|\b(?:sequentially|serially|one at a time|in order|do not (?:run in parallel|parallelize))\b)/iu.test(text)) this.serial = true
    for (const part of (text ?? '').replace(/`/g, '').replace(/[ \t]+/g, ' ').split(clauses)) {
      if (skip.test(part) || prohibited.test(part)) {
        if (user && prohibited.test(part)) {
          const all = allChecks.test(part)
          for (const [key, match] of Object.entries(targets)) if (all || match.test(part)) this.excluded.add(key)
        }
        continue
      }
      for (const [key, match] of Object.entries(requested)) if (match.test(part.trim())) this.requested.add(key)
      if (user) for (const [cmd] of part.matchAll(/\b(?:npm|pnpm|yarn|bun) (?:run )?(?:test|type-?check|build|lint)(?=\s|$)/g)) {
        this.explicit.add(canonical(cmd))
      }
    }
    this.update(this.checks)
  }
  invalidate() {
    this.revision++
    this.diagnostics.clear()
    this.passed.clear()
    this.commands.clear()
    this.review = ''
    this.inspectedBy.clear()
  }
  update(checks) {
    if (Object.keys({ ...this.checks, ...checks }).some(k => this.checks[k] !== checks[k])) this.invalidate()
    this.checks = checks
    this.required = new Set([...this.requested].filter(k => !this.excluded.has(k)))
    if (!this.changed) return
    const keys = ['test', 'typecheck', 'build', 'lint'].filter(k => checks[k] && !this.excluded.has(k) && (this.mode === 'maximum' || k !== 'lint'))
    if (!keys.length && checks.lint && !this.excluded.has('lint')) keys.push('lint')
    for (const key of this.mode === 'fast' ? keys.slice(0, 1) : keys) this.required.add(key)
  }
  get needsReview() { return this.changed && this.swarm && this.mode === 'maximum' }
  reviewedBy(id) {
    const reads = this.inspectedBy.get(id)
    return !this.reviewFiles.size || reads?.size === this.reviewFiles.size
  }
  get parallel() { return this.pressure ? 1 : modes[this.mode].parallel }
  // Swarm slots and foreground shell batches have separate limits.
  get serialChecks() { return this.mode === 'fast' || !!this.pressure || !!this.serial }
  get together() {
    if (this.serialChecks || this.busy || this.unavailable.size || this.failures.size) return []
    const group = this.pending.filter(k => this.batch.includes(k) && this.checks[k] && !this.excluded.has(k))
    return group.length < 2 ? [] : group.slice(0, 2).map(k => this.checks[k])
  }
  get failed() { return new Set(this.failures.values()) }
  get pending() {
    return [...new Set([...this.required].filter(k => !this.passed.has(k)).concat([...this.failed]))]
  }
  get manual() { return this.changed && !this.required.size && !this.passed.size && !this.failures.size }
  get complete() {
    return (!this.outcome || this.outcome === 'succeeded') && !this.busy && !this.pending.length && this.passed.size > 0 &&
      (!this.needsReview || this.review === 'approved')
  }
  get busy() { return !!this.refreshing || this.writes > 0 || this.verifying > 0 }
  command(key) {
    for (const [name, failed] of this.failures) if (failed === key) return name
    return this.commands.get(key) ?? this.checks[key] ?? labels[key]
  }
  before(e, time = Date.now()) {
    const worker = e.sessionID !== this.sessionID
    const clock = worker ? undefined : e.tool === 'swarm_wait' ? this.clocks.wait : this.clocks.tools
    const id = `${e.sessionID}:${e.id}`
    if (this.calls.has(id)) return
    clock?.start(id, time)
    const edit = edits.has(e.tool)
    if (edit) {
      // Revoke old evidence immediately: a failed or interrupted patch can be partial.
      this.writes++
      this.invalidate()
    }
    const review = !worker && e.tool === 'swarm' && e.input?.action === 'review'
    if (review) {
      this.reviewRound++
      this.review = ''
      this.inspectedBy.clear()
    }
    const command = !worker && e.tool === 'shell' && atRoot(e.input, this.directory) && canonical(e.input?.command)
    const key = command && (this.failures.get(command) ?? checkName(command, this.checks))
    const verifying = review || !!key || (!worker && e.tool === 'autopilot' && e.input?.action === 'check')
    if (verifying) this.verifying++
    this.calls.set(id, { clock, revision: this.revision, overlap: this.writes > 0, verifying, review, reviewRound: this.reviewRound,
      tool: e.tool, edit, key, command: key ? command : undefined, background: e.input?.background })
    if (key && !e.input?.background) this.peakChecks = Math.max(this.peakChecks,
      [...this.calls.values()].filter(c => c.key && !c.background).length)
  }
  after(e, time = Date.now()) {
    const id = `${e.sessionID}:${e.id}`, call = this.calls.get(id)
    if (!call) return
    this.calls.delete(id)
    call.clock?.stop(id, time)
    if (call.verifying) this.verifying--
    const ok = call.tool === e.tool && e.status === 'completed' && !e.result?.isError && !e.result?.error
    if (e.sessionID === this.sessionID) this.discovery.observe(e, time)
    if (call.edit) {
      this.writes--
      const names = paths(e.input, this.directory, call.tool === 'patch' || call.tool === 'apply_patch')
      if (!names.length || names.some(({ file }) => !docs.test(file))) this.changed = true
      for (const { file: f, removed } of names) {
        if (!visible(f)) continue
        // Swarm can be confirmed or Maximum requested after these edits.
        if (ok && !docs.test(f)) {
          const key = normalize(path.resolve(this.directory, f))
          if (removed) this.reviewFiles.delete(key)
          else this.reviewFiles.add(key)
        }
        if (removed) {
          if (ok) { this.repairs.delete(f); this.touched.delete(f) }
          continue
        }
        if (ok && !docs.test(f) && this.touched.size < 12) this.touched.add(f)
        if (ok && this.failed.size && this.repairs.size < 20) this.repairs.add(f)
      }
      this.update(this.checks)
      const ignore = !names.length || names.some(({ file }) => /(?:^|\/)\.gitignore$/i.test(file))
      const refresh = ignore || names.some(({ file }) => manifest.test(file))
      const edited = ok && !refresh && names.every(n => !n.removed) ? names.map(n => n.file) : undefined
      return { refresh, edited, ignore, files: names.map(n => n.file), removed: names.filter(n => n.removed).map(n => n.file) }
    }
    if (e.sessionID !== this.sessionID) {
      if (ok && e.tool === 'read' && !e.result?.metadata?.directory && e.result?.metadata?.type !== 'directory' &&
          this.review && call.reviewRound === this.reviewRound && !call.overlap && call.revision === this.revision) {
        for (const { file } of paths(e.input, this.directory)) {
          const key = normalize(path.resolve(this.directory, file))
          if (!this.reviewFiles.has(key)) continue
          const reads = this.inspectedBy.get(e.sessionID) ?? new Set()
          reads.add(key)
          this.inspectedBy.set(e.sessionID, reads)
        }
      }
      return
    }
    // A successful coordinator operation also proves Swarm was active if
    // its state RPC is still unavailable. Never lift this requirement mid-turn.
    if (ok && (e.tool === 'swarm' || e.tool === 'swarm_wait')) this.swarm = true
    if (ok && e.tool === 'swarm' && e.input?.action === 'resume') {
      const files = e.result?.metadata?.swarmResumeFiles
      if (Array.isArray(files)) {
        const previous = files.filter(file => visible(file) && !docs.test(file))
        if (previous.length) {
          this.invalidate()
          this.changed = true
          for (const file of previous) this.reviewFiles.add(normalize(path.resolve(this.directory, file)))
          this.update(this.checks)
        }
      }
    }
    if (e.tool === 'autopilot' && e.input?.action === 'plan' && ok && Array.isArray(e.input.plan)) this.request(e.input.plan.join('\n'))
    if (e.tool === 'autopilot' && ['check', 'fail', 'blocked'].includes(e.input?.action) && ok) this.invalidate()
    // A stale result cannot certify the new revision. A denial still applies
    // across edits, so don't prompt for that command again in this turn.
    if ((call.overlap || call.revision !== this.revision || this.writes) && (!call.key || ok)) return
    if (call.review && call.reviewRound === this.reviewRound && ok) {
      this.review = 'working'
    }
    const { key, command } = call
    if (!key) return
    this.diagnostics.delete(command)
    if (ok && !call.background && canonical(e.input?.command) === command && successfulShell(e, this.directory)) {
      this.failures.delete(command)
      this.unavailable.delete(command)
      if (!this.failures.size) this.clocks.repair.stop('fix', time)
      if (!this.failed.has(key) && checkName(command, this.checks) === key) {
        this.passed.add(key)
        this.commands.set(key, command)
      }
    } else {
      // Only a fresh retry of this runner can clear a failure, even after an edit.
      for (const other of this.calls.values()) if (other.command === command) other.overlap = true
      if (!this.failures.size) { this.fixes++; this.clocks.repair.start('fix', time) }
      this.failures.set(command, key)
      // A tool error can be a denied request. Don't prompt for another attempt
      // when the command didn't return a foreground process result.
      const meta = e.result?.metadata ?? {}
      if (!ok || call.background || meta.background || ![meta.exitCode, meta.exit, meta.code].some(Number.isInteger)) {
        this.unavailable.add(command)
      }
      this.passed.delete(key)
      this.commands.delete(key)
    }
  }
  verify() {
    if (this.busy) throw Error('Дождись окончания правок и проверок.')
    if (this.unavailable.size || this.pending.some(k => this.excluded.has(k))) {
      throw Error('Accelerator: проверка недоступна. Не повторяй запрещённую команду, укажи blocked.')
    }
    const missing = this.pending.map(k => this.command(k))
    if (this.manual) missing.push('команда проверки проекта')
    if (this.needsReview && this.review !== 'approved') missing.push('одобрение после swarm(action="review", brief="…") и swarm_wait')
    if (missing.length) throw Error(`Accelerator: не хватает проверок: ${missing.join(', ')}. Выполни их отдельно. Если недоступны или запрещены, укажи blocked.`)
  }
  guidance() {
    const failed = this.failed
    const missing = this.pending.filter(k => !this.excluded.has(k) && !this.unavailable.has(this.command(k))).map(k =>
      failed.has(k) || this.checks[k] ? this.command(k) : `${k} (if applicable: ${portable[k].join(' or ')})`)
    const review = !this.needsReview || this.review === 'approved' ? '' : this.review === 'working' ? 'Wait for Swarm review.' :
      this.review ? 'Review did not approve. Read findings, correct and request review again, or report blocked.' :
        'After edits call swarm(action="review",brief="all changed source files to read and acceptance criteria"), then swarm_wait. Resolve findings.'
    const guide = []
    if (missing.length) guide.push(`Pending: ${missing.join(', ')}.`)
    if (this.together.length) guide.push(`If independent and permitted, issue these as parallel foreground shell calls in one step: ${this.together.join(', ')}. Run other checks separately.`)
    else if (this.serialChecks && missing.length > 1) guide.push('Run checks one at a time.')
    if (this.passed.size) guide.push(`Already passed: ${[...this.passed].map(k => this.command(k)).join(', ')}. Reuse until the next edit.`)
    if (this.unavailable.size) guide.push('Missing foreground result. Never retry a denial. Report unverified work or blocked.')
    else if (this.excluded.size && (this.manual || this.failures.size)) guide.push('Respect excluded checks. Report unverified work or blocked.')
    else if (this.manual) guide.push(`No known project script. Use the applicable exact command (${Object.values(portable).flat().join(', ')}) or report unavailable.`)
    if (review) guide.push(review)
    return guide.join(' ')
  }
  snapshot(now = Date.now()) {
    const end = this.ended ?? now
    const tokens = this.tokens ?? this.usage.tokens
    const times = Object.fromEntries(Object.entries(this.clocks).map(([k, clock]) => [k, clock.value(end)]))
    const keys = new Set([...this.required, ...this.failed, ...this.passed])
    return { mode: this.mode, active: !this.ended, started: this.started, elapsed: Math.max(0, end - this.started), times, fixes: this.fixes,
      ...(tokens === undefined ? {} : { tokens }), pressure: this.pressure, parallel: this.parallel, peakChecks: this.peakChecks,
      together: this.together, compacted: this.compacted, repeats: this.repeats, cacheHits: this.cacheHits,
      diagnostics: [...this.diagnostics.values()], symbols: this.symbols,
      ...this.discovery.snapshot(), suggestions: this.suggestions,
      hints: this.hints, outcome: this.outcome ?? '', manual: this.manual, complete: this.complete,
      checks: [...keys].map(k => ({ name: this.command(k), status: this.failed.has(k) ? 'failed' : this.passed.has(k) ? 'passed' : 'pending' })),
      review: this.needsReview ? this.review === 'approved' ? 'passed' : this.review && this.review !== 'working' ? 'failed' : 'pending' : '' }
  }
}
