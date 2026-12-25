import path from 'node:path'
import { lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { references, visible } from './project.js'
import { textOf } from './insights.js'

const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go']
const dependency = /^\s*(?:import\s+(?:[^'";]*?\s+from\s+)?|export\s+[^'";]+?\s+from\s+|(?:const|let|var)\s+[^=]+=\s*require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/
const declaration = /^\s*(?:(?:export|default|declare|abstract|async|public|pub)\s+)*(?:(?:function\s*\*?|class|interface|type|enum|def|func|fn|struct)\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|\w+)\s*=>))/
const identifier = /[A-Za-z_$][\w$]*/g
const tests = /(?:^|\/)(?:tests?\/|[^/]*\.(?:spec|test)\.)/i

// Preserve the spelling from the authorized listing. Discovery folds case on
// Windows, while a project may contain capital letters or even ambiguous names.
const listings = new WeakMap()
export function listed(files, file) {
  if (!file) return
  let names = listings.get(files)
  if (!names) {
    const exact = new Set(files), folded = new Map()
    if (process.platform === 'win32') {
      for (const name of exact) {
        const key = name.toLowerCase()
        folded.set(key, folded.has(key) ? undefined : name)
      }
    }
    names = { exact, folded }
    listings.set(files, names)
  }
  if (names.exact.has(file)) return file
  if (process.platform === 'win32') return names.folded.get(file.toLowerCase())
}

function resolveImport(source, specifier, files) {
  const base = path.posix.join(path.posix.dirname(source), specifier)
  const exact = listed(files, base)
  if (exact) return exact
  const stem = base.replace(/\.js$/, '')
  for (const ext of extensions) {
    const file = listed(files, stem + ext) ?? listed(files, `${stem}/index${ext}`)
    if (file) return file
  }
}

// Only parse text OpenCode has already returned to this participant. No source
// copies, import expressions or prompts survive in the per-chat index.
export function outline(file, body, files, offset = 1) {
  const symbols = [], imports = new Set()
  let probes = 0
  for (const [i, line] of body.slice(0, 64000).split(/\r?\n/, 1200).entries()) {
    if (line.length > 600) continue
    const numbered = /^\s*(\d{1,7}): (.*)$/.exec(line), code = numbered?.[2] ?? line
    const name = declaration.exec(code)
    if (name && symbols.length < 64) {
      const symbol = name[1] ?? name[2]
      if (symbol.length >= 3 && symbol.length <= 64) symbols.push({ symbol, line: numbered ? Number(numbered[1]) : offset + i })
    }
    if (imports.size >= 8 || probes >= 24) continue
    const specifier = dependency.exec(code)?.[1]
    if (!specifier || specifier.length > 160) continue
    probes++
    const target = resolveImport(file, specifier, files)
    if (target && target !== file) imports.add(target)
  }
  return { symbols, imports: [...imports] }
}

// Never follow a newly substituted parent symlink. This is a freshness check
// of directory entries in the authorized listing, never a source read.
async function stamp(directory, file) {
  if (!visible(file)) return
  let target = directory
  try {
    const parts = file.split('/')
    for (const [i, part] of parts.entries()) {
      target = path.join(target, part)
      const stat = await lstat(target)
      if (stat.isSymbolicLink()) return
      if (i < parts.length - 1) { if (!stat.isDirectory()) return; continue }
      if (stat.isFile() && stat.nlink === 1) return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    }
  } catch { /* Removed or inaccessible. */ }
}

export class SourceIndex {
  entries = new Map()
  epoch = 0
  constructor(directory) { this.directory = directory }
  invalidate(files) {
    this.epoch++
    if (!files?.length) this.entries.clear()
    else for (const file of files) this.entries.delete(file)
  }
  async observe(file, result, files, offset, limit) {
    if (!file || !files.includes(file) || !extensions.includes(path.posix.extname(file).toLowerCase())) return
    const body = textOf(result?.content)
    if (!body || body.slice(0, 64000).includes('\0') || result.metadata?.directory || result.metadata?.type === 'directory') return
    const epoch = this.epoch, version = await stamp(this.directory, file)
    if (!version || epoch !== this.epoch) return
    // Index only bytes actually returned by the native read. A hit saves the
    // parser and import resolution; permission checks and file reads stay native.
    const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 1
    const range = `${start}:${limit ?? ''}`
    const digest = createHash('sha256').update(body.slice(0, 64000)).digest('hex')
    const previous = this.entries.get(file)
    const same = previous?.version === version && previous.files.deref() === files
    const cached = same && previous.ranges.get(range)
    if (cached === digest) {
      this.entries.delete(file); this.entries.set(file, previous)
      return true
    }
    // A different result for a known range supersedes the old outline even
    // if the filesystem clock did not advance. Keep no copies of source text.
    const ranges = same && !cached ? previous.ranges : new Map()
    const entry = outline(file, body, files, start)
    if (ranges.size) {
      const lines = new Map(entry.symbols.map(s => [s.line, s.symbol]))
      const symbols = entry.symbols.concat(previous.symbols.filter(s => !lines.has(s.line)))
      const imports = [...new Set(entry.imports.concat(previous.imports))]
      // Don't report a hit for an older range if any of its entries fell out.
      const replaced = previous.symbols.some(s => lines.has(s.line) && lines.get(s.line) !== s.symbol)
      if (symbols.length > 64 || imports.length > 8 || replaced) ranges.clear()
      entry.symbols = symbols.slice(0, 64)
      entry.imports = imports.slice(0, 8)
    }
    ranges.set(range, digest)
    if (ranges.size > 8) ranges.delete(ranges.keys().next().value)
    this.entries.delete(file)
    this.entries.set(file, { ...entry, version, ranges, files: new WeakRef(files) })
    if (this.entries.size > 48) this.entries.delete(this.entries.keys().next().value)
    return false
  }
  async find(query, files, hints, limit) {
    if (!this.entries.size) return []
    const words = new Set(query.match(identifier) ?? []), scoped = references(query.replaceAll('\\', '/')).size
    const epoch = this.epoch, matches = []
    let probes = 0
    for (const [file, entry] of this.entries) {
      if (scoped && !hints.includes(file) || !files.includes(file)) continue
      const hit = entry.symbols.find(s => words.has(s.symbol))
      if (!hit) continue
      if (++probes > 6) break
      const version = await stamp(this.directory, file)
      if (this.epoch !== epoch) return []
      if (entry !== this.entries.get(file)) continue
      if (version !== entry.version) { this.entries.delete(file); continue }
      matches.push({ file, ...hit })
      if (matches.length >= Math.min(3, limit)) break
    }
    return this.epoch === epoch ? matches : []
  }
  get count() {
    let n = 0
    for (const entry of this.entries.values()) n += entry.symbols.length
    return n
  }
}

// Prepare at most two next hops, scoped to explicit requests for dependencies
// or tests. No speculative disk access; even an imported path must be indexed.
export function interest(query) {
  if (references(query.replaceAll('\\', '/')).size) return 0
  const topic = query.replace(/(?:\b(?:do not|don't|skip|avoid|without|never)\b|(?<!\p{L})(?:не|без|пропусти)(?!\p{L}))[^,;.!?\n]*/giu, '')
    .replace(/\b(?:npm|pnpm|bun|yarn)(?: run)? test\b|\b(?:run|execute) (?:the )?tests?\b|(?:запусти|прогони) тесты/giu, '')
  return (/\b(?:tests?|specs?)\b|тест/iu.test(topic) ? 1 : 0) +
    (/\b(?:dependencies|imports?|related)\b|зависимост|импорт|связан/iu.test(topic) ? 2 : 0)
}
export function related(file, query, files, imports, pairs) {
  const flags = typeof query === 'number' ? query : interest(query)
  if (!flags || !files.includes(file)) return []
  const testing = flags & 1, graph = flags & 2
  if (!testing && !graph) return []
  const known = pairs.filter(pair => pair.includes(file)).flat().filter(f => f !== file)
  const next = new Set(graph ? [...imports, ...known] : known.filter(f => tests.test(f)))
  if (testing && !tests.test(file)) {
    const stem = path.posix.parse(file).name
    for (const candidate of files) {
      if (!tests.test(candidate)) continue
      const other = path.posix.parse(candidate).name
      if (other === stem || other === `${stem}.test` || other === `${stem}.spec`) next.add(candidate)
      if (next.size >= 6) break
    }
  }
  return [...next].filter(f => files.includes(f) && visible(f)).slice(0, 2)
}

function resultText(part) {
  const result = part.result
  if (result?.type === 'text' && typeof result.value === 'string') return result.value
  if (result?.type === 'content') return textOf(result.value)
}

// The request array is mutable; stored messages are not. Keep the first full
// response and its call. Search arguments are compared inside the request,
// never retained. No edits to native replay, errors or verification evidence.
export function compact(messages, receipts) {
  if (!Array.isArray(messages) || !receipts.size) return { chars: 0, repeats: 0, present: new Set() }
  const start = Math.max(0, messages.length - 80, messages.findLastIndex(m => m.role === 'user') + 1)
  const seen = new Map(), present = new Set(), calls = new Map()
  let chars = 0, repeats = 0, budget = 512000
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]
    if (!Array.isArray(m.content) || m.native || m.providerMetadata) continue
    if (m.role === 'assistant') {
      for (const p of m.content) if (p.type === 'tool-call' && receipts.has(p.id) && !p.providerExecuted && !p.namespace && !p.native && !p.providerMetadata) calls.set(p.id, p)
      continue
    }
    if (m.role !== 'tool') continue
    let copy
    for (const [j, p] of m.content.entries()) {
      const receipt = receipts.get(p.id), call = calls.get(p.id)
      if (!receipt || !call || call.name !== p.name || p.type !== 'tool-result' || p.running || p.providerExecuted || p.namespace || p.native || p.providerMetadata) continue
      const read = p.name === 'read' && !!receipt.file
      if (!read && (!['grep', 'glob'].includes(p.name) || p.name !== receipt.search || !call.input)) continue
      const body = resultText(p)
      if (!body || (budget -= body.length) < 0) continue
      if (read) { present.delete(receipt.file); present.add(receipt.file) }
      if (body.length < 400) continue
      const key = read ? receipt.key : receipt.search
      const group = seen.get(key) ?? []
      const prior = group.find(entry => entry.body === body && isDeepStrictEqual(entry.input, call.input))
      if (!prior) {
        if (group.length < 16) group.push({ body, id: p.id, input: call.input })
        seen.set(key, group); continue
      }
      if (p.id === prior.id || !/^[\w.-]{1,128}$/.test(prior.id)) continue
      const note = read ? `Identical read, same file and range as ${prior.id} above.` : `Identical ${p.name} input and result as ${prior.id} above.`
      const result = { ...p.result, value: p.result.type === 'content' ? [{ type: 'text', text: note }] : note }
      copy ??= m.content.slice()
      copy[j] = { ...p, result }
      chars += body.length - note.length; repeats++
    }
    if (copy) messages[i] = { ...m, content: copy }
  }
  return { chars, repeats, present }
}
