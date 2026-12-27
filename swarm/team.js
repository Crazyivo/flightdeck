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

const labelKey = text => text.normalize('NFC').replace(/\s+/g, ' ').replace(/[.!?]+$/, '').toLowerCase()
const label = p => JSON.stringify([labelKey(p.role), labelKey(p.focus)])
// A renamed focus alone doesn't change the work. File scopes and inputs do.
const signature = p => JSON.stringify([labelKey(p.role), labelKey(p.brief), [...p.after].sort(), [...p.keys].sort()])

function plan(existing, tasks, directory, reviewer, donors) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length + existing.length > limit.people) throw Error('В команде может быть до девяти исполнителей.')
  const names = new Set(['core', 'user', 'all', 'coordinator', 'map', 'board', ...existing.map(p => p.name)])
  const owners = existing.filter(p => !failed(p) || p.inFlight)
  // Only add() may replace a failed worker. Reassignment needs a completed donor.
  const files = new Set((donors ? existing.filter(p => !donors.has(p)) : owners).flatMap(p => p.keys))
  const work = new Set(owners.map(label))
  const assigned = new Map(owners.filter(p => !p.keys.length && p.state !== 'done').map(p => [signature(p), p.name]))
  const batch = tasks.map(t => {
    const name = string(t.name, 32).toLowerCase(), role = string(t.role, 32), focus = string(t.focus, 40)
    if (!/^[a-z][\w-]*$/.test(name) || names.has(name)) throw Error('Выбери уникальный адрес латиницей: ' + name)
    const key = label({ role, focus })
    if (work.has(key)) throw Error('Укажи разные направления для одной роли.')
    names.add(name); work.add(key)
    if (!Array.isArray(t.files ?? []) || (t.files?.length ?? 0) > 20) throw Error('Нужен список до 20 файлов в поручении.')
    if (!Array.isArray(t.after ?? [])) throw Error('Нужен список зависимостей.')
    const owned = (t.files ?? []).map(f => string(f, 512))
    const keys = owned.map(f => fileKey(directory, f))
    for (const key of keys) {
      if (files.has(key)) throw Error(`У файла ${key} уже есть исполнитель.`)
      files.add(key)
    }
    const member = { name, role, focus, brief: string(t.brief, 3000), files: owned, keys,
      after: [...new Set((t.after ?? []).map(s => string(s, 32).toLowerCase()))] }
    if (!keys.length) {
      const key = signature(member), other = assigned.get(key)
      if (other) throw Error(`У @${other} уже такое поручение. Используй его результат или уточни отдельные критерии.`)
      assigned.set(key, name)
    }
    return member
  })
  // During reuse, check the entire graph: an edge can close a cycle through
  // older assignments. For a new batch preserve the order of ready workers.
  const ready = new Set(existing.filter(p => p !== reviewer && !failed(p)).map(p => p.name))
  if (donors) {
    // The existing graph is acyclic; exclude every descendant of the target.
    const descendants = new Set([batch[0].name])
    for (const name of descendants) {
      for (const p of existing) if (p.after.includes(name)) descendants.add(p.name)
    }
    for (const name of descendants) ready.delete(name)
  }
  const pending = [...batch], ordered = []
  while (pending.length) {
    const i = pending.findIndex(p => p.after.every(id => ready.has(id)))
    if (i < 0) throw Error('Неизвестная, остановленная или циклическая зависимость.')
    const [p] = pending.splice(i, 1)
    ordered.push(p); ready.add(p.name)
  }
  return ordered
}

function queue(p, at) {
  p.state = 'waiting'
  p.queuedAt = at
  p.startedAt = p.firstTokenAt = p.endedAt = undefined
}

function remainingFiles(owner, taken) {
  const keep = (_, i) => !taken.has(owner.keys[i])
  return { keys: owner.keys.filter(keep), files: owner.files.filter(keep) }
}

// One team per active user turn. Its host supplies the OpenCode session adapter.
export class Team {
  #refreshing = false
  #reviewTimer
  constructor(sessionID, host) {
    this.sessionID = sessionID
    this.host = host
    this.phase = 'ready'
    this._parallel = limit.people
    this.title = ''
    this.version = this.turns = this.messages = this.seen = this.merged = this.peak = 0
    this.people = []
    this.posts = []
    this.assignments = []
    this.listeners = new Set()
  }
  get parallel() { return this.reserveReview ? Math.min(limit.people - 1, this._parallel) : this._parallel }
  set parallel(n) {
    if (!Number.isInteger(n) || n < 1 || n > limit.people) throw Error('Параллелизм должен быть от 1 до 9.')
    if (n === this._parallel) return
    this._parallel = n
    this.schedule()
  }
  get running() { return this.people.filter(p => p.state === 'working').length }
  get slots() {
    const reserved = !!(this.reserveReview || this.reviewer), running = this.running
    const used = this.people.length - Number(!!this.reviewer), max = limit.people - Number(reserved)
    const free = this.#refreshing || this.reviewer?.state === 'working' ? 0 : Math.max(0, this.parallel - running)
    return { used, limit: max, available: max - used, running, free, reserved }
  }
  get reviewPending() { return !!((this.reserveReview || this.needsReview) && !this.reviewer) }
  snapshot() {
    return { sessionID: this.sessionID, enabled: true, version: this.version, phase: this.phase, title: this.title,
      turns: this.turns, tokens: this.people.reduce((sum, p) => sum + p.tokens, 0), merged: this.merged,
      followUpsLeft: this.followUpsLeft, parallel: this.parallel, review: this.reviewState,
      reviewPending: this.reviewPending, slots: this.slots, peak: this.peak, assignments: this.assignments.slice(),
      ...(this.reviewer?.sessionID ? { reviewerID: this.reviewer.sessionID } : {}),
      people: this.people.map(p => {
        const { name, role, focus, after, files, brief, state, sessionID, activity, queuedAt, startedAt, firstTokenAt, endedAt,
          turns, assignmentTurn, tokens } = p
        // RPC rejects undefined values; zero is a valid timestamp.
        return { name, role, focus, after, files, brief, state, ...(sessionID ? { sessionID } : {}),
          queuedAt, turns, assignmentTurn, tokens, reviewer: p === this.reviewer,
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
          ...(state === 'working' && activity ? { activity } : {}) }
      }), posts: this.posts.slice() }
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
  #assign(members, kind, reason, transferFrom = []) {
    const at = Date.now()
    for (const p of members) {
      p.assignmentTurn = p.turns + 1
      // Plans are topologically ordered. Bind to the assignment that this
      // name denotes now, even if the worker is reused before we can start.
      p.sources = p.after.map(name => this.people.find(o => o.name === name).assignment)
      p.assignment = { name: p.name, turn: p.assignmentTurn }
      p.result = undefined
      queue(p, at)
      this.posts.push({ from: 'core', to: [p.name], kind: 'brief', text: p.brief })
    }
    this.assignments.push({ kind, at, reason, names: members.map(p => p.name), transferFrom,
      tasks: members.map(({ name, role, focus, after, files, assignmentTurn }) => ({ name, role, focus, after, files, assignmentTurn })) })
    this.schedule()
  }
  add(tasks, title, review = false, reason) {
    if (!active(this)) throw Error('Команда не запущена.')
    const members = plan(this.people, tasks, this.host.directory, this.reviewer)
    if (tasks.some(t => t.transferFrom?.length)) throw Error('Для передачи файлов используй повторное назначение.')
    if (review && (this.busy || this.reviewer || members.length !== 1 || members[0].keys.length || members[0].after.length)) {
      throw Error('Для итогового ревью нужен отдельный исполнитель только для чтения.')
    }
    if (!review && members.length > this.slots.available) {
      throw Error('Maximum: оставь одно место для итогового ревью. Объедини связанные поручения.')
    }
    const kind = review ? 'review' : this.slots.used ? 'expand' : 'add'
    const reasons = tasks.filter(t => t.reason !== undefined).map(t => string(t.reason, 300))
    const why = reason === undefined ? [...new Set(reasons)].join('; ') : string(reason, 300)
    if (title) this.title = string(title, 80)
    this.phase = 'running'
    // A replacement owns the recovered paths exclusively. Preserve the old
    // scope in the journal so it cannot block a later transfer by the new owner.
    const taken = new Set(members.flatMap(p => p.keys))
    for (const p of this.people) {
      if (failed(p) && !p.inFlight && p.keys.some(key => taken.has(key))) Object.assign(p, remainingFiles(p, taken))
    }
    for (const p of members) Object.assign(p, { canWrite: !!p.keys.length, inbox: [], promptRequests: [], delivered: [],
      turns: 0, tokens: 0, controller: new AbortController() })
    this.people.push(...members)
    if (review) this.reviewer = members[0]
    this.#assign(members, kind, why)
  }
  reassign(name, task) {
    if (!active(this)) throw Error('Команда не запущена.')
    name = string(name, 32).toLowerCase()
    const p = this.people.find(o => o.name === name)
    if (!p || p === this.reviewer || p.state !== 'done' || p.inFlight) throw Error('Нужен завершивший работу исполнитель, кроме итогового ревьюера.')
    if (p.turns >= limit.perMember || this.followUpsLeft <= 0) throw Error('Исчерпан лимит повторных запусков.')
    if (task.name !== undefined && string(task.name, 32).toLowerCase() !== name) throw Error('Нельзя изменить адрес исполнителя.')
    const files = task.files ?? p.files
    if (files.length && !p.canWrite) throw Error('Исполнителю только для чтения нельзя назначить запись.')
    const reason = task.reason === undefined ? '' : string(task.reason, 300)
    const sources = task.transferFrom ?? []
    if (!Array.isArray(sources) || sources.length > limit.people) throw Error('Укажи список владельцев файлов.')
    const donors = new Set()
    for (const id of sources) {
      const owner = string(id, 32).toLowerCase()
      const donor = this.people.find(o => o.name === owner)
      if (!donor || donor === p || donor === this.reviewer || donor.state !== 'done' || donor.inFlight || donors.has(donor)) {
        throw Error(`Передача невозможна: нужен завершивший работу владелец @${owner}.`)
      }
      donors.add(donor)
    }
    // Stage the complete new graph, file keys and donor scopes before mutating any session.
    const [next] = plan(this.people.filter(o => o !== p), [{ name, role: task.role ?? p.role, focus: task.focus ?? p.focus,
      brief: task.brief, files, after: task.after }], this.host.directory, this.reviewer, donors)
    if (signature(next) === signature(p)) throw Error(`У @${name} уже такое поручение.`)
    const taken = new Set(next.keys)
    const transfers = [...donors].map(donor => {
      const scope = remainingFiles(donor, taken)
      if (scope.keys.length === donor.keys.length) throw Error(`Не указаны файлы для передачи от @${donor.name}.`)
      return { donor, scope }
    })
    for (const { donor, scope } of transfers) Object.assign(donor, scope)
    // Only a successful reassignment detaches the old result from the session.
    p.assignment.completed = { state: 'done', result: p.result }
    Object.assign(p, next)
    this.#assign([p], 'reassign', reason, [...donors].map(o => o.name))
  }
  get reviewState() {
    const p = this.reviewer
    if (p?.state !== 'done') return p?.state ?? ''
    if (this.people.some(o => working(o) && o.keys.length)) return 'changes'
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
  // A queued assignment or an inbox reserves one follow-up, even with both.
  get followUpsLeft() {
    let left = limit.turns - limit.people
    for (const p of this.people) {
      if (!p.turns) continue
      left -= p.turns - 1
      if ((p.state === 'waiting' || p.inbox.length) && !failed(p)) left--
    }
    return left
  }
  post(from, address, text, wake = true) {
    if (!active(this)) throw Error('Команда уже остановлена.')
    if (from === this.reviewer?.name) throw Error('Итоговый ревьюер работает отдельно.')
    const target = string(address, 50).toLowerCase().replace(/^@/, '')
    text = string(text, 3000)
    const group = target.startsWith('role:') ? target.slice(5) : ''
    const unavailable = this.people.find(p => p.name === target && p.state === 'error' && p.name !== from &&
      (p !== this.reviewer || from === 'user' || from === 'core'))
    const peers = this.people.filter(p => !failed(p) && p.name !== from &&
      (p !== this.reviewer || from === 'user' || from === 'core' && target === p.name) &&
      (target === 'all' || p.name === target || (group && p.role.toLowerCase() === group)))
    const core = from !== 'core' && ['all', 'core', 'coordinator'].includes(target)
    if (!peers.length && !core && !unavailable) throw Error('Нет доступных получателей: ' + target)
    // A duplicate direct request cannot buy an extra worker turn. Keep user
    // input, broadcasts, new revisions and the independent reviewer separate.
    const peer = peers.length === 1 && peers[0].name === target ? peers[0] : undefined
    if (wake && peer && peer !== this.reviewer && from !== 'user' &&
        [...peer.inbox, ...peer.delivered].some(({ direct, post }) => direct && post.from === from && post.text === text)) {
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
      if (!boardOnly && p.turns && p.state !== 'waiting' && !p.inbox.length) {
        if (p.turns >= limit.perMember || left <= 0) { deferred.push(p.name); continue }
        left--
      }
      sent.push(p.name)
      if (boardOnly) continue
      // A broadcast can have just one eligible recipient. Keep the original
      // addressing in the inbox so only direct requests are handed off.
      const at = Date.now()
      p.inbox.push({ post, direct: target === p.name, at })
      if (p.state === 'done') queue(p, at)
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
  #handoff(p) {
    // Cover the initial prompt, later context updates, and still queued requests.
    for (const { post, direct } of [...p.promptRequests.splice(0), ...p.delivered.splice(0), ...p.inbox.splice(0)]) {
      if (!direct) continue
      this.posts.push({ from: post.from, to: ['core'], kind: 'handoff', deferred: [p.name],
        text: `@${p.name} не завершил запрос. Передано координатору:\n${post.text}` })
    }
  }
  fail(p, text) {
    p.state = 'error'
    p.endedAt = Date.now()
    this.posts.push({ from: p.name, to: ['core'], kind: 'error', text })
    this.#handoff(p)
    // Reuse can put a dependent before its source in the roster.
    for (const child of this.people) {
      if (child.state === 'waiting' && child.sources.includes(p.assignment)) this.fail(child, 'Не поступил результат зависимого задания.')
    }
  }
  #awaitingWriter() {
    const reviewer = this.reviewer
    if (reviewer?.state !== 'waiting' || !this.people.some(p => failed(p) && p.inFlight && p.keys.length)) {
      if (this.#reviewTimer !== undefined) clearTimeout(this.#reviewTimer)
      this.#reviewTimer = undefined
      return false
    }
    // Abort requests can outlive the worker's timers. Never approve while a
    // cancelled edit may still finish, or leave a reviewer parked indefinitely.
    this.#reviewTimer ??= setTimeout(() => {
      this.#reviewTimer = undefined
      if (!active(this) || reviewer.state !== 'waiting') return
      this.fail(reviewer, 'Не удалось подтвердить остановку исполнителя с правом записи за 5 минут. Проверь изменения вручную.')
      this.schedule()
    }, limit.idle)
    return true
  }
  schedule() {
    if (!active(this)) return
    // Consider the reviewer last, including when an earlier worker was reused
    // or the last queued dependency failed synchronously in this pass.
    const waiting = this.people.filter(p => p.state === 'waiting' && p !== this.reviewer)
    const awaitingWriter = this.#awaitingWriter()
    if (this.reviewer?.state === 'waiting') waiting.push(this.reviewer)
    for (const p of waiting) {
      if (p.state !== 'waiting') continue
      const sources = p.sources.map(source => source.completed ?? this.people.find(o => o.assignment === source))
      if (sources.some(failed)) { this.fail(p, 'Не поступил результат зависимого задания.'); continue }
      if (this.#refreshing || sources.some(working) || this.reviewer?.state === 'working') continue
      if (p === this.reviewer && (this.writes?.size || awaitingWriter || this.people.some(o => o !== p && working(o)))) continue
      const running = this.running
      if (running >= this.parallel) continue
      if (p.keys.length && this.reviewer) this.reviewer.inspected = false
      p.state = 'working'
      p.startedAt = Date.now()
      p.concurrent = running + 1
      this.peak = Math.max(this.peak, p.concurrent)
      p.inspected = false
      this.turns++
      const inputs = ++p.turns === p.assignmentTurn ? sources.map(o => o.result) : []
      // These requests are already in the prompt. Keep them for handoff only:
      // the host injects p.delivered into each subsequent model context.
      p.promptRequests = p.inbox.splice(0)
      inputs.push(...p.promptRequests.map(item => item.post))
      void this.run(p, inputs)
    }
    this.changed()
  }
  #interrupt(p) {
    const refresh = p.inFlight && this.host.refresh && !this.#refreshing && this.people.some(o => o.state === 'waiting')
    if (refresh) this.#refreshing = true
    p.controller.abort()
    // Publish the interruption and fail dependent work immediately. While the
    // policy is pending, even a concurrent completion must not start the queue.
    this.schedule()
    if (refresh) void this.#refresh()
  }
  interruptFailedRun(p, reason) {
    if (p.state !== 'working' || p.controller.signal.aborted) return
    this.fail(p, `${reason} Исполнитель остановлен. ${p.files.length ? 'Проверь частичные изменения в назначенных файлах.' : 'Заверши проверку в основном чате.'}`)
    this.#interrupt(p)
  }
  async #refresh() {
    try { await this.host.refresh(this) }
    catch { /* Keep the last known limit when the policy is unavailable. */ }
    finally {
      this.#refreshing = false
      this.schedule()
    }
  }
  async run(p, inputs) {
    p.inFlight = true
    p.delivered = []
    const signal = p.controller.signal
    // Time spent in the queue doesn't count. Only progress from this worker
    // extends the idle timer; a looping worker still has a hard deadline.
    const timeout = reason => {
      if (signal.aborted || p.state !== 'working' || p.progress !== progress) return
      this.interruptFailedRun(p, reason)
    }
    const deadline = setTimeout(() => timeout('Достигнут предел в 15 минут на запуск.'), limit.duration)
    // Stream fragments only update a timestamp. Avoid reallocating timers per token.
    let idleAt = Date.now() + limit.idle
    const progress = (token = false) => {
      if (signal.aborted || p.progress !== progress) return false
      const now = Date.now()
      idleAt = now + limit.idle
      if (!token || p.firstTokenAt !== undefined) return false
      p.firstTokenAt = now
      this.changed()
      return true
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
      if (p.inbox.length) queue(p, p.inbox[0].at)
      else { p.state = 'done'; p.endedAt = Date.now() }
    } catch {
      if (!signal.aborted) this.fail(p, 'Исполнитель не вернул завершённый ответ. Проверь сессию.')
    } finally {
      p.inFlight = false
      p.promptRequests = []
      p.delivered = []
      p.activity = ''
      signal.removeEventListener('abort', dispose)
      dispose()
      if (!signal.aborted || this.reviewer?.state === 'waiting') this.schedule()
    }
  }
  kill(name) {
    const p = this.people.find(o => o.name === name)
    if (!p) throw Error('Неизвестный исполнитель.')
    if (failed(p)) return
    p.state = 'stopped'
    p.endedAt ??= Date.now()
    this.#handoff(p)
    this.posts.push({ from: 'core', to: [p.name], kind: 'message', text: 'Задание остановлено.' })
    this.#interrupt(p)
  }
  stop(reason = 'stopped') {
    this.phase = reason
    if (this.#reviewTimer !== undefined) clearTimeout(this.#reviewTimer)
    this.#reviewTimer = undefined
    for (const p of this.people) {
      if (working(p)) { p.state = 'stopped'; p.endedAt = Date.now() }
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
      reviewPending: this.reviewPending, slots: this.slots, peak: this.peak,
      more: start + posts.length < this.posts.length, followUpsLeft: this.followUpsLeft, messagesLeft: limit.messages - this.messages,
      members: this.people.map(({ name, role, focus, state, turns, after, assignmentTurn, canWrite }) =>
        ({ name, role, focus, state, turns, after, assignmentTurn, canWrite })), posts }
  }
}
