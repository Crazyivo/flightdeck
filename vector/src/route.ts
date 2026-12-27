import { providers, topics } from '../gui/types.ts'
import type { Plan, Provider, Topic } from '../gui/types.ts'

export class InputError extends Error {}
export const catalog: Record<Provider, [string, string]> = {
  github: ['GitHub', 'Репозитории и README'],
  npm: ['npm', 'Пакеты JavaScript и TypeScript'],
  mdn: ['MDN', 'Справочник по веб-технологиям'],
  stack: ['Stack Overflow', 'Вопросы и решения разработчиков'],
  wiki: ['Wikipedia', 'Энциклопедия на русском и английском'],
  news: ['Hacker News', 'Публикации и обсуждения технологий'],
  papers: ['Crossref', 'Публикации, авторы и DOI'],
  commons: ['Wikimedia Commons', 'Изображения и описания файлов'],
  openverse: ['Openverse', 'Иллюстрации, авторы и лицензии'],
  web: ['SearXNG', 'Веб-поиск через свой сервер'],
  docs: ['Документация', 'Чтение разрешённых страниц по ссылке'],
}
export type Query = { query: string; topic?: Topic; sources?: Provider[]; limit?: number; refresh?: boolean }
export function parseQuery(input: unknown): Query {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Нужны параметры поиска.')
  const q = input as Query
  if (Object.keys(q).some(k => !['query', 'topic', 'sources', 'limit', 'refresh'].includes(k))) throw new InputError('Неизвестный параметр поиска.')
  if (typeof q.query !== 'string' || !q.query.trim() || q.query.length > 500 || !q.query.isWellFormed() || /[\x00-\x1f\x7f]/.test(q.query)) throw new InputError('Введи одну строку до 500 символов.')
  if (q.topic !== undefined && !topics.includes(q.topic)) throw new InputError('Неизвестная тема.')
  if (q.sources !== undefined && (!Array.isArray(q.sources) || !q.sources.length || q.sources.length > 5 || new Set(q.sources).size !== q.sources.length || q.sources.some(s => !providers.includes(s)))) throw new InputError('Выбери от одного до пяти разных источников.')
  if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 15)) throw new InputError('Число результатов: от 1 до 15.')
  if (q.refresh !== undefined && typeof q.refresh !== 'boolean') throw new InputError('Некорректное обновление.')
  const query = q.query.trim().replace(/\s+/g, ' ')
  if (/\b(?:authorization|cookie|password|passwd|api[-_ ]?key|private[-_ ]?key|secret|(?:access[-_ ]?)?token)\s*[:=]|\bbearer\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|npm_|xox[baprs]-|AKIA)[\w-]{10,}|-----BEGIN |[\w.+-]+@[\w.-]+\.\w+|[a-z]:[\\/]|(?:^|\s)(?:~\/|\/(?:home|Users|etc|var|tmp)\/|\\\\)/i.test(query.replace(/https:\/\//ig, ''))) {
    throw new InputError('Запрос похож на секрет, адрес почты или локальный путь. Убери личные данные.')
  }
  return { ...q, query }
}

// Fixed public documentation hosts only. The search APIs never determine where we can read a page.
const pages: Record<string, [Provider, RegExp]> = {
  'github.com': ['github', /^\/[\w.-]+\/[\w.-]+\/?$/],
  'www.npmjs.com': ['npm', /^\/package\/(?:@[\w.-]+\/)?[\w.-]+\/?$/],
  'developer.mozilla.org': ['mdn', /^\/[a-z-]+\/docs\//i],
  'en.wikipedia.org': ['wiki', /^\/wiki\//], 'ru.wikipedia.org': ['wiki', /^\/wiki\//],
  'stackoverflow.com': ['stack', /^\/questions\/[1-9]\d{0,14}(?:\/|$)/],
  'opencode.ai': ['docs', /^\/docs(?:\/|$)/], 'nodejs.org': ['docs', /^\/(?:docs|api|en\/learn)\//],
  'react.dev': ['docs', /^\/(?:reference|learn|blog)\//], 'nextjs.org': ['docs', /^\/docs(?:\/|$)/],
  'www.typescriptlang.org': ['docs', /^\/docs\//], 'docs.github.com': ['docs', /^\/(?:en|ru)\//],
  'tailwindcss.com': ['docs', /^\/docs\//], 'vite.dev': ['docs', /^\/(guide|config)\//],
  'docs.python.org': ['docs', /^\/3(?:\.\d+)?\//], 'modelcontextprotocol.io': ['docs', /^\/(?:docs|specification)\//],
}
export const readingHosts = Object.keys(pages)
export function page(input: string): { source: Provider; url: string } | undefined {
  try {
    const u = new URL(input)
    const rule = Object.hasOwn(pages, u.hostname) ? pages[u.hostname] : undefined
    if (!rule || u.protocol !== 'https:' || u.username || u.password || u.port || u.search || !rule[1].test(u.pathname) || /%2f|%5c|%00|\\|\s/i.test(input)) return
    const path = rule[0] === 'github' ? u.pathname.replace(/\.git\/?$/i, '') : u.pathname
    if (!rule[1].test(path)) return
    return { source: rule[0], url: u.origin + path }
  } catch { return }
}

const routes: Record<Exclude<Topic, 'auto'>, Provider[]> = {
  code: ['github', 'npm', 'stack', 'web', 'news'], docs: ['mdn', 'stack', 'github', 'web', 'npm'],
  design: ['openverse', 'commons', 'web', 'github'], science: ['papers', 'wiki', 'web', 'news'],
  news: ['news', 'web', 'github', 'wiki'], general: ['web', 'wiki', 'news', 'github'],
}
const reasons = {
  code: 'Код и библиотеки', docs: 'Документация и примеры', design: 'Визуальные материалы',
  science: 'Научные публикации', news: 'Новости технологий', general: 'Общий поиск',
}
function classify(text: string): Exclude<Topic, 'auto'> {
  if (/^(?:@?[\w.-]+\/[\w.-]+$|c(?:\+\+|#)(?:\s|$)|git\s)/i.test(text)) return 'code'
  if (/^(?:(?:npm|github)\b|(?:репозитори[йи]|библиотек[аиу]|пакеты?|packages?|repositor(?:y|ies)|librar(?:y|ies))\s)/i.test(text)) return 'code'
  if (/^(?:mdn|docs?|stack ?overflow)\b/i.test(text)) return 'docs'
  if (/^(?:wikipedia|википедия)(?:\s|:)/i.test(text)) return 'general'
  if (/исследован|научн|публикац|\b(study|research|paper[s]?|doi|journal)\b/i.test(text)) return 'science'
  if (/изображен|фото|референс|дизайн|иллюстрац|\b(design|photo[s]?|images?|illustrations?|wallpaper)\b/i.test(text)) return 'design'
  if (/новост|анонс|\b(news|hacker news|launch)\b/i.test(text)) return 'news'
  if (/документ|справк|как (?:работает|использовать)|ошибк|\b(mdn|css|html|docs?|documentation|how to|stack ?overflow|error|web api)\b|^(?:(?:javascript|js) )?fetch(?: api)?$/i.test(text)) return 'docs'
  if (/репозит|библиотек|плагин|пакет|исходник|фреймворк|\b(github|npm|node\.?js|react|javascript|typescript|python|rust|sdk|plugins?|packages?|library|open source|mcp|opencode|flightdeck)\b/i.test(text)) return 'code'
  if (/^@[\w.-]+\//.test(text)) return 'code'
  if (/\b(?:[a-z]+[A-Z][A-Za-z]+|[A-Za-z]+(?:Controller|Observer|Element|Event|Stream|Signal)|WebAssembly|WebSocket|WebGL|WebGPU|URLSearchParams|FormData)\b|\b(?:window|document|Array|String|Object|Promise)\.|\w+\(\)/.test(text)) return 'docs'
  return 'general'
}

const platforms: Record<string, [Provider, Exclude<Topic, 'auto'>]> = {
  npm: ['npm','code'], github: ['github','code'], mdn: ['mdn','docs'],
  stackoverflow: ['stack','docs'], wikipedia: ['wiki','general'], википедия: ['wiki','general'], википедии: ['wiki','general'],
}

function keywords(query: string) {
  const words = query.replace(/^(?:найди(?:те)?|поищи|покажи|(?:search(?: for)?|find)(?: the)?)\s+/i, '')
  // An explicit platform can precede or follow the subject. Preserve product and command names.
  const suffix = words.match(/\s+(?:на|в|on|in|from)\s+(github|npm|mdn|stack ?overflow|wikipedia|википедии)$/i)
  const subject = suffix ? words.slice(0, suffix.index) : words
  const prefix = subject.match(/^(?:(?:на|в|on|in)\s+)?(github|npm|mdn|stack ?overflow|wikipedia|википедия|википедии)(?:\s*:\s*|\s+)(.+)$/i)
  const platform = (suffix?.[1] ?? prefix?.[1])?.toLowerCase().replace(' ', '')
  const [source, category] = platforms[platform ?? ''] ?? []
  const preserve = /^(?:github (?:actions|copilot|pages|desktop|cli|api)|npm (?:install|i|ci|run|test|init|publish|audit|update|link|start|uninstall))\b/i.test(subject)
  const text = prefix && !preserve ? prefix[2] : subject
  const phrase = text.replace(/^(?:пакет(?:ы)?(?: npm)?|репозитори[йи](?: github)?|документаци[юя]|референсы|фото|новости|библиотек[аиу]|docs?|documentation|packages?|repositor(?:y|ies)|librar(?:y|ies))(?:\s*:\s*|\s+)(?:(?:для|по|о|на|из|for|on|about|of)\s+)?/i, '').trim() || text
  const preferred = source ?? (/^(?:пакеты?\s|packages?\s|@)/i.test(words) ? 'npm' : /stack ?overflow|\berror\b|ошибк/i.test(words) ? 'stack' : undefined)
  return { phrase, preferred, category: category ?? classify(words) }
}

export function route(input: Query, enabled: ReadonlySet<Provider>, deep = false): Plan {
  const { query, sources } = input
  if (/^[a-z][a-z\d+.\-]*:\/\//i.test(query)) {
    const selected = page(query)
    if (!selected) throw new InputError('Поддерживаются только HTTPS-ссылки из списка для чтения, без параметров и авторизации.')
    if (!enabled.has(selected.source) || (sources && !sources.includes(selected.source))) throw new InputError('Источник этой ссылки отключён или не выбран.')
    return { topic: 'page', primary: [selected.source], fallback: [], phrase: selected.url, reason: 'Чтение по ссылке' }
  }
  if (/\w+:\/\/|\b(?:localhost|127\.0\.0\.1)\b|^(?:file:|https?:|data:|javascript:|\/\/)|\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d+){2,3}\b/i.test(query)) throw new InputError('Отправь публичную ссылку отдельно, без дополнительного текста.')
  const { phrase, preferred, category } = keywords(query)
  const topic = input.topic && input.topic !== 'auto' ? input.topic : category
  if (sources?.some(s => !enabled.has(s) || s === 'docs')) throw new InputError('Выбранный источник отключён или доступен только по ссылке.')
  const candidates = sources ?? routes[topic].filter(id => enabled.has(id))
  if (!sources && preferred && candidates.includes(preferred)) candidates.unshift(...candidates.splice(candidates.indexOf(preferred), 1))
  if (!candidates.length) throw new InputError('Нет доступных источников для этой темы. Проверь вкладку «Источники».')
  const n = sources ? sources.length : deep ? 4 : 2
  return { topic, phrase, reason: sources ? 'Ручной выбор источников' : reasons[topic], primary: candidates.slice(0, n), fallback: candidates.slice(n, n + 1) }
}
