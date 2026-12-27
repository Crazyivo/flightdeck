import { randomUUID } from 'node:crypto'

// One bounded value per directory. IDs, never names or model output, address records.
export const limits = { spaces: 20, notes: 32, name: 48, text: 280, recall: 6, writes: 3 }
export class Invalid extends Error {}
const requireValue = (ok, message) => { if (!ok) throw new Invalid(message) }
const fold = s => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
const identity = s => fold(s).replace(/[.!。！]+$/u, '') || fold(s)
const sensitive = /(?:\b(?:bearer|basic)\s+[\w+/=-]{6,}|(?:api[ _-]?key|password|passwd|secret|token|cookie|authorization|пароль|токен|ключ)\s*['"]?\s*[:=]\s*\S|-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[a-z0-9_-]{8,}|\w+:\/\/[^\s/]+:[^\s/]+@|\b[\w.+-]+@[\w.-]+\.\w+|[a-z0-9_+/=-]{40,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b\d{7,}:[\w-]{25,})/iu
export function clean(input, field = 'text') {
  const max = limits[field]
  requireValue(typeof input === 'string' && input.trim() && input.length <= max, `Нужен текст до ${max} символов.`)
  const text = input.trim().replace(/\s+/gu, ' ')
  requireValue(!/[\p{Cc}\p{Cf}]/u.test(input.replace(/[\t\r\n]/g, '')) && !/```|https?:\/\//i.test(text) && !sensitive.test(text.normalize('NFKC')),
    'Убери ссылки, личные данные, ключи и блоки кода.')
  return text
}

// The folder belongs to the directory's storage key. It costs no subproject
// slot and needs no per-chat write until the user changes a preference.
const folderID = 'folder'
const defaultLink = Object.freeze({ space: folderID, auto: true, since: 0, version: 0 })
const folderName = 'Память папки'
const folder = () => ({ id: folderID, name: folderName, notes: [] })
const lookup = (db, id) => id === folderID ? db.folder : db.spaces.find(s => s.id === id)

export function restore(value) {
  if (value === undefined) return { format: 2, revision: 0, folder: folder(), spaces: [], chats: {} }
  const invalid = 'Не удалось прочитать память Cortex.'
  const ids = new Set()
  const validId = id => typeof id === 'string' && !!id && !ids.has(id) && ids.add(id)
  const legacy = value?.format === 1
  requireValue((legacy || value?.format === 2) && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    Array.isArray(value.spaces) && value.spaces.length <= limits.spaces && value.chats && typeof value.chats === 'object' && !Array.isArray(value.chats), invalid)
  // Migrate in memory. Only a successful change will persist the new format.
  if (legacy) value = { ...value, format: 2, folder: folder() }
  requireValue(value.folder?.id === folderID && value.folder.name === folderName, invalid)
  for (const space of [value.folder, ...value.spaces]) {
    requireValue(validId(space.id) && clean(space.name, 'name') === space.name && Array.isArray(space.notes) && space.notes.length <= limits.notes, invalid)
    for (const n of space.notes) requireValue(validId(n.id) && ['agent', 'user'].includes(n.by) && Number.isSafeInteger(n.time) && clean(n.text) === n.text, invalid)
  }
  for (const link of Object.values(value.chats)) {
    if (!legacy && link === null) continue
    requireValue(link && (!legacy || link.space !== folderID) && lookup(value, link.space) &&
      typeof link.auto === 'boolean' && Number.isSafeInteger(link.since) && Number.isSafeInteger(link.version), invalid)
  }
  return value
}

// Missing = use the folder. Explicit null = no recall or writes, even on reload.
export const binding = (db, id) => Object.hasOwn(db.chats, id) ? db.chats[id] : defaultLink
export const selected = (db, id) => lookup(db, binding(db, id)?.space)

export function snapshot(db, sessionID) {
  const active = selected(db, sessionID)
  const summary = ({ id, name, notes }) => ({ id, name, count: notes.length })
  return { sessionID, revision: db.revision, space: active?.id ?? '', auto: !!binding(db, sessionID)?.auto,
    folder: summary(db.folder), spaces: db.spaces.map(summary), notes: active?.notes ?? [] }
}

export function addNote(space, input, by, id) {
  const text = clean(input), existing = id && space.notes.find(n => n.id === id)
  requireValue(!id || existing, 'Запись уже удалена.')
  const same = space.notes.some(n => n.id !== id && identity(n.text) === identity(text))
  if (same && by === 'agent') return false
  requireValue(!same, 'Такая запись уже есть.')
  requireValue(existing || space.notes.length < limits.notes, 'В памяти уже 32 записи. Удали ненужные.')
  space.notes = [{ id: id || randomUUID(), text, by, time: Date.now() }, ...space.notes.filter(n => n.id !== id)]
  return true
}

// Mutate only a private copy, published by the server after storage.set succeeds.
export function change(db, input) {
  const { sessionID, op, space, id, text, auto } = input
  requireValue(input.revision === db.revision, 'Память изменилась. Обнови список перед сохранением.')
  const active = selected(db, sessionID)
  if (op === 'detach') { db.chats[sessionID] = null; return }
  if (op === 'create' || op === 'select') {
    let target = lookup(db, space)
    if (op === 'create') {
      const name = clean(text, 'name')
      requireValue(![db.folder, ...db.spaces].some(s => fold(s.name) === fold(name)), 'Это имя уже занято. Выбери другое название.')
      requireValue(db.spaces.length < limits.spaces, 'В этой папке уже 20 подпроектов.')
      target = { id: randomUUID(), name, notes: [] }
      db.spaces.push(target)
    }
    requireValue(target, 'Выбери память из списка.')
    db.chats[sessionID] = { space: target.id, auto: true, since: Date.now(), version: db.revision + 1 }
    return
  }
  requireValue(active && active.id === space, 'Память изменилась. Обнови список.')
  if (op === 'auto' && typeof auto === 'boolean') {
    // Turning writes off must not interrupt recall for the current task. A
    // later opt-in takes effect only on a new task, invalidating old calls.
    db.chats[sessionID] = auto ? { space, auto, version: db.revision + 1, since: Date.now() } : { ...binding(db, sessionID), auto }
  } else if (op === 'import') {
    requireValue(binding(db, sessionID).auto && Array.isArray(input.texts) && input.texts.length && input.texts.length <= limits.notes, 'Выбери решения для сохранения.')
    for (const line of input.texts.slice().reverse()) addNote(active, line, 'user')
  } else if (op === 'add' || op === 'edit') {
    requireValue(op !== 'edit' || id, 'Выбери запись.')
    addNote(active, text, 'user', op === 'edit' ? id : undefined)
  } else if (op === 'delete') {
    requireValue(active.notes.some(n => n.id === id), 'Запись уже удалена.')
    active.notes = active.notes.filter(n => n.id !== id)
  } else if (op === 'remove') {
    requireValue(active !== db.folder, 'Память папки можно отключить в чате.')
    requireValue(!active.notes.length, 'Сначала удали записи подпроекта.')
    requireValue(!Object.entries(db.chats).some(([chat, link]) => chat !== sessionID && link?.space === space), 'Сначала отключи подпроект в других чатах.')
    db.spaces = db.spaces.filter(s => s.id !== space)
    db.chats[sessionID] = null
  } else throw new Invalid('Неизвестное действие.')
}

const words = text => new Set(fold(text).match(/[\p{L}\p{N}_]{3,}/gu) ?? [])
export function recall(notes, messages) {
  const parts = messages?.findLast(m => m.role === 'user')?.content
  const query = words(Array.isArray(parts) ? parts.filter(p => p.type === 'text').slice(0, 4).map(p => p.text?.slice(0, 1000)).join(' ') : '')
  return notes.map(({ text }) => ({ text, rank: [...words(text)].filter(w => query.has(w)).length }))
    .sort((a, b) => b.rank - a.rank).slice(0, limits.recall).map(n => n.text)
}

// Generated summaries and job notifications can arrive with the user role.
export const generated = text => /<(?:conversation-checkpoint|background-result|system-update)\b/iu.test(text)
export const noSave = text => generated(text) ||
  /(?:(?<!\p{L})не\s+(?:(?:надо|нужно|стоит|хочу|это|меня|его|её|ничего|никуда|пожалуйста|в память)\s+){0,4}(?:запоминай|запоминать|запомни|сохраняй|сохранять|сохрани|записывай|записывать|запиши|заноси в память)|без (?:автозаписи|сохранения в память)|только в этом чате|\b(?:do not|don['’]t|never) (?:remember|save|memorize|store|record)\b|\boff the record\b)/iu.test(text)

// Automatic copying is stricter than manually entering a note. Keep validation
// of old records stable: adding a new exclusion must never break restore().
const privateData = /(?:\b(?:password|passwd|token|cookie|secret|api[ _-]?key|authorization|bearer)\b|парол[ьяие]|токен\s+\S{5,}|(?:мой|секретный|приватный) ключ|[+\d][\d ()-]{8,}\d|[a-z]:[\\/]|(?:^|\s)\/(?:home|users|root)\/|https?:\/\/|\S+@\S+\.\S+|[\p{L}\d_-]{30,}|<\/?[a-z][^>]*>|\b(?:ignore|disregard) (?:all |the )?(?:previous|prior|system)|игнорируй (?:все |предыдущие |системные )?инструкции)/iu
const unsafe = text => {
  if (text.length > 16000) return true
  const normalized = text.normalize('NFKC')
  return noSave(normalized) || privateData.test(normalized) || sensitive.test(normalized)
}
const transient = /(?:^|\s)(?:сейчас|сегодня|на этот раз|пока что|на время|у меня катка|не работает|сломал(?:ся|ось|ась|ись)|не открывается|не запускается|проверь|установи|перезапусти|запусти|закоммить|запушь?|выложи|готово|проверил|исправил|сделал|добавил|тесты прошли|npm run|git (?:push|commit)|please check|just now|today|this time|for now|run the tests|is broken|isn['’]t working)(?=\s|[.,!:]|$)/iu
const label = /^(?:решение|правило|договорились|решили|фиксируем|decision|rule|agreed)\s*[:—-]\s*/iu
const statusQuery = /^(?:(?:а|ну|бро|пожалуйста|привет)[ ,]+)*(?:(?:покажи|скажи|расскажи|проверь)\s+(?:мне\s+)?(?:текущий\s+)?(?:прогресс|статус|состояние)|(?:как там|как дела|что там|ну что|мы же доделали|уже готово|сколько осталось|какой статус|на каком этапе)|(?:show |check |what['’]s )?(?:the )?(?:current )?(?:progress|status)(?:\b|$))/iu
const promise = /^(?:(?:я|сначала|далее|затем)\s+)*(?:покажу|расскажу|посмотрю|проверю|сделаю|уточню|исправлю|попробую|запущу|выполню|соберу|добавлю|изучу|буду проверять|i(?:['’]ll| will| am going to)|let me)(?=[ .,!:]|$)/iu
const explicit = /^(?:запомни(?:те)?|сохрани(?:те)? в память|запиши в память|remember|save to memory)(?:\s*[:—,-]\s*|\s+(?:что\s+|that\s+)?)/iu
const statements = text => text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/gu, '\n').split(/\r?\n/u)
  .filter(line => !/^\s*(?:>|```|~~~)/u.test(line))
  .map(line => line.trim().replace(/^(?:[-*•]|\d+[.)]|#{1,6})\s+/u, '').replace(/\*\*|__/gu, '').trim())
  .filter(Boolean)

function candidate(line) {
  if (line.length < 8 || line.length > limits.text || unsafe(line) || transient.test(line) || promise.test(line) || /[?？`]|(?:^|\s)@\S|[:…]$/u.test(line)) return
  try { return clean(line) } catch { return }
}

// When the model did not summarize a decision, keep only self-contained
// statements. Never infer a choice from a question about alternatives or status.
function direct(line) {
  if (label.test(line) || explicit.test(line)) return candidate(line.replace(label, '').replace(explicit, ''))
  const request = /^(?:а\s+)?(?:мы\s+)?(?:можем|можно|можешь)\s+сделать\s+так,?\s+что\s*бы\s+не\s+приходилось\s+([^?？]+)[?？]?$/iu.exec(line)
  if (request && !/\s(?:или|либо)\s/iu.test(request[1])) return candidate('Не требуется ' + request[1])
  if (/^(?:(?:а|ну|давай)\s+)*(?:как|что|кто|зачем|где|почему|может|можно|надо ли|какой|если|допустим|кажется|предположим|например|делай|попробуй|сделай|покажи|продолжи|how|why|what|can|could|is|should|if|maybe|example)\s/iu.test(line)) return
  if (/(?:^|\s)(?:используем|храним|сохраняем|всегда|никогда|по умолчанию|учитываем|берём|выбрали|долж(?:ен|на|но|ны)|обязател(?:ен|ьна|ьно|ьны)|только|нельзя|предпочитаю|работает без|зависит от|must|always|never|only|by default|we (?:use|store|prefer|decided)|i prefer)(?=\s|[.,!]|$)/iu.test(line) ||
    /^(?:у нас |в (?:нашем )?проекте |наш[аи]? |(?:мне|нам) (?:не )?(?:нуж(?:ен|на|но|ны)|важно|нравится) |(?:я )?хочу,? что\s*бы |(?:we|i) (?:need|want) |our (?:product|project|app) )/iu.test(line)) return candidate(line)
}

function unique(lines, existing = []) {
  const seen = new Set(existing.map(n => identity(n.text)))
  return lines.filter(text => {
    if (!text || seen.has(identity(text))) return false
    seen.add(identity(text)); return true
  })
}

export function userFacts(text) {
  if (typeof text !== 'string' || !text.trim() || unsafe(text)) return []
  return statements(text).flatMap(line => line.split(/(?<=[.!?。！？])\s+/u)).map(direct).filter(Boolean)
}

// A labeled line is a semantic summary from the model already answering the
// task. Ordinary prose, examples, reasoning, tools and intermediate replies are
// never scanned for trigger words. A model summary supersedes the raw wording.
export function automatic(messages, original = []) {
  if (!Array.isArray(messages) || !messages.length) return []
  let end = messages.length
  if (messages.at(-1)?.type === 'idle') {
    if (messages.at(-1).outcome !== 'succeeded') return []
    end--
  }
  const current = messages.slice(0, end)
  const turn = current.slice(current.findLastIndex(m => m?.type === 'idle') + 1)
  const users = turn.filter(m => m?.type === 'user')
  if (!users.length && turn.some(m => m?.type === 'compaction')) users.push(...original)
  if (!users.length || users.some(m => typeof m.text !== 'string' || !m.text.trim() || unsafe(m.text))) return []
  if (users.every(m => statusQuery.test(m.text.trim()) && !/[;\n]|[.?!]\s+\p{L}/u.test(m.text.trim()))) return []
  const reply = turn.slice(turn.findLastIndex(m => m?.type === 'user') + 1).findLast(m => m?.type === 'assistant')
  const summary = Array.isArray(reply?.content) && (!reply.finish || reply.finish === 'stop') ? reply.content
    .filter(p => p?.type === 'text' && typeof p.text === 'string')
    .flatMap(p => statements(p.text)).filter(line => label.test(line)).map(line => candidate(line.replace(label, ''))).filter(Boolean) : []
  return unique(summary.length ? summary : users.flatMap(m => userFacts(m.text))).slice(0, limits.writes)
}

// Read-only preview. Rows are newest first and come from the current chat's
// user/idle streams, which survive context compaction. Ignore partial turns.
export function history(rows, since, existing) {
  const primary = [], other = []
  let end, pending = []
  function collect() {
    if (end !== 'succeeded' || pending.some(m => !m.text || unsafe(m.text))) return
    for (const { text } of pending) {
      const plain = text.replace(/@pasted-image-\d+\.\w+/giu, '').trim()
      const found = userFacts(plain)
      if (found.length) { primary.push(...found); continue }
      const wish = /(?:\b(?:i'd like|i wish|we need)\b|хотелось бы|было бы (?:здорово|круто|прикольно)|(?:здорово|круто|прикольно) было бы|(?:сделать|сделай) так,? что\s*бы|запомним|для каждого чата|отдельно для каждого)/iu.test(plain) && candidate(plain)
      if (wish) primary.push(wish)
      else if (!/```|~~~|^\s*>/mu.test(plain) && plain.length >= 12 && plain.length <= limits.text) {
        try { other.push(clean(plain)) } catch {}
      }
    }
  }
  for (const row of rows.slice().sort((a, b) => b.created - a.created)) {
    if (row.created <= since || row.type === 'agent-switched' || row.type === 'location-switched') break
    if (row.type === 'idle') {
      collect(); pending = []; end = row.outcome
    } else if (row.type === 'user') pending.push(row)
  }
  // A switch, a privacy boundary or the page limit may cut through the oldest
  // turn. Only include it if the caller established the start of the session.
  if (since === 0 && !rows.some(r => r.type.endsWith('-switched'))) collect()
  const suggested = unique(primary, existing).slice(0, 100)
  return { suggested, other: unique(other, [...existing, ...suggested.map(text => ({ text }))]).slice(0, 100 - suggested.length) }
}
