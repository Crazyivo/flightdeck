import path from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
import { chooseEffort, levels } from './intelligence.js'

const working = p => p.state === 'working' || p.state === 'waiting'
const failed = p => p.state === 'error' || p.state === 'stopped'
export const active = room => room?.phase === 'planning' || room?.phase === 'running'
const limit = { people: 9, turns: 27, perMember: 5, messages: 80, idle: 5 * 60_000, stalled: 45 * 60_000 }
const retryDelays = [5_000, 20_000]
export const retryLimit = retryDelays.length
// The adapter distinguishes a lost response from a deliberate cancellation,
// invalid assignment, permission denial or mismatched transcript.
export class RecoverableError extends Error {
  constructor(message, delay = 0) {
    super(message)
    this.delay = delay
  }
}

function string(value, n) {
  if (typeof value !== 'string' || !value.trim() || value.length > n) throw Error(`Нужна непустая строка до ${n} символов.`)
  return value.trim()
}

function specialty(t) {
  if (t.effort !== undefined && !levels.includes(t.effort)) throw Error('Неизвестный уровень effort.')
  return { requested: t.effort, effortLocked: t.effortLocked === true, why: t.effortReason ? string(t.effortReason, 240) : '',
    instructions: t.instructions ? string(t.instructions, 800) : '', criteria: t.criteria ? string(t.criteria, 600) : '',
    council: !!t.council, checkFor: t.checkFor ? string(t.checkFor, 32).toLowerCase() : '',
    assist: t.assist ? string(t.assist, 500) : '' }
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
  const names = new Set(['core', 'user', 'all', 'coordinator', 'map', 'board', 'memory', ...existing.map(p => p.name)])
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
    const member = { ...specialty(t), name, role, focus, brief: string(t.brief, 3000), files: owned, keys,
      after: [...new Set((t.after ?? []).map(s => string(s, 32).toLowerCase()))] }
    if (member.council && (keys.length || member.after.length || member.checkFor || member.assist)) throw Error('Для консилиума нужны независимые задания только на чтение.')
    if (member.checkFor) {
      if (keys.length || member.assist) throw Error('Перекрёстная проверка доступна только для чтения.')
      if (!member.after.includes(member.checkFor)) member.after.push(member.checkFor)
    }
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

function clearRetry(p) {
  if (p.retryTimer !== undefined) clearTimeout(p.retryTimer)
  p.retryTimer = undefined
}

function recovery(p) {
  if (!p.retries || !working(p)) return {}
  return { recovery: { attempt: p.retries, limit: retryLimit, reason: p.retryReason, stopping: p.controller.signal.aborted } }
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
    this.facts = []
    this.requirements = []
    this.efforts = []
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
  detail(p) {
    let waiting = ''
    if (p.state === 'waiting') {
      const missing = p.sources.filter(s => !s.completed && this.people.find(o => o.assignment === s)?.state !== 'done')
      waiting = this.phase === 'paused' ? 'На паузе' : p.retries ? 'Автоповтор' : missing.length ? 'Ждёт: ' + missing.map(s => '@' + s.name).join(', ') :
        p === this.reviewer ? 'Ждёт завершения правок' : p.providerWait ? 'Заняты места провайдера' : this.#refreshing ? 'Уточняет лимиты' : 'Лимит параллельной работы'
    }
    return { effort: p.effort, effortReason: p.effortReason, ...(p.nextEffort ? { nextEffort: p.nextEffort } : {}),
      ...(waiting ? { waiting } : {}), ...(p.checkFor ? { checkFor: p.checkFor } : {}), ...(p.helping ? { helping: p.helping } : {}),
      ...(p.council ? { council: true } : {}), ...(p.replaceable ? { replaceable: true } : {}) }
  }
  get summary() {
    const total = this.assignments.reduce((n, a) => n + a.names.length, 0)
    const completed = total - this.people.filter(p => p.state !== 'done').length
    return { efforts: this.efforts, progress: { completed, total }, requirements: this.requirements,
      ...(this.budget ? { budget: this.budget } : {}), ...(this.storageError ? { storageError: true } : {}),
      ...(this.restored ? { restored: true } : {}) }
  }
  remember(from, text) {
    text = string(text, 500)
    if (this.facts.some(f => labelKey(f.text) === labelKey(text))) return { merged: true }
    if (this.messages >= limit.messages) throw Error('Лимит сообщений исчерпан.')
    const to = this.people.filter(p => !p.council && p !== this.reviewer && p.name !== from).map(p => p.name)
    this.messages++
    this.facts.push({ from, text })
    if (this.facts.length > 12) this.facts.shift()
    this.posts.push({ from, to: [...to, 'core'], text, kind: 'notice' })
    this.changed()
    return { saved: true }
  }
  criteria(items) {
    if (!Array.isArray(items) || !items.length || items.length > 24) throw Error('Укажи до 24 требований.')
    const labels = items.map(item => string(item, 300))
    if (new Set(labels.map(labelKey)).size !== labels.length) throw Error('Требования повторяются.')
    if (this.requirements.some(r => !labels.includes(r.text))) throw Error('Нельзя удалить исходное требование.')
    this.requirements = labels.map(text => this.requirements.find(r => r.text === text) ?? { text, status: 'pending' })
    this.changed()
  }
  assess(items) {
    if (this.busy || this.writes?.size || !this.requirements.length || !Array.isArray(items) || items.length !== this.requirements.length) throw Error('Дождись команды и укажи итог по каждому требованию.')
    this.requirements = this.requirements.map(({ text }, i) => {
      const { status, evidence } = items[i]
      if (!['passed', 'blocked', 'failed'].includes(status)) throw Error('Укажи результат проверки.')
      return { text, status, evidence: string(evidence, 400) }
    })
    this.changed()
  }
  invalidate() {
    this.requirements = this.requirements.map(({ text }) => ({ text, status: 'pending' }))
  }
  setEffort(name, effort, reason) {
    const p = this.people.find(o => o.name === name)
    if (!p || failed(p) || p.effortLocked || !this.efforts.includes(effort)) throw Error('Исполнитель или effort недоступен.')
    const why = string(reason, 240)
    if (p.state === 'working') { p.nextEffort = effort; p.nextReason = why }
    else Object.assign(p, { effort, effortReason: why, nextEffort: undefined, nextReason: undefined })
    this.changed()
  }
  // A spare read-only member takes one explicitly scoped research question.
  // Keep the original owner's files and the source assignment of every dependent.
  help() {
    if (this.budget?.restricted || this.followUpsLeft < 2 || this.running >= this.parallel || this.reviewer) return
    const owner = this.people.find(o => o.state === 'working' && o.assist && !o.assisted && !o.controller.signal.aborted)
    if (!owner) return
    const helper = this.people.find(o => o.state === 'done' && !o.denied && !o.canWrite && !o.council && !o.inFlight && !o.checkFor && !o.helping && o.turns < limit.perMember)
    if (!helper) return
    try {
      this.reassign(helper.name, { brief: owner.assist, focus: `Помощь @${owner.name}`.slice(0, 40),
        reason: `Свободный специалист помогает @${owner.name}`, instructions: 'Research only. Return findings, do not change any files.' })
      helper.helping = owner.name
      owner.assisted = true
    } catch { /* A graph conflict leaves the research question with its owner. */ }
  }
  redirect(name, task, reason) {
    const p = this.people.find(o => o.name === name)
    if (!p || p === this.reviewer || !p.replaceable || p.state !== 'waiting' || p.retries !== retryLimit || p.redirected) throw Error('Замена сейчас недоступна.')
    const instructions = string(task.instructions, 800), role = string(task.role, 32), why = string(reason, 240)
    if (task.effort) this.setEffort(name, task.effort, why)
    Object.assign(p, { role, instructions, redirected: true, replaceable: false })
    this.posts.push({ from: 'core', to: [name], kind: 'notice', text: `Смена специалиста: ${role}. ${why}` })
    this.changed()
  }
  snapshot() {
    return { sessionID: this.sessionID, enabled: true, version: this.version, phase: this.phase, title: this.title, retryLimit,
      ...this.summary, facts: this.facts.slice(), turns: this.turns, tokens: this.people.reduce((sum, p) => sum + p.tokens, 0), merged: this.merged,
      followUpsLeft: this.followUpsLeft, parallel: this.parallel, review: this.reviewState,
      reviewPending: this.reviewPending, slots: this.slots, peak: this.peak, assignments: this.assignments.slice(),
      ...(this.reviewer?.sessionID ? { reviewerID: this.reviewer.sessionID } : {}),
      people: this.people.map(p => {
        const { name, role, focus, after, files, brief, state, sessionID, activity, queuedAt, startedAt, firstTokenAt, endedAt,
          turns, assignmentTurn, tokens } = p
        // RPC rejects undefined values; zero is a valid timestamp.
        return { name, role, focus, after, files, brief, state, ...this.detail(p), instructions: p.instructions, criteria: p.criteria, ...(sessionID ? { sessionID } : {}),
          queuedAt, turns, assignmentTurn, tokens, reviewer: p === this.reviewer, ...recovery(p),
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
    if (kind !== 'review') this.invalidate()
    for (const p of members) {
      Object.assign(p, chooseEffort(this, p, p.requested, p.why, p === this.reviewer))
      p.nextEffort = p.nextReason = undefined
      p.assisted = p.redirected = p.replaceable = false
      p.helping = ''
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
      tasks: members.map(({ name, role, focus, after, files, effort, assignmentTurn }) => ({ name, role, focus, after, files, effort, assignmentTurn })) })
    this.schedule()
  }
  add(tasks, title, review = false, reason) {
    if (!active(this)) throw Error('Команда не запущена.')
    const members = plan(this.people, tasks, this.host.directory, this.reviewer)
    if (members.some(p => p.council) && (members.length < 2 || members.length > 3 || members.some(p => !p.council))) throw Error('Для консилиума нужны два или три независимых специалиста.')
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
      turns: 0, tokens: 0, retries: 0, controller: new AbortController() })
    this.people.push(...members)
    if (review) this.reviewer = members[0]
    this.#assign(members, kind, why)
  }
  reassign(name, task) {
    if (!active(this)) throw Error('Команда не запущена.')
    name = string(name, 32).toLowerCase()
    const p = this.people.find(o => o.name === name)
    if (!p || p === this.reviewer || p.council || p.state !== 'done' || p.inFlight) throw Error('Нужен завершивший работу исполнитель, кроме итогового ревьюера.')
    if (p.turns >= limit.perMember || this.followUpsLeft <= 0) throw Error('Исчерпан лимит повторных запусков.')
    if (task.name !== undefined && string(task.name, 32).toLowerCase() !== name) throw Error('Нельзя изменить адрес исполнителя.')
    const files = task.files ?? p.files
    if (p.effortLocked && task.effort && task.effort !== p.effort) throw Error('Пользователь зафиксировал effort этого исполнителя.')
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
      instructions: task.instructions, criteria: task.criteria, assist: task.assist, checkFor: task.checkFor,
      effort: p.effortLocked ? p.requested : task.effort, effortReason: p.effortLocked ? p.effortReason : task.effortReason,
      effortLocked: p.effortLocked || task.effortLocked,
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
  review(brief, effort, effortReason) {
    const text = 'Use read on the changed files this turn. Inspect against the criteria. Do not edit or message peers. Start your final response with REVIEW_OK on its own line only if verified, otherwise REVIEW_FIX. Follow with evidence.\n' + string(brief, 2700)
    if (this.busy) throw Error('Сначала дождись завершения работы через swarm_wait.')
    if (this.reviewer) {
      if (failed(this.reviewer) || this.reviewer.turns >= limit.perMember || !this.followUpsLeft) throw Error('Ревью недоступно. Сообщи о блокировке.')
      if (effort) this.setEffort(this.reviewer.name, effort, effortReason || 'Уточнение глубины повторной проверки')
      this.post('core', this.reviewer.name, text)
      return
    }
    const name = Array.from({ length: limit.people }, (_, i) => 'review' + (i + 1)).find(id => !this.people.some(p => p.name === id))
    this.add([{ name, role: 'Ревью', focus: 'Итоговые изменения', brief: text, effort, effortReason }], undefined, true)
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
    const peers = this.people.filter(p => !failed(p) && p.name !== from && !p.council &&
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
    clearRetry(p)
    p.replaceable = false
    p.state = 'error'
    p.endedAt = Date.now()
    this.posts.push({ from: p.name, to: ['core'], kind: 'error', text })
    this.#handoff(p)
    // Reuse can put a dependent before its source in the roster.
    for (const child of this.people) {
      if (child.state === 'waiting' && !child.retries && child.sources.includes(p.assignment)) this.fail(child, 'Не поступил результат зависимого задания.')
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
      if (p.state !== 'waiting' || p.inFlight || p.retryTimer !== undefined) continue
      const sources = p.retries ? [] : p.sources.map(source => source.completed ?? this.people.find(o => o.assignment === source))
      if (sources.some(failed)) { this.fail(p, 'Не поступил результат зависимого задания.'); continue }
      if (this.#refreshing || sources.some(working) || this.reviewer?.state === 'working') continue
      if (p === this.reviewer && (this.writes?.size || awaitingWriter || this.people.some(o => o !== p && working(o)))) continue
      const running = this.running
      if (running >= this.parallel) continue
      p.providerWait = false
      if (this.host.pool && !this.host.pool.claim(this, p)) { p.providerWait = true; continue }
      if (p.nextEffort) {
        p.effort = p.nextEffort; p.effortReason = p.nextReason
        p.nextEffort = p.nextReason = undefined
      }
      p.replaceable = false
      if (p.keys.length && this.reviewer) this.reviewer.inspected = false
      p.state = 'working'
      p.startedAt = Date.now()
      p.concurrent = running + 1
      this.peak = Math.max(this.peak, p.concurrent)
      p.inspected = false
      this.turns++
      if (++p.turns === p.assignmentTurn) p.dependencies = sources.map(o => o.result)
      const inputs = p.turns === p.assignmentTurn || p.retries || p.restored ? p.dependencies.slice() : []
      // These requests are already in the prompt. Keep them for handoff only:
      // the host injects p.delivered into each subsequent model context.
      p.promptRequests = p.inbox.splice(0)
      inputs.push(...p.promptRequests.map(item => item.post))
      void this.run(p, inputs)
    }
    if (this.people.some(p => p.assist && !p.assisted && p.state === 'working') && !this.helping) {
      this.helping = true
      try { this.help() } finally { this.helping = false }
    }
    this.changed()
  }
  #interrupt(p) {
    const refresh = p.inFlight && this.host.refresh && !this.#refreshing && this.people.some(o => o.state === 'waiting')
    if (refresh) this.#refreshing = true
    p.controller.abort()
    // Publish the interruption and update dependent work immediately. While the
    // policy is pending, even a concurrent completion must not start the queue.
    this.schedule()
    if (refresh) void this.#refresh()
  }
  interruptFailedRun(p, reason, recoverable = true, delay = 0, stalled = false) {
    if (p.state !== 'working' || p.controller.signal.aborted) return
    if (p.denied || p.permissions.size) {
      this.fail(p, 'Доступ не подтверждён. Не повторяй действие без разрешения пользователя.')
      this.#interrupt(p)
      return
    }
    // The inbox, if nonempty, has already reserved this worker's next turn.
    // Reserve synchronously so simultaneous failures cannot overspend it.
    if (recoverable && active(this) && p.retries < retryLimit && p.turns < limit.perMember &&
        (p.inbox.length || this.followUpsLeft > 0)) {
      p.retries++
      p.retryReason = reason
      p.retryAt = undefined
      const level = this.efforts.indexOf(p.effort)
      if (stalled && level >= 0 && this.efforts[level + 1] && !p.nextEffort && !this.budget?.restricted && !p.effortLocked) {
        p.effort = this.efforts[level + 1]
        p.effortReason = 'Нет прогресса. Следующая попытка с более глубоким анализом.'
      }
      if (p.retries === retryLimit && p !== this.reviewer && !p.council) {
        p.replaceable = true
        this.posts.push({ from: p.name, to: ['core'], kind: 'message', text: `${reason} Два сбоя. Если нужен другой подход, укажи роль и инструкции через swarm(action=redirect,name=${p.name},task,reason) до последнего повтора.` })
      }
      p.retryDelay = Math.max(Number.isFinite(delay) ? delay : 0, retryDelays[p.retries - 1])
      p.inbox.unshift(...p.promptRequests.splice(0), ...p.delivered.splice(0))
      queue(p, Date.now())
      this.posts.push({ from: p.name, to: ['core'], kind: 'notice',
        text: `${reason} Автоповтор ${p.retries}/${retryLimit} через ${Math.ceil(p.retryDelay / 1000)} с после подтверждения остановки. Задание остаётся у @${p.name}.` })
      // Retain the file lock even if the host never acknowledges cancellation.
      p.retryTimer = setTimeout(() => {
        this.fail(p, 'За 5 минут не удалось подтвердить остановку. Повтор отменён. Дождись остановки перед правками.')
        this.schedule()
      }, limit.idle)
    } else {
      const exhausted = recoverable ? ' Лимит повторов исчерпан.' : ''
      this.fail(p, `${reason}${exhausted} Исполнитель остановлен. ${p.files.length ? 'Проверь частичные изменения в назначенных файлах и заверши работу.' : 'Заверши проверку в основном чате.'}`)
    }
    this.#interrupt(p)
  }
  #retry(p) {
    // Called only after execute() has released the old session. No reused
    // controller, session history or stale reads from the failed attempt.
    clearRetry(p)
    p.controller = new AbortController()
    p.sessionID = p.last = undefined
    p.retryAt = Date.now() + p.retryDelay
    p.retryTimer = setTimeout(() => {
      p.retryTimer = undefined
      if (!active(this) || p.state !== 'waiting') return
      if (this.host.refresh && !this.#refreshing) {
        this.#refreshing = true
        void this.#refresh()
      } else this.schedule()
    }, p.retryDelay)
    this.changed()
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
    p.denied = false
    p.permissions = new Set()
    const signal = p.controller.signal
    // Streams extend the idle window. File progress separately protects long
    // assignments while a loop that only emits tokens or repeats reads expires.
    let idleAt = p.startedAt + limit.idle, stalledAt = p.startedAt + limit.stalled, grace = false
    const progress = (token = false, work) => {
      if (signal.aborted || p.progress !== progress) return false
      const now = Date.now()
      idleAt = now + limit.idle
      if (work === 'completed') {
        stalledAt = now + limit.stalled
        grace = false
      } else if (work === 'editing' && !grace && idleAt > stalledAt) {
        // Allow a write already starting at the boundary to finish. Failed
        // attempts cannot renew this grace period indefinitely.
        stalledAt = idleAt
        grace = true
      }
      if (!token || p.firstTokenAt !== undefined) return false
      p.firstTokenAt = now
      this.changed()
      return true
    }
    const check = () => {
      if (signal.aborted || p.state !== 'working' || p.progress !== progress) return
      const remaining = Math.min(idleAt, stalledAt) - Date.now()
      if (remaining > 0) timer = setTimeout(check, Math.min(limit.idle, remaining))
      else this.interruptFailedRun(p, idleAt <= stalledAt ? 'За 5 минут не было активности модели или инструментов.' :
        'За 45 минут не было успешных правок или чтения новых файлов.', true, 0, stalledAt < idleAt)
    }
    let timer = setTimeout(check, limit.idle)
    const dispose = () => {
      clearTimeout(timer)
      p.progress = undefined
    }
    p.progress = progress
    signal.addEventListener('abort', dispose, { once: true })
    try {
      const result = await this.host.execute(this, p, inputs, signal)
      if (signal.aborted) return
      if (!result?.trim()) throw new RecoverableError('Исполнитель вернул пустой ответ.')
      p.retries = 0
      p.result = { from: p.name, to: ['core'], kind: 'result', text: result.trim().slice(0, 6000) }
      this.posts.push(p.result)
      if (p.helping) {
        const owner = this.people.find(o => o.name === p.helping && o.state === 'working')
        if (owner) this.posts.push({ from: p.name, to: [owner.name], kind: 'notice', text: p.result.text.slice(0, 1800) })
      }
      if (p.inbox.length) queue(p, p.inbox[0].at)
      else { p.state = 'done'; p.endedAt = Date.now() }
    } catch (error) {
      if (!signal.aborted && error instanceof RecoverableError) this.interruptFailedRun(p, error.message, true, error.delay)
      else if (!signal.aborted) this.fail(p, 'Исполнитель не вернул завершённый ответ. Проверь сессию.')
    } finally {
      p.inFlight = false
      p.promptRequests = []
      p.delivered = []
      p.activity = ''
      signal.removeEventListener('abort', dispose)
      dispose()
      this.host.pool?.release(this, p)
      if (signal.aborted && p.state === 'waiting' && p.retries && active(this)) this.#retry(p)
      else if (!signal.aborted || this.reviewer?.state === 'waiting') this.schedule()
    }
  }
  kill(name) {
    const p = this.people.find(o => o.name === name)
    if (!p) throw Error('Неизвестный исполнитель.')
    if (failed(p)) return
    clearRetry(p)
    p.state = 'stopped'
    p.endedAt ??= Date.now()
    this.#handoff(p)
    this.posts.push({ from: 'core', to: [p.name], kind: 'message', text: 'Задание остановлено.' })
    this.#interrupt(p)
  }
  stop(reason = 'stopped') {
    this.phase = reason
    this.host.pool?.forget(this)
    if (this.#reviewTimer !== undefined) clearTimeout(this.#reviewTimer)
    this.#reviewTimer = undefined
    for (const p of this.people) {
      clearRetry(p)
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
        if (!signal.aborted && active(this) && this.busy && !request && (all || this.posts.length <= cursor)) return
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
      reviewPending: this.reviewPending, slots: this.slots, peak: this.peak, ...this.summary, facts: this.facts,
      more: start + posts.length < this.posts.length, followUpsLeft: this.followUpsLeft, messagesLeft: limit.messages - this.messages,
      members: this.people.map(p => {
        const { name, role, focus, state, turns, after, assignmentTurn, canWrite } = p
        return { name, role, focus, state, turns, after, assignmentTurn, canWrite, ...this.detail(p), ...recovery(p) }
      }), posts }
  }
}
