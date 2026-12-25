import path from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'

const working = p => p.state === 'working' || p.state === 'waiting'
const failed = p => p.state === 'error' || p.state === 'stopped'
export const active = room => room?.phase === 'planning' || room?.phase === 'running'
const limit = { people: 9, turns: 27, perMember: 5, messages: 80, timeout: 300_000 }

function string(value, n) {
  if (typeof value !== 'string' || !value.trim() || value.length > n) throw Error(`Нужна непустая строка до ${n} символов.`)
  return value.trim()
}

// File ownership is explicit. Never expand a pattern into extra writable paths.
export function fileKey(directory, input) {
  const relative = path.relative(directory, path.resolve(directory, string(input, 512))).replaceAll('\\', '/')
  if (!relative || path.isAbsolute(relative) || /[:*?<>|\x00-\x1f]/.test(relative) ||
      relative.split('/').some(s => /^(?:\.{1,2}|\.git|\.opencode|node_modules)$/i.test(s) || /[. ]$/.test(s))) {
    throw Error('Нужен точный путь к файлу проекта.')
  }
  let base = realpathSync(directory)
  const parts = relative.split('/')
  for (const [index, part] of parts.entries()) {
    base = path.join(base, part)
    const stat = lstatSync(base, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw Error('Запись через ссылки запрещена.')
    }
  }
  return process.platform === 'win32' ? relative.toLowerCase() : relative
}

function plan(existing, tasks, directory) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length + existing.length > limit.people) throw Error('В команде может быть до девяти исполнителей.')
  const names = new Set(['core', 'user', 'all', 'coordinator', 'map', 'board', ...existing.map(p => p.name)])
  const owners = existing.filter(p => !failed(p) || p.inFlight)
  const files = new Set(owners.flatMap(p => p.keys))
  const work = new Set(owners.map(p => `${p.role}:${p.focus}`.toLowerCase()))
  const batch = tasks.map(t => {
    const name = string(t.name, 32).toLowerCase(), role = string(t.role, 32), focus = string(t.focus, 40)
    if (!/^[a-z][\w-]*$/.test(name) || names.has(name)) throw Error('Выбери уникальный адрес латиницей: ' + name)
    const label = `${role}:${focus}`.toLowerCase()
    if (work.has(label)) throw Error('Укажи разные направления для одной роли.')
    names.add(name); work.add(label)
    if ((t.files?.length ?? 0) > 20) throw Error('Слишком много файлов в поручении.')
    const owned = (t.files ?? []).map(f => string(f, 512))
    const keys = owned.map(f => fileKey(directory, f))
    for (const key of keys) {
      if (files.has(key)) throw Error(`У файла ${key} уже есть исполнитель.`)
      files.add(key)
    }
    return { name, role, focus, brief: string(t.brief, 3000), files: owned, keys,
      after: [...new Set((t.after ?? []).map(s => string(s, 32).toLowerCase()))],
      state: 'waiting', inbox: [], turns: 0, controller: new AbortController() }
  })
  const ordered = [], ready = new Set(existing.filter(p => !failed(p)).map(p => p.name))
  while (batch.length) {
    const i = batch.findIndex(p => p.after.every(id => ready.has(id)))
    if (i < 0) throw Error('Неизвестная, остановленная или циклическая зависимость.')
    const [p] = batch.splice(i, 1)
    ordered.push(p); ready.add(p.name)
  }
  return ordered
}

// One team per active user turn. Its host supplies the OpenCode session adapter.
export class Team {
  constructor(sessionID, host) {
    this.sessionID = sessionID
    this.host = host
    this.phase = 'ready'
    this.title = ''
    this.version = this.turns = this.messages = this.seen = 0
    this.people = []
    this.posts = []
    this.listeners = new Set()
  }
  snapshot() {
    return { sessionID: this.sessionID, enabled: true, version: this.version, phase: this.phase, title: this.title,
      people: this.people.map(({ name, role, focus, after, files, brief, state, sessionID, activity }) =>
        ({ name, role, focus, after, files, brief, state, ...(sessionID ? { sessionID } : {}),
          ...(state === 'working' && activity ? { activity } : {}) })), posts: this.posts.slice() }
  }
  changed() {
    this.version++
    this.host.notify(this.sessionID)
    for (const wake of this.listeners) wake()
  }
  begin() {
    if (active(this)) return
    this.phase = 'planning'
    this.changed()
  }
  rename(title) {
    this.title = string(title, 80)
    this.changed()
  }
  add(tasks, title) {
    if (!active(this)) throw Error('Команда не запущена.')
    const members = plan(this.people, tasks, this.host.directory)
    if (title) this.title = string(title, 80)
    this.phase = 'running'
    this.people.push(...members)
    for (const p of members) this.posts.push({ from: 'core', to: [p.name], kind: 'brief', text: p.brief })
    this.schedule()
  }
  post(from, address, text) {
    if (!active(this)) throw Error('Команда уже остановлена.')
    const target = string(address, 50).toLowerCase().replace(/^@/, '')
    text = string(text, 3000)
    const group = target.startsWith('role:') ? target.slice(5) : ''
    const peers = this.people.filter(p => !failed(p) && p.name !== from &&
      (target === 'all' || p.name === target || (group && p.role.toLowerCase() === group)))
    const to = peers.map(p => p.name)
    if (from !== 'core' && ['all', 'core', 'coordinator'].includes(target)) to.push('core')
    if (!to.length) throw Error('Нет доступных получателей: ' + target)
    if (this.messages >= limit.messages) throw Error('Лимит сообщений исчерпан. Передай нерешённые вопросы координатору.')
    const post = { from, to, text, kind: 'message' }
    this.messages++
    this.posts.push(post)
    for (const p of peers) {
      p.inbox.push(post)
      if (p.state === 'done') p.state = 'waiting'
    }
    this.schedule()
    return to
  }
  get busy() { return this.people.some(working) }
  fail(p, text) {
    p.state = 'error'
    this.posts.push({ from: p.name, to: ['core'], kind: 'error', text })
  }
  schedule() {
    if (!active(this)) return
    for (const p of this.people) {
      if (p.state !== 'waiting') continue
      const sources = p.after.map(name => this.people.find(o => o.name === name))
      if (sources.some(failed)) { this.fail(p, 'Не поступил результат зависимого задания.'); continue }
      if (sources.some(working)) continue
      if (p.turns >= limit.perMember || this.turns >= limit.turns) {
        this.fail(p, 'Достигнут лимит повторных обращений. Последние сообщения остались без ответа.'); continue
      }
      p.state = 'working'
      this.turns++
      const inputs = p.turns++ ? [] : sources.map(o => o.result)
      inputs.push(...p.inbox.splice(0))
      void this.run(p, inputs)
    }
    this.changed()
  }
  async run(p, inputs) {
    p.inFlight = true
    const signal = p.controller.signal
    const timer = setTimeout(() => {
      if (p.state !== 'working') return
      this.fail(p, 'Ответ не получен за пять минут. Проверь сессию.')
      p.controller.abort()
      this.schedule()
    }, this.host.timeout ?? limit.timeout)
    const cancelTimer = () => clearTimeout(timer)
    signal.addEventListener('abort', cancelTimer, { once: true })
    try {
      const result = await this.host.execute(this, p, inputs, signal)
      if (signal.aborted) return
      if (!result?.trim()) throw Error('Нет ответа.')
      p.result = { from: p.name, to: ['core'], kind: 'result', text: result.trim().slice(0, 6000) }
      this.posts.push(p.result)
      p.state = p.inbox.length ? 'waiting' : 'done'
    } catch {
      if (!signal.aborted) this.fail(p, 'Исполнитель не вернул завершённый ответ. Проверь сессию.')
    } finally {
      p.inFlight = false
      p.activity = ''
      signal.removeEventListener('abort', cancelTimer)
      clearTimeout(timer)
      if (!signal.aborted) this.schedule()
    }
  }
  kill(name) {
    const p = this.people.find(o => o.name === name)
    if (!p) throw Error('Неизвестный исполнитель.')
    if (failed(p)) return
    p.state = 'stopped'
    p.controller.abort()
    this.posts.push({ from: 'core', to: [p.name], kind: 'message', text: 'Задание остановлено.' })
    this.schedule()
  }
  stop(reason = 'stopped') {
    this.phase = reason
    for (const p of this.people) {
      if (working(p)) p.state = 'stopped'
      p.controller.abort()
    }
    this.changed()
  }
  // No generation or polling while the caller is parked. Recheck inside the
  // listener so a new task cannot be missed between checking and subscribing.
  wait(signal, cursor = this.posts.length, all = false, wakeOnRequest = false) {
    return new Promise((resolve, reject) => {
      const wake = () => {
        const request = wakeOnRequest && this.posts.slice(cursor).some(p => p.kind === 'message' && p.to.includes('core'))
        if (!signal.aborted && this.busy && !request && (all || this.posts.length <= cursor)) return
        this.listeners.delete(wake)
        signal.removeEventListener('abort', wake)
        if (signal.aborted) reject(signal.reason)
        else resolve()
      }
      this.listeners.add(wake)
      signal.addEventListener('abort', wake, { once: true })
      wake()
    })
  }
  read(after = 0) {
    const start = Math.max(0, Math.min(after, this.posts.length))
    const posts = this.posts.slice(start, start + 12)
    return { title: this.title, phase: this.phase, busy: this.busy, cursor: start + posts.length,
      more: start + posts.length < this.posts.length, members: this.people.map(({ name, role, focus, state }) => ({ name, role, focus, state })), posts }
  }
}
