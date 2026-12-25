import path from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'

const working = p => p.state === 'working' || p.state === 'waiting'
const failed = p => p.state === 'error' || p.state === 'stopped'
export const active = room => room?.phase === 'planning' || room?.phase === 'running'
const limit = { people: 9, turns: 27, perMember: 5, messages: 80, idle: 5 * 60_000, duration: 15 * 60_000 }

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
  const labelKey = text => text.normalize('NFC').replace(/\s+/g, ' ').replace(/[.!?]+$/, '').toLowerCase()
  // Briefs are self-contained. Renaming a focus alone doesn't change the work.
  const signature = p => JSON.stringify([labelKey(p.role), p.brief, [...p.after].sort()])
  const assigned = new Map(owners.filter(p => !p.keys.length && p.state !== 'done').map(p => [signature(p), p.name]))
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
    const member = { name, role, focus, brief: string(t.brief, 3000), files: owned, keys,
      after: [...new Set((t.after ?? []).map(s => string(s, 32).toLowerCase()))],
      state: 'waiting', inbox: [], turns: 0, controller: new AbortController() }
    if (!keys.length) {
      const key = signature(member), other = assigned.get(key)
      if (other) throw Error(`У @${other} уже такое поручение. Используй его результат или уточни отдельные критерии.`)
      assigned.set(key, name)
    }
    return member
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
    this.parallel = limit.people
    this.title = ''
    this.version = this.turns = this.messages = this.seen = this.merged = 0
    this.people = []
    this.posts = []
    this.listeners = new Set()
  }
  snapshot() {
    return { sessionID: this.sessionID, enabled: true, version: this.version, phase: this.phase, title: this.title,
      turns: this.turns, merged: this.merged, followUpsLeft: this.followUpsLeft, parallel: this.parallel, review: this.reviewState,
      ...(this.reviewer?.sessionID ? { reviewerID: this.reviewer.sessionID } : {}),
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
  add(tasks, title, review = false) {
    if (!active(this)) throw Error('Команда не запущена.')
    const members = plan(this.people, tasks, this.host.directory)
    if (this.reserveReview && !this.reviewer && !review && this.people.length + members.length === limit.people) {
      throw Error('Maximum: оставь одно место для итогового ревью. Объедини связанные поручения.')
    }
    if (title) this.title = string(title, 80)
    this.phase = 'running'
    this.people.push(...members)
    if (review) this.reviewer = members[0]
    for (const p of members) this.posts.push({ from: 'core', to: [p.name], kind: 'brief', text: p.brief })
    this.schedule()
  }
  get reviewState() {
    const p = this.reviewer
    if (p?.state !== 'done') return p?.state ?? ''
    return p.inspected && /^REVIEW_OK\r?\n\s*\S/.test(p.result.text) ? 'approved' : 'changes'
  }
  review(brief) {
    const text = 'Use read on the changed files this turn. Inspect against the criteria. Do not edit or message peers. Start your final response with REVIEW_OK on its own line only if verified, otherwise REVIEW_FIX. Follow with evidence.\n' + string(brief, 2700)
    if (this.busy) throw Error('Сначала дождись завершения работы через swarm_wait.')
    if (this.reviewer) {
      if (failed(this.reviewer) || this.reviewer.turns >= limit.perMember || !this.followUpsLeft) throw Error('Ревью недоступно. Сообщи о блокировке.')
      this.post('core', this.reviewer.name, text)
      return
    }
    const name = Array.from({ length: limit.people }, (_, i) => 'review' + (i + 1)).find(id => !this.people.some(p => p.name === id))
    this.add([{ name, role: 'Ревью', focus: 'Итоговые изменения', brief: text }], undefined, true)
  }
  // Reserve a first run for every possible assignment, even ones added later.
  // A nonempty inbox on an already started worker reserves ONE more turn.
  get followUpsLeft() {
    let left = limit.turns - limit.people
    for (const p of this.people) {
      if (!p.turns) continue
      left -= p.turns - 1
      if (p.inbox.length && !failed(p)) left--
    }
    return left
  }
  post(from, address, text, wake = true) {
    if (!active(this)) throw Error('Команда уже остановлена.')
    const target = string(address, 50).toLowerCase().replace(/^@/, '')
    text = string(text, 3000)
    const group = target.startsWith('role:') ? target.slice(5) : ''
    const unavailable = this.people.find(p => p.name === target && p.state === 'error' && p.name !== from)
    const peers = this.people.filter(p => !failed(p) && p.name !== from &&
      (p !== this.reviewer || from === 'user' || from === 'core' && target === p.name) &&
      (target === 'all' || p.name === target || (group && p.role.toLowerCase() === group)))
    const core = from !== 'core' && ['all', 'core', 'coordinator'].includes(target)
    if (!peers.length && !core && !unavailable) throw Error('Нет доступных получателей: ' + target)
    // A duplicate direct request cannot buy an extra worker turn. Keep user
    // input, broadcasts, new revisions and the independent reviewer separate.
    const peer = peers.length === 1 && peers[0].name === target ? peers[0] : undefined
    if (wake && peer && peer !== this.reviewer && from !== 'user' &&
        peer.inbox.some(({ direct, post }) => direct && post.from === from && post.text === text)) {
      this.merged++; this.changed()
      return { sent: [peer.name], merged: true }
    }
    if (this.messages >= limit.messages) throw Error(from === 'user'
      ? 'Доска заполнена. Отправь сообщение в основной чат.'
      : 'Лимит сообщений исчерпан. Укажи нерешённые вопросы в итоговом ответе.')
    // A worker's broadcast is informational: don't start up to eight more sessions.
    const boardOnly = !wake || (target === 'all' && from !== 'user' && from !== 'core')
    const sent = [], deferred = []
    if (unavailable) deferred.push(unavailable.name)
    const post = { from, to: sent, text, kind: boardOnly ? 'notice' : 'message' }
    this.messages++
    let left = this.followUpsLeft
    for (const p of peers) {
      if (!boardOnly && p.turns && !p.inbox.length) {
        if (p.turns >= limit.perMember || left <= 0) { deferred.push(p.name); continue }
        left--
      }
      sent.push(p.name)
      if (boardOnly) continue
      // A broadcast can have just one eligible recipient. Keep the original
      // addressing in the inbox so only direct requests are handed off.
      p.inbox.push({ post, direct: target === p.name })
      if (p.state === 'done') p.state = 'waiting'
    }
    if (core && !deferred.length) sent.push('core')
    if (sent.length) this.posts.push(post)
    if (deferred.length) {
      this.posts.push({ from, to: ['core'], kind: 'handoff', deferred,
        text: `Повторный запуск ${deferred.map(n => '@' + n).join(', ')} недоступен: ${unavailable ? 'исполнитель завершился с ошибкой' : 'исчерпан лимит'}. Запрос координатору:\n${text}` })
    }
    this.schedule()
    return { sent, ...(boardOnly ? { boardOnly } : {}), ...(deferred.length ? { deferred, forwardedTo: 'core' } : {}) }
  }
  get busy() { return this.people.some(working) }
  fail(p, text) {
    p.state = 'error'
    this.posts.push({ from: p.name, to: ['core'], kind: 'error', text })
    // A follow-up queued during the failed turn never reached its recipient.
    // Forward direct requests only, keeping broadcasts and other recipients intact.
    for (const { post, direct } of p.inbox.splice(0)) {
      if (!direct) continue
      this.posts.push({ from: post.from, to: ['core'], kind: 'handoff', deferred: [p.name],
        text: `@${p.name} не успел получить запрос. Передано координатору:\n${post.text}` })
    }
  }
  schedule() {
    if (!active(this)) return
    let free = this.parallel - this.people.filter(p => p.state === 'working').length
    for (const p of this.people) {
      if (p.state !== 'waiting') continue
      const sources = p.after.map(name => this.people.find(o => o.name === name))
      if (sources.some(failed)) { this.fail(p, 'Не поступил результат зависимого задания.'); continue }
      if (sources.some(working) || free <= 0) continue
      free--
      p.state = 'working'
      p.inspected = false
      this.turns++
      const inputs = p.turns++ ? [] : sources.map(o => o.result)
      inputs.push(...p.inbox.splice(0).map(item => item.post))
      void this.run(p, inputs)
    }
    this.changed()
  }
  async run(p, inputs) {
    p.inFlight = true
    const signal = p.controller.signal
    // Time spent in the queue doesn't count. Only progress from this worker
    // extends the idle timer; a looping worker still has a hard deadline.
    const timeout = reason => {
      if (signal.aborted || p.state !== 'working' || p.progress !== progress) return
      this.fail(p, `${reason} Исполнитель остановлен. ${p.files.length ? 'Проверь частичные изменения в назначенных файлах.' : 'Заверши проверку в основном чате.'}`)
      p.controller.abort()
      this.schedule()
    }
    const deadline = setTimeout(() => timeout('Достигнут предел в 15 минут на запуск.'), limit.duration)
    // Stream fragments only update a timestamp. Avoid reallocating timers per token.
    let idleAt = Date.now() + limit.idle
    const progress = () => {
      if (!signal.aborted && p.progress === progress) idleAt = Date.now() + limit.idle
    }
    const checkIdle = () => {
      const remaining = idleAt - Date.now()
      if (remaining > 0) idle = setTimeout(checkIdle, Math.min(limit.idle, remaining))
      else timeout('За 5 минут не было активности модели или инструментов.')
    }
    let idle = setTimeout(checkIdle, limit.idle)
    const dispose = () => {
      clearTimeout(idle)
      clearTimeout(deadline)
      p.progress = undefined
    }
    p.progress = progress
    signal.addEventListener('abort', dispose, { once: true })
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
      signal.removeEventListener('abort', dispose)
      dispose()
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
        const request = wakeOnRequest && this.posts.slice(cursor).some(p => (p.kind === 'message' || p.kind === 'handoff') && p.to.includes('core'))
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
    return { title: this.title, phase: this.phase, busy: this.busy, parallel: this.parallel, review: this.reviewState, cursor: start + posts.length,
      more: start + posts.length < this.posts.length, followUpsLeft: this.followUpsLeft, messagesLeft: limit.messages - this.messages,
      members: this.people.map(({ name, role, focus, state, turns }) => ({ name, role, focus, state, turns })), posts }
  }
}
