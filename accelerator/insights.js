import { cpus, freemem, totalmem } from 'node:os'

// Sample only on demand. A single busy sample backs off immediately; use a
// lower threshold to resume so one noisy core doesn't keep flipping the UI.
export class Load {
  constructor(system = { cpus, freemem, totalmem }) { this.system = system }
  sample(now = Date.now()) {
    if (this.at !== undefined && now >= this.at && now - this.at < 1000) return this.reason
    this.at = now
    try {
      let total = 0, idle = 0
      for (const { times } of this.system.cpus()) {
        idle += times.idle
        for (const n of Object.values(times)) total += n
      }
      if (total > this.total) {
        const busy = 1 - (idle - this.idle) / (total - this.total)
        this.hot = busy >= (this.hot ? .65 : .82)
      }
      this.total = total; this.idle = idle
      const free = this.system.freemem(), ram = this.system.totalmem()
      this.low = free < Math.min(1.5 * 1024 ** 3, ram * (this.low ? .12 : .08))
      this.reason = this.low ? 'memory' : this.hot ? 'cpu' : ''
    } catch { this.reason = '' }
    return this.reason
  }
}

export const playing = text => /(?:у меня (?:сейчас )?катка|я (?:сейчас )?(?:в катке|играю в доту)|во время (?:игры|катки|матча)|while (?:i(?:'m| am) )?(?:playing|gaming))/iu.test(text)

// Keep only numeric receipts. A cumulative update can arrive before or after
// the corresponding step. Swarm creates fresh worker sessions for each turn.
function total(tokens) {
  if (!tokens) return
  const fields = [tokens.input, tokens.output, tokens.reasoning, tokens.cache?.read, tokens.cache?.write]
  if (!fields.some(Number.isSafeInteger)) return
  return fields.reduce((sum, n) => sum + (Number.isSafeInteger(n) && n > 0 ? n : 0), 0)
}

export class Usage {
  accounts = new Map()
  constructor(id, initial) { this.add(id, initial) }
  add(id, initial) {
    if (!this.accounts.has(id)) this.accounts.set(id, { base: total(initial), steps: 0, seen: new Set() })
  }
  record(id, tokens, step) {
    const a = this.accounts.get(id), n = total(tokens)
    if (!a || n === undefined) return
    if (step !== undefined) {
      if (!step || a.seen.has(step)) return
      a.seen.add(step); a.steps += n
    } else if (a.base === undefined || n <= a.base) return
    a.used = Math.max(a.used ?? 0, a.steps, step === undefined ? n - a.base : 0)
  }
  get tokens() {
    let sum
    for (const a of this.accounts.values()) if (a.used !== undefined) sum = (sum ?? 0) + a.used
    return sum
  }
}

function median(values) {
  if (!values.length) return
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : Math.round((values[mid - 1] + values[mid]) / 2)
}

export class History {
  rows = []
  save(run) {
    const { mode, elapsed, fixes, tokens, checks, manual, complete, review } = run.snapshot()
    this.rows.push({ mode, elapsed, fixes, tokens, eligible: !!(checks.length || manual || review), complete })
    if (this.rows.length > 30) this.rows.shift()
  }
  summary() {
    return ['fast', 'balanced', 'maximum'].flatMap(mode => {
      const rows = this.rows.filter(row => row.mode === mode)
      if (!rows.length) return []
      const measured = rows.filter(row => row.tokens !== undefined)
      return [{ mode, count: rows.length, elapsed: median(rows.map(r => r.elapsed)),
        checked: rows.filter(r => r.complete).length, eligible: rows.filter(r => r.eligible).length,
        fixes: rows.reduce((sum, r) => sum + r.fixes, 0), measured: measured.length,
        tokens: median(measured.map(r => r.tokens)) }]
    })
  }
}

export function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string') return content[0].text
}

// Never quote arbitrary log lines, stack messages or string assertion values
// in the system prompt. Only an indexed path and constrained scalars survive.
export function diagnose(content, files, directory) {
  const raw = textOf(content)
  if (!raw) return
  const text = raw.slice(0, 32000).replace(/\x1b\[[0-9;]*m/g, '').replaceAll('\\', '/')
  const ts = text.match(/\berror (TS\d{3,6})\b/i)
  const kind = ts?.[1].toUpperCase() ?? text.match(/\b(?:AssertionError|ERR_ASSERTION|TypeError|ReferenceError|SyntaxError|RangeError|MODULE_NOT_FOUND)\b/)?.[0]
  if (!kind) return
  const detail = { kind }
  const base = directory.replaceAll('\\', '/') + '/'
  for (const [, rawPath, line] of text.matchAll(/(?:^|[\s(])(?:file:\/\/\/?)?([^\s()]+?\.\w{1,6})(?:\(|:)(\d{1,7})(?:,|:|\)|\s|$)/gm)) {
    const file = rawPath.startsWith(base) ? rawPath.slice(base.length) : rawPath.replace(/^\.\//, '')
    if (files.includes(file)) { detail.file = file; detail.line = Number(line); break }
  }
  const scalar = label => text.match(new RegExp(`^\\s*${label}:\\s*(-?\\d{1,9}(?:\\.\\d{1,6})?|true|false|null)\\s*$`, 'im'))?.[1]
  const expected = scalar('expected'), actual = scalar('(?:received|actual)')
  if (expected && actual) Object.assign(detail, { expected, actual })
  return detail
}
