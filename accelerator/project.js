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
    line = line.trim().replace(/\/$/, '')
    if (!line || /^[!#]/.test(line)) continue
    if (rules.length >= 128 || line.length > 160) return null
    const local = line.includes('/')
    const pattern = line.replace(/^\//, '')
    rules.push((file, name) => path.matchesGlob(local ? file.slice(prefix.length) : name, pattern))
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

export async function scan(directory, signal) {
  const files = [], root = new Set(), queue = [{ prefix: '', rules: [] }]
  let scripts, partial = false, visited = 0
  if ([homedir(), path.parse(directory).root].some(d => normalize(d) === normalize(directory)) ||
      !await lstat(directory).then(stat => stat.isDirectory(), () => false)) {
    return { files, checks: {}, partial: true }
  }
  for (let i = 0; i < queue.length; i++) {
    signal?.throwIfAborted()
    const { prefix, rules } = queue[i], dir = path.join(directory, prefix)
    try {
      if (prefix && await lstat(path.join(dir, '.git')).catch(e => e.code !== 'ENOENT')) continue
      const local = await ignores(dir, prefix)
      if (!local) { partial = true; continue }
      const filters = rules.concat(local)
      for await (const entry of await opendir(dir)) {
        if (++visited > 12000 || files.length >= 5000 || signal?.aborted) return { files, checks: commands(root, scripts), partial: true }
        const name = entry.name, file = prefix + name
        if (excluded.test(name) || /\.env(?:\.|$)/i.test(name) || entry.isSymbolicLink() || filters.some(f => f(file, name))) continue
        if (!prefix) root.add(name)
        if (entry.isDirectory()) {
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
  return { files: files.sort(), checks: commands(root, scripts), partial }
}

// One bounded, lazily refreshed snapshot shared by all chats and workers here.
export class Project {
  constructor(directory, signal) {
    this.directory = directory
    this.signal = signal
    this.expires = 0
  }
  invalidate() { this.expires = 0 }
  async get() {
    if (!this.pending && this.expires <= Date.now()) {
      this.expires = Date.now() + 30_000
      this.pending = scan(this.directory, this.signal).then(result => {
        this.snapshot = result
      }).catch(() => {
        this.expires = 0
        this.snapshot = { files: [], checks: {}, partial: true }
      }).finally(() => { this.pending = undefined })
    }
    if (this.pending) {
      await this.pending
      // A change may arrive while a shared scan is reading the old manifest.
      if (this.expires === 0 && !this.signal?.aborted && !this.snapshot.partial) return this.get()
    }
    return this.snapshot
  }
}

const words = s => s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? []
const aliases = { авторизац: 'auth', вход: 'login', корзин: 'cart', заказ: 'order', профил: 'profile',
  пользовател: 'user', сесси: 'session', настрой: 'settings', токен: 'token', оплат: 'payment', поиск: 'search' }
const common = new Set(['the', 'for', 'and', 'file', 'test', 'tests', 'spec', 'src', 'ts', 'js', 'md', 'json', 'tsx', 'css', 'html', 'app'])
// Reuse the token index across chats and workers. Replacing a snapshot also
// drops its index; no file content or user queries are retained here.
const indexes = new WeakMap()
function lookup(files) {
  let index = indexes.get(files)
  if (index) return index
  index = new Map()
  for (const file of files) {
    const name = path.posix.basename(file).toLowerCase()
    for (const term of new Set([...words(file), name])) {
      if (!index.has(term)) index.set(term, [])
      index.get(term).push(file)
    }
  }
  indexes.set(files, index)
  return index
}
export function suggest(files, text, recent, count) {
  const query = text.slice(0, 4000).replaceAll('\\', '/').toLowerCase()
  const terms = new Set(words(text.slice(0, 4000)).filter(w => !common.has(w)).slice(0, 64))
  for (const [stem, term] of Object.entries(aliases)) if (query.includes(stem)) terms.add(term)
  const last = new Set(recent), ranked = [], index = lookup(files), candidates = new Set()
  for (const term of [...terms, ...query.split(/[\s/"'`<>(),;:]+/)]) {
    for (const file of index.get(term) ?? []) candidates.add(file)
  }
  for (const file of candidates) {
    const name = path.posix.basename(file), lower = file.toLowerCase()
    let score = query.includes(lower) ? 100 : query.includes(name.toLowerCase()) ? 50 : 0
    for (const word of new Set(words(file))) if (terms.has(word)) score += name.toLowerCase().includes(word) ? 8 : 3
    if (!score) continue
    if (last.has(file)) score += 2
    if (/\b(test|spec)\b/.test(lower)) score++
    ranked.push({ file, score })
  }
  ranked.sort((a, b) => b.score - a.score || a.file.length - b.file.length)
  return ranked.slice(0, count).map(item => item.file)
}
