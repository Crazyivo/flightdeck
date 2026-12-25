import { lstat, opendir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const excluded = /^(?:\.|node_modules$|vendor$|dist$|out$|build$|coverage$|target$|__pycache__$|venv$|bin$|obj$|generated$|tmp$|cache$|(?:secrets?|credentials?|private|passwords?|id_rsa|api[-_]?keys?)(?:[._-]|$))/i
const source = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|s[ac]ss|less|mdx?|pyi?|rs|go|java|kt|cs|[ch](?:pp|xx)?|rb|php|swift|dart|lua|sql|toml|json|ya?ml|ps1|sh)$/i
const generated = /(?:\.min\.[a-z]+|\.generated\.\w+|(?:package|pnpm)-lock\.(?:json|yaml)|npm-shrinkwrap\.json)$/i
export const normalize = dir => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir)

// Only relative source paths go to the model. Neither source bodies nor script
// bodies are cached. Do not follow symlinks, submodules or nested repositories.
export function visible(file) {
  return typeof file === 'string' && file.length <= 200 && !/[\\:\x00-\x1f\x7f]/.test(file) &&
    file.split('/').every(part => part && !excluded.test(part) && !/\.env(?:\.|$)/i.test(part)) && source.test(file) && !generated.test(file)
}

async function smallFile(file) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw Error('Skipped manifest')
  return readFile(file, 'utf8')
}

// Support ordinary ignore globs. Ignore negations conservatively: a missed
// suggestion is preferable to surfacing a path the user had hidden.
async function ignores(dir, prefix) {
  let text
  try { text = await smallFile(path.join(dir, '.gitignore')) }
  catch (e) { return e.code === 'ENOENT' ? [] : null }
  const rules = []
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/(?<!\\) +$/, '').replace(/\/$/, '')
    if (!line || /^[!#]/.test(line)) continue
    if (rules.length >= 128 || line.length > 160) return null
    const local = line.includes('/')
    const pattern = line.replace(/^\//, '').replace(/\\([ !#])/g, '$1')
    // Common extensions can be checked without parsing a glob per entry.
    // Preserve anchoring for /*.ext and subdirectory-specific rules.
    if ((!local || line.startsWith('**/')) && /^(?:\*\*\/)?\*\.[\w.-]+$/.test(pattern)) {
      const suffix = pattern.slice(pattern.lastIndexOf('*') + 1)
      const lower = suffix.toLowerCase()
      rules.push((_, name) => process.platform === 'win32' ? name.toLowerCase().endsWith(lower) : name.endsWith(suffix))
      continue
    }
    // Literal rules (including escaped leading ! and #) do not need a glob
    // parser. Keep rules with a slash relative to the declaring directory.
    const glob = /[*?\[]/.test(pattern), key = pattern.toLowerCase()
    rules.push((file, name) => {
      const target = local ? file.slice(prefix.length) : name
      if (glob) return path.matchesGlob(target, pattern)
      return process.platform === 'win32' ? target.toLowerCase() === key : target === pattern
    })
  }
  return rules
}

function commands(root, scripts) {
  const manager = root.has('pnpm-lock.yaml') ? 'pnpm' : root.has('yarn.lock') ? 'yarn' :
    root.has('bun.lockb') || root.has('bun.lock') ? 'bun' : 'npm'
  const checks = {}
  for (const key of ['test', 'typecheck', 'build', 'lint']) {
    const script = key === 'typecheck' && !scripts?.typecheck ? 'type-check' : key
    const body = scripts?.[script]
    if (typeof body === 'string' && body.trim() && !/no test specified/i.test(body)) {
      checks[key] = `${manager} ${key === 'test' ? 'test' : 'run ' + script}`
    }
  }
  if (!checks.test) {
    if (root.has('go.mod')) checks.test = 'go test ./...'
    else if (root.has('Cargo.toml')) checks.test = 'cargo test'
    else if (root.has('pytest.ini') || root.has('pyproject.toml') && root.has('tests')) checks.test = 'python -m pytest'
  }
  return checks
}

// Script names alone say nothing about side effects. Only offer a batch for
// simple separate runners, never builds, lifecycle hooks or chained scripts.
function independent(scripts) {
  const simple = { test: /^(?:node --test|vitest run|jest --runInBand)$/, typecheck: /^tsc --noEmit$/, lint: /^eslint (?:\.|src)$/ }
  return Object.keys(simple).filter(key => {
    const name = key === 'typecheck' && !scripts?.typecheck ? 'type-check' : key
    return typeof scripts?.[name] === 'string' && simple[key].test(scripts[name].trim()) &&
      !scripts['pre' + name] && !scripts['post' + name]
  })
}

export async function scan(directory, signal, { rootOnly = false, width = 6 } = {}) {
  const files = [], root = new Set(), queue = [{ prefix: '', rules: [] }]
  let scripts, partial = false, visited = 0
  if ([homedir(), path.parse(directory).root].some(d => normalize(d) === normalize(directory)) ||
      !await lstat(directory).then(stat => stat.isDirectory(), () => false)) {
    return { files, checks: {}, partial: true }
  }
  // Overlap directory I/O without opening an entire tree at once. Children
  // inherit their parent's complete ignore rules before joining the queue.
  let full = false
  async function visit({ prefix, rules }) {
    const dir = path.join(directory, prefix)
    try {
      if (prefix && await lstat(path.join(dir, '.git')).catch(e => e.code !== 'ENOENT')) return
      if (signal?.aborted || full) return
      const local = await ignores(dir, prefix)
      if (!local) { partial = true; return }
      if (signal?.aborted || full) return
      const filters = rules.concat(local)
      for await (const entry of await opendir(dir, { bufferSize: 128 })) {
        if (signal?.aborted) return
        if (++visited > 12000 || files.length >= 5000) { full = true; return }
        const name = entry.name, file = prefix + name
        if (excluded.test(name) || /\.env(?:\.|$)/i.test(name) || entry.isSymbolicLink()) continue
        if (prefix && !entry.isDirectory() && !source.test(name)) continue
        if (filters.some(f => f(file, name))) continue
        if (!prefix) root.add(name)
        if (entry.isDirectory()) {
          // The root names (including tests/) are enough to detect runners.
          if (rootOnly) continue
          if (queue.length < 400 && file.split('/').length <= 8) queue.push({ prefix: file + '/', rules: filters })
          else partial = true
        } else if (entry.isFile() && visible(file)) {
          files.push(file)
          if (file === 'package.json') {
            try { scripts = JSON.parse(await smallFile(path.join(dir, name))).scripts } catch { partial = true }
          }
        }
      }
    } catch { partial = true }
  }
  for (let i = 0; i < queue.length && !full;) {
    signal?.throwIfAborted()
    const batch = queue.slice(i, i + (width === 1 ? 1 : 6))
    i += batch.length
    await Promise.all(batch.map(visit))
  }
  signal?.throwIfAborted()
  const batch = independent(scripts)
  return { files: files.sort(), checks: commands(root, scripts), partial: partial || full,
    ...(batch.length > 1 && !partial && !full ? { batch } : {}) }
}

// One bounded, lazily refreshed snapshot shared by all chats and workers here.
export class Project {
  constructor(directory, signal, { rootOnly = false } = {}) {
    this.directory = directory
    this.signal = signal
    this.rootOnly = rootOnly
    this.expires = 0
  }
  invalidate(edited, discard = false, removed = []) {
    // Ignore rules changed: even passive consumers must stop seeing old paths.
    if (discard) this.snapshot = undefined
    if (removed.length && this.snapshot) {
      const gone = new Set(removed)
      const files = this.snapshot.files.filter(file => !gone.has(file))
      if (files.length !== this.snapshot.files.length) this.snapshot = { ...this.snapshot, files }
    }
    // An in-place change to a known source cannot change the path index.
    // Never extend its TTL, or skip a refresh during an in-flight scan.
    if (!discard && !this.pending && this.expires > Date.now() && edited?.length &&
        edited.every(file => this.snapshot.files.includes(file))) return
    this.expires = 0
  }
  async get(retry = true, width = 6) {
    if (this.pending) return this.pending
    if (this.expires > Date.now()) return this.snapshot
    this.expires = Date.now() + 30_000
    this.pending = scan(this.directory, this.signal, { rootOnly: this.rootOnly, width }).then(result => {
      this.pending = undefined
      // Share one retry. Under continuous edits never publish a stale file list
      // or hold the model indefinitely; leave the cache expired for the next call.
      if (!this.expires && retry && !this.signal?.aborted) return this.get(false, width)
      if (!this.expires || this.signal?.aborted) result = { files: [], checks: {}, partial: true }
      // Even after a TTL refresh the path list is often identical. Keep its
      // lazy indexes, but always publish the newly detected commands and flags.
      const prior = this.snapshot?.files
      if (prior?.length === result.files.length && prior.every((file, i) => result.files[i] === file)) result.files = prior
      this.snapshot = result
      return result
    }, () => {
      this.pending = undefined
      this.expires = 0
      this.snapshot = { files: [], checks: {}, partial: true }
      return this.snapshot
    })
    return this.pending
  }
}

const words = s => s.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
  .toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? []
const aliases = Object.entries({ авторизац: 'auth', аутентификац: 'auth', вход: 'login', корзин: 'cart', заказ: 'order',
  профил: 'profile', пользовател: 'user', сесси: 'session', настройк: 'settings', токен: 'token', оплат: 'payment',
  платеж: 'payment', платёж: 'payment', поиск: 'search' })
const common = new Set(`the for and in on of is to it or an as at from by with this that all please fix check run add update
  code bug project file files test tests spec src app lib index npm pnpm yarn bun build lint typecheck ts js jsx tsx md json css html
  на по из для это как файл файлы тест тесты проверь исправь запусти`.split(/\s+/))
// Reuse each index across chats and workers until the list of files changes.
// Neither file contents nor queries are retained here.
const indexes = new WeakMap(), filenames = new WeakMap()
function describe(entry) {
  if (entry.terms) return entry
  const { file } = entry
  const name = path.posix.basename(file), stem = name.slice(0, name.lastIndexOf('.'))
  const leaf = new Set(words(stem)), terms = new Set([...leaf, ...words(file.slice(0, -name.length))])
  return Object.assign(entry, { stem: stem.toLowerCase(), leaf, terms })
}

// A named file only needs a basename lookup. Tokenize matching paths lazily,
// so looking for one file in a large tree doesn't build the whole topic index.
function byName(files) {
  let index = filenames.get(files)
  if (index) return index
  index = new Map()
  for (const file of files) {
    if (typeof file !== 'string' || file.length > 200) continue
    const key = file.slice(file.lastIndexOf('/') + 1).toLowerCase()
    if (!index.has(key)) index.set(key, { entries: [], checked: false })
    index.get(key).entries.push({ file })
  }
  filenames.set(files, index)
  return index
}

// Raw lists can also be supplied by callers. Validate each group before use,
// including single-name fast paths, without rechecking unrelated directories.
function matches(index, name) {
  const group = index.get(name)
  if (!group) return []
  if (!group.checked) {
    group.entries = group.entries.filter(entry => visible(entry.file))
    group.checked = true
  }
  return group.entries
}

function lookup(files) {
  let index = indexes.get(files)
  if (index) return index
  index = new Map()
  const names = byName(files)
  for (const name of names.keys()) {
    for (const entry of matches(names, name)) {
      for (const term of describe(entry).terms) {
        if (common.has(term)) continue
        if (!index.has(term)) index.set(term, [])
        index.get(term).push(entry)
      }
    }
  }
  indexes.set(files, index)
  return index
}

// An explicit source reference scopes the search, even when it is absent or
// ignored. Never fall back to neighbours just because a directory matches.
export function references(query) {
  const refs = new Set()
  for (const token of query.match(/`[^`\n]+`|"[^"\n]+"|[^\s"'`«»<>()\[\]{},;:!?=#|]+/gu) ?? []) {
    const ref = token.replace(/^[`"]|[`"]$/g, '').replace(/(?:\.+|:\d+(?::\d+)?)$/, '')
    if (source.test(ref)) refs.add(ref)
  }
  return refs
}

export function suggest(files, text, recent, count) {
  if (!files.length || count <= 0) return []
  const query = text.slice(0, 4000).replaceAll('\\', '/'), refs = references(query)
  if (refs.size === 1) {
    const [ref] = refs, target = ref.replace(/^\.\//, '')
    if (ref.includes('/') && visible(target) && files.includes(target)) return [target]
    if (ref.startsWith('@') && ref.includes('/')) {
      const mention = ref.slice(1).replace(/^\.\//, '')
      if (visible(mention) && files.includes(mention)) return [mention]
    }
  }
  const terms = new Set(words(query).filter(w => !common.has(w)).slice(0, 64))
  // Keep identifiers intact too: a directory may use the same name in lowercase.
  for (const word of query.match(/[\p{L}\d]{2,}/gu) ?? []) {
    if (terms.size >= 64) break
    if (/\p{Ll}\p{Lu}/u.test(word)) terms.add(word.toLowerCase())
  }
  for (const word of [...terms]) {
    const alias = aliases.find(([stem]) => word.startsWith(stem))
    if (alias) terms.add(alias[1])
  }
  if (!refs.size && !terms.size) return []
  const last = new Set(recent), ranked = [], candidates = new Set()
  for (const ref of refs) {
    const names = byName(files)
    const literal = ref.replace(/^\.\//, '')
    const bucket = matches(names, path.posix.basename(literal).toLowerCase())
    // @ can introduce a chat mention or be part of a real filename/scope.
    const mention = ref.startsWith('@') && (ref.includes('/') ? !bucket.some(e => e.file === literal) : !bucket.length)
    const target = mention ? ref.slice(1).replace(/^\.\//, '') : literal, lower = target.toLowerCase()
    const entries = mention ? matches(names, path.posix.basename(lower)) : bucket
    const exact = ref.includes('/') && entries.find(entry => entry.file === target)
    if (exact) candidates.add(exact)
    else if (ref.includes('/')) {
      for (const entry of entries) if (entry.file.toLowerCase() === lower) candidates.add(entry)
    } else if (entries.length === 1 && refs.size === 1) {
      return [entries[0].file]
    } else {
      // If the user qualified a basename, omit same-name files in unrelated folders.
      const matches = entries.filter(entry => [...describe(entry).terms].some(t => !entry.leaf.has(t) && terms.has(t)))
      for (const entry of matches.length ? matches : entries) candidates.add(entry)
    }
  }
  if (!refs.size) {
    const index = lookup(files)
    for (const term of terms) for (const entry of index.get(term) ?? []) candidates.add(entry)
  }
  // Running or protecting tests does not make a test file the target of an edit.
  const topic = query.replace(/\b(?:npm|pnpm|yarn|bun)(?: run)? test\b|\b(?:run|execute) (?:the )?tests?\b|(?:запусти|прогони) тесты/giu, '')
    .replace(/\b(?:do not|don['’]t|never) (?:edit|change|touch|modify) (?:the )?tests?\b|не (?:меняй|трогай|изменяй|правь) тесты|тесты не (?:меняй|трогай|изменяй|правь)/giu, '')
  const testing = /\b(?:tests?|spec)\b|тест/iu.test(topic)
  let best = 0
  for (const entry of candidates) {
    const { file, stem, leaf, terms: parts } = describe(entry)
    let hits = 0, names = 0
    for (const part of parts) if (terms.has(part)) {
      hits++
      if (leaf.has(part)) names++
    }
    const test = /\b(?:tests?|spec)\b/i.test(file)
    // Prefer covering the whole topic, then an exact stem, then name tokens.
    // Recency can break ties, but never introduces a weaker candidate.
    const strength = refs.size ? 0 : hits * 3 + (terms.has(stem) || testing && test ? 2 : names ? 1 : 0)
    if (strength < best) continue
    if (strength > best) { best = strength; ranked.length = 0 }
    const score = hits * 8 + names * 4 + (refs.has(file) ? 4 : 0) + (last.has(file) ? 2 : 0) + (test === testing ? 1 : 0)
    ranked.push({ file, score })
  }
  ranked.sort((a, b) => b.score - a.score || a.file.length - b.file.length || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return ranked.slice(0, count).map(item => item.file)
}
