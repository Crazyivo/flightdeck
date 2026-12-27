import { Parser } from 'htmlparser2'

export class SourceError extends Error {}

export function clean(value: unknown, length = 640) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\s]+/gu, ' ').trim()
  if (text.length <= length) return text.toWellFormed()
  const cut = length - 1
  // Keep both UTF-16 code units of an emoji together when trimming a long result.
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[cut - 1]) ? cut - 1 : cut).toWellFormed() + '…'
}

export function extract(html: string, wiki = false) {
  const exclude = new Set(['script', 'style', 'noscript', 'template', 'svg', 'nav', 'footer', 'button', 'form', 'iframe', 'aside'])
  let depth = 0, hidden = 0, main = 0, title = '', heading = false, wikiContent = false
  const all: string[] = [], article: string[] = []
  new Parser({
    onopentag(name, attrs) {
      depth++
      if (hidden) return
      if (exclude.has(name) || 'hidden' in attrs || attrs['aria-hidden'] === 'true' ||
          (wiki && /(?:^|\s)(?:infobox|navbox|mw-editsection|hatnote|metadata)(?:\s|$)/.test(attrs.class ?? ''))) { hidden = depth; return }
      if (name === 'title') heading = true
      // MediaWiki places its entire language picker inside <main>, before the actual article.
      if (wiki && attrs.id === 'mw-content-text') {
        article.length = 0; main = depth; wikiContent = true
      } else if (!main && !wikiContent && (name === 'main' || name === 'article' || attrs.role === 'main')) main = depth
      if (/^(p|br|li|pre|div|section|tr|td|th|dt|dd|h[1-6])$/.test(name)) { all.push(' '); if (main) article.push(' ') }
    },
    ontext(text) {
      if (hidden) return
      if (heading) { title += text; return }
      all.push(text)
      if (main) article.push(text)
    },
    onclosetag(name) {
      if (name === 'title') heading = false
      if (depth === hidden) hidden = 0
      if (depth === main) main = 0
      depth--
    },
  }).end(html)
  return { title: clean(title, 180), text: clean(article.join('').trim() || (wikiContent ? '' : all.join('')), 12000) }
}

export type Transport = (url: URL, signal: AbortSignal, accept?: string) => Promise<string>

// Only connector-built URLs reach the transport. Never forward cookies or follow redirects.
export const request: Transport = async (url, signal, accept = 'application/json') => {
  const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit', headers: {
    accept, 'user-agent': 'FlightDeck-Vector/0.1 (OpenCode; https://github.com/Crazyivo/flightdeck)',
  } })
  const limit = 3 * 1024 * 1024
  const type = response.headers.get('content-type') ?? ''
  try {
    if (!response.ok) {
      const code = response.status
      const info = code === 429 ? 'Слишком много запросов' : code === 403 || code === 401 ? 'Доступ ограничен' : code < 400 ? 'Перенаправление отклонено' : 'Ошибка источника'
      throw new SourceError(`${info} (HTTP ${code})`)
    }
    if (!response.body || Number(response.headers.get('content-length')) > limit) throw new SourceError('Пустой или слишком большой ответ')
    if (type && !/(json|text\/|xhtml)/i.test(type)) throw new SourceError('Неподдерживаемый тип ответа')
    const stream = response.body.getReader(), decoder = new TextDecoder()
    let bytes = 0, result = ''
    try {
      while (true) {
        const { value, done } = await stream.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > limit) throw new SourceError('Ответ превышает 3 МБ')
        result += decoder.decode(value, { stream: true })
      }
      return result + decoder.decode()
    } finally { stream.releaseLock() }
  } finally { await response.body?.cancel().catch(() => {}) }
}

export function link(input: unknown) {
  if (typeof input !== 'string' || input.length > 2048) return ''
  try {
    const u = new URL(input)
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !u.hostname.includes('.') ||
        /(?:\.(?:local|internal|localhost|test|invalid|\d+)|\.)$/i.test(u.hostname)) return ''
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_.*|fbclid|gclid|ref_src)$/i.test(key)) u.searchParams.delete(key)
      if (/^(?:access_token|api_key|token|secret|key|signature)$/i.test(key)) return ''
    }
    u.hash = ''
    return u.href
  } catch { return '' }
}
