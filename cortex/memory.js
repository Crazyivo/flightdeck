import { randomUUID } from 'node:crypto'

// One bounded value per directory. IDs, never names or model output, address records.
export const limits = { spaces: 20, notes: 32, name: 48, text: 280, recall: 6, writes: 3 }
export class Invalid extends Error {}
const requireValue = (ok, message) => { if (!ok) throw new Invalid(message) }
const fold = s => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
const sensitive = /(?:\b(?:bearer|basic)\s+[\w+/=-]{6,}|(?:api[ _-]?key|password|passwd|secret|token|cookie|authorization|пароль|токен|ключ)\s*['"]?\s*[:=]\s*\S|-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[a-z0-9_-]{8,}|\w+:\/\/[^\s/]+:[^\s/]+@|\b[\w.+-]+@[\w.-]+\.\w+|[a-z0-9_+/=-]{40,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b\d{7,}:[\w-]{25,})/iu
export function clean(input, field = 'text') {
  const max = limits[field]
  requireValue(typeof input === 'string' && input.trim() && input.length <= max, `Нужен текст до ${max} символов.`)
  const text = input.trim().replace(/\s+/gu, ' ')
  requireValue(!/[\p{Cc}\p{Cf}]/u.test(input.replace(/[\t\r\n]/g, '')) && !/```|https?:\/\//i.test(text) && !sensitive.test(text.normalize('NFKC')),
    'Убери ссылки, личные данные, ключи и блоки кода.')
  return text
}

export function restore(value) {
  if (value === undefined) return { format: 1, revision: 0, spaces: [], chats: {} }
  const invalid = 'Не удалось прочитать память Cortex.'
  const ids = new Set()
  const validId = id => typeof id === 'string' && !!id && !ids.has(id) && ids.add(id)
  requireValue(value?.format === 1 && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    Array.isArray(value.spaces) && value.spaces.length <= limits.spaces && value.chats && typeof value.chats === 'object' && !Array.isArray(value.chats), invalid)
  for (const space of value.spaces) {
    requireValue(validId(space.id) && clean(space.name, 'name') === space.name && Array.isArray(space.notes) && space.notes.length <= limits.notes, invalid)
    for (const n of space.notes) requireValue(validId(n.id) && ['agent', 'user'].includes(n.by) && Number.isSafeInteger(n.time) && clean(n.text) === n.text, invalid)
  }
  for (const link of Object.values(value.chats)) requireValue(value.spaces.some(s => s.id === link.space) &&
    typeof link.auto === 'boolean' && Number.isSafeInteger(link.since) && Number.isSafeInteger(link.version), invalid)
  return value
}

export const binding = (db, id) => Object.hasOwn(db.chats, id) ? db.chats[id] : undefined
export const selected = (db, id) => db.spaces.find(s => s.id === binding(db, id)?.space)

export function snapshot(db, sessionID) {
  const active = selected(db, sessionID)
  return { sessionID, revision: db.revision, space: active?.id ?? '', auto: !!binding(db, sessionID)?.auto,
    spaces: db.spaces.map(({ id, name, notes }) => ({ id, name, count: notes.length })), notes: active?.notes ?? [] }
}

export function addNote(space, input, by, id) {
  const text = clean(input), existing = id && space.notes.find(n => n.id === id)
  requireValue(!id || existing, 'Запись уже удалена.')
  const same = space.notes.some(n => n.id !== id && fold(n.text) === fold(text))
  if (same && by === 'agent') return false
  requireValue(!same, 'Такая запись уже есть.')
  requireValue(existing || space.notes.length < limits.notes, 'В подпроекте уже 32 записи. Удали ненужные.')
  space.notes = [{ id: id || randomUUID(), text, by, time: Date.now() }, ...space.notes.filter(n => n.id !== id)]
  return true
}

// Mutate only a private copy, published by the server after storage.set succeeds.
export function change(db, input) {
  const { sessionID, op, space, id, text, auto } = input
  requireValue(input.revision === db.revision, 'Память изменилась. Обнови список перед сохранением.')
  const active = selected(db, sessionID)
  if (op === 'detach') { delete db.chats[sessionID]; return }
  if (op === 'create' || op === 'select') {
    let target = db.spaces.find(s => s.id === space)
    if (op === 'create') {
      const name = clean(text, 'name')
      requireValue(!db.spaces.some(s => fold(s.name) === fold(name)), 'Это имя уже занято. Выбери подпроект из списка.')
      requireValue(db.spaces.length < limits.spaces, 'В этой папке уже 20 подпроектов.')
      target = { id: randomUUID(), name, notes: [] }
      db.spaces.push(target)
    }
    requireValue(target, 'Выбери существующий подпроект.')
    db.chats[sessionID] = { space: target.id, auto: true, since: Date.now(), version: db.revision + 1 }
    return
  }
  requireValue(active && active.id === space, 'Подпроект изменился. Обнови список.')
  if (op === 'auto' && typeof auto === 'boolean') {
    // Turning writes off must not interrupt recall for the current task. A
    // later opt-in takes effect only on a new task, invalidating old calls.
    if (auto) Object.assign(db.chats[sessionID], { version: db.revision + 1, since: Date.now() })
    db.chats[sessionID].auto = auto
  } else if (op === 'add' || op === 'edit') {
    requireValue(op !== 'edit' || id, 'Выбери запись.')
    addNote(active, text, 'user', op === 'edit' ? id : undefined)
  } else if (op === 'delete') {
    requireValue(active.notes.some(n => n.id === id), 'Запись уже удалена.')
    active.notes = active.notes.filter(n => n.id !== id)
  } else if (op === 'remove') {
    requireValue(!active.notes.length, 'Сначала удали записи подпроекта.')
    requireValue(!Object.entries(db.chats).some(([chat, link]) => chat !== sessionID && link.space === space), 'Сначала отключи подпроект в других чатах.')
    db.spaces = db.spaces.filter(s => s.id !== space)
    delete db.chats[sessionID]
  } else throw new Invalid('Неизвестное действие.')
}

const words = text => new Set(fold(text).match(/[\p{L}\p{N}_]{3,}/gu) ?? [])
export function recall(notes, messages) {
  const parts = messages?.findLast(m => m.role === 'user')?.content
  const query = words(Array.isArray(parts) ? parts.filter(p => p.type === 'text').slice(0, 4).map(p => p.text?.slice(0, 1000)).join(' ') : '')
  return notes.map(({ text }) => ({ text, rank: [...words(text)].filter(w => query.has(w)).length }))
    .sort((a, b) => b.rank - a.rank).slice(0, limits.recall).map(n => n.text)
}
