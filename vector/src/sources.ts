import type { Hit, Provider } from '../gui/types.ts'
import { clean, extract, link, request, SourceError, type Transport } from './http.ts'
import { page, InputError } from './route.ts'

type Row = Record<string, unknown>
function row(value: unknown): Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : {}
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
function json(text: string) {
  try { return row(JSON.parse(text)) } catch { throw new SourceError('Источник не вернул JSON') }
}
function endpoint(origin: string, params: Record<string, string>) {
  const url = new URL(origin)
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
  return url
}
function text(value: unknown) { return clean(extract(clean(value, 2400)).text, 460) }
function githubReadme(url: URL) { return new URL(`https://api.github.com/repos${url.pathname.replace(/\/$/, '')}/readme`) }
function npmPage(name: string) { return `https://www.npmjs.com/package/${name}` }

// This optional server is configured by the operator, never by a tool call or a search result.
export function webEndpoint(value: string | undefined) {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.username || url.password || url.search || url.hash) return
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return
    url.pathname = url.pathname.replace(/\/(?:search\/?)?$/, '') + '/search'
    return url.href
  } catch { return }
}

export function connectors(send: Transport = request, web = webEndpoint(process.env.VECTOR_SEARXNG_URL)) {
  async function search(source: Provider, phrase: string, signal: AbortSignal): Promise<Hit[]> {
    const results: Hit[] = []
    const add = (url: unknown, title: unknown, snippet: unknown, detail?: unknown) => {
      const href = link(url), label = clean(title, 180)
      if (href && label) results.push({ url: href, title: label, snippet: clean(snippet, 460), source, detail: clean(detail, 130) })
    }
    async function get(base: string, params: Record<string, string>) { return json(await send(endpoint(base, params), signal)) }
    function entries(data: unknown) {
      if (!Array.isArray(data)) throw new SourceError('Источник изменил формат ответа')
      return data.slice(0, 15).map(row)
    }
    const lang = /[а-яё]/i.test(phrase) ? 'ru' : 'en'
    switch (source) {
      case 'github': {
        const data = await get('https://api.github.com/search/repositories', { q: phrase, per_page: '15' })
        for (const x of entries(data.items)) add(x.html_url, x.full_name, x.description,
          [x.language, typeof x.stargazers_count === 'number' ? `${x.stargazers_count} звёзд` : '', row(x.license).spdx_id].filter(Boolean).join(' · '))
        break
      }
      case 'npm': {
        const data = await get('https://registry.npmjs.org/-/v1/search', { text: phrase, size: '15' })
        for (const entry of entries(data.objects)) {
          const x = row(entry.package), name = clean(x.name, 140)
          if (/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)) add(npmPage(name), name, x.description, x.version)
        }
        break
      }
      case 'mdn': {
        const data = await get('https://developer.mozilla.org/api/v1/search', { q: phrase, locale: 'en-US' })
        for (const x of entries(data.documents)) if (typeof x.mdn_url === 'string' && x.mdn_url.startsWith('/')) {
          add('https://developer.mozilla.org' + x.mdn_url, x.title, x.summary, 'MDN Web Docs')
        }
        break
      }
      case 'stack': {
        const data = await get('https://api.stackexchange.com/2.3/search/advanced', { q: phrase, order: 'desc', sort: 'relevance', site: 'stackoverflow', pagesize: '15' })
        for (const x of entries(data.items)) add(x.link, text(x.title), array(x.tags).slice(0, 5).join(' · '), x.is_answered ? 'Есть ответ' : 'Вопрос')
        break
      }
      case 'wiki': case 'commons': {
        const commons = source === 'commons'
        const host = commons ? 'commons.wikimedia.org' : `${lang}.wikipedia.org`
        const endpoint = `https://${host}/w/api.php`
        const data = await get(endpoint, { action: 'query', list: 'search', srsearch: phrase, srnamespace: commons ? '6' : '0', srlimit: '15', format: 'json', utf8: '1' })
        if (data.error) {
          const code = clean(row(data.error).code)
          // Commons also has a file index independent of full-text search. Respect rate limits and maxlag.
          if (commons && code === 'cirrussearch-too-busy-error' && !signal.aborted) {
            const prefix = phrase.replace(/^File:/i, '').trim().replaceAll(' ', '_')
            if (prefix.length >= 2 && prefix.length <= 120) {
              const index = await get(endpoint, { action: 'query', list: 'allimages', aiprefix: prefix[0].toUpperCase() + prefix.slice(1), ailimit: '15', aiprop: 'url', format: 'json', utf8: '1' })
              const files = array(row(index.query).allimages)
              for (const file of files.slice(0, 15).map(row)) {
                if (typeof file.descriptionurl === 'string' && file.descriptionurl.startsWith(`https://${host}/wiki/File:`)) {
                  add(file.descriptionurl, file.title, 'Полнотекстовый поиск занят. Совпадение по началу имени файла.', 'Лицензия на странице файла')
                }
              }
              if (results.length) break
            }
          }
          const busy = ['cirrussearch-too-busy-error', 'maxlag', 'ratelimited'].includes(code)
          throw new SourceError(busy ? 'Поиск Wikimedia перегружен' : 'Wikimedia отклонила запрос')
        }
        for (const x of entries(row(data.query).search)) {
          const title = clean(x.title, 250)
          add(`https://${host}/wiki/${encodeURIComponent(title.replaceAll(' ', '_')).replaceAll('%3A', ':')}`, title, text(x.snippet), commons ? 'Лицензия на странице файла' : host)
        }
        break
      }
      case 'news': {
        const data = await get('https://hn.algolia.com/api/v1/search', { query: phrase, tags: 'story', hitsPerPage: '15' })
        for (const x of entries(data.hits)) add(link(x.url) || `https://news.ycombinator.com/item?id=${encodeURIComponent(clean(x.objectID))}`, x.title, text(x.story_text), clean(x.created_at).slice(0, 10))
        break
      }
      case 'papers': {
        const data = await get('https://api.crossref.org/works', { 'query.bibliographic': phrase, rows: '15', select: 'title,DOI,author,publisher,published,abstract' })
        for (const x of entries(row(data.message).items)) {
          const doi = clean(x.DOI, 256)
          if (!doi.startsWith('10.')) continue
          const authors = array(x.author).slice(0, 3).map(v => clean(row(v).family)).filter(Boolean)
          const year = array(array(row(x.published)['date-parts'])[0])[0]
          add('https://doi.org/' + doi, text(array(x.title)[0]), text(x.abstract) || x.publisher, [...authors, year].filter(Boolean).join(' · '))
        }
        break
      }
      case 'openverse': {
        const data = await get('https://api.openverse.org/v1/images/', { q: phrase, page_size: '15', mature: 'false' })
        for (const x of entries(data.results)) if (!x.mature) add(x.foreign_landing_url, x.title, x.creator, [x.source, x.license, x.license_version].filter(Boolean).join(' · '))
        break
      }
      case 'web': {
        if (!web) throw new InputError('Адрес SearXNG не задан.')
        const data = await get(web, { q: phrase, format: 'json', language: lang, safesearch: '1' })
        for (const x of entries(data.results)) add(x.url, x.title, text(x.content), x.engine)
        break
      }
      default: throw new InputError('Этот источник работает только по ссылке.')
    }
    // Keep the provider's ranking but prefer an exact API or package name to related pages.
    if (source === 'mdn' || source === 'npm') {
      const exact = results.findIndex(item => item.title.toLowerCase() === phrase.toLowerCase())
      if (exact > 0) results.unshift(...results.splice(exact, 1))
    }
    return results
  }

  async function read(input: string, signal: AbortSignal): Promise<Hit[]> {
    const target = page(input)
    if (!target) throw new InputError('Этот адрес недоступен для чтения.')
    const { source, url } = target, address = new URL(url)
    let title: string, excerpt: string, detail = ''
    if (source === 'github') {
      title = address.pathname.slice(1).replace(/\/$/, '')
      excerpt = clean(await send(githubReadme(address), signal, 'application/vnd.github.raw+json'), 12000)
      detail = 'README'
    } else if (source === 'npm') {
      title = address.pathname.slice('/package/'.length).replace(/\/$/, '')
      const meta = json(await send(new URL(`https://registry.npmjs.org/${encodeURIComponent(title)}/latest`), signal))
      detail = [meta.version, meta.license].filter(v => typeof v === 'string').join(' · ')
      excerpt = clean([meta.description, meta.homepage, array(meta.keywords).slice(0, 15).join(', ')].filter(v => typeof v === 'string').join(' '), 12000) || clean(detail, 130)
    } else if (source === 'stack') {
      const id = address.pathname.split('/')[2]
      const api = endpoint(`https://api.stackexchange.com/2.3/questions/${id}`, { site: 'stackoverflow', filter: 'withbody' })
      const data = json(await send(api, signal))
      if (!Array.isArray(data.items)) throw new SourceError('Stack Exchange не вернул данные вопроса')
      const question = row(data.items[0])
      if (String(question.question_id) !== id || typeof question.body !== 'string') return []
      title = text(question.title) || `Stack Overflow #${id}`
      excerpt = extract(question.body).text
      detail = ['Вопрос', text(row(question.owner).display_name), clean(question.content_license)].filter(Boolean).join(' · ')
    } else {
      const raw = await send(address, signal, 'text/html, text/plain;q=0.9')
      const parsed = extract(raw, source === 'wiki')
      if (/^(just a moment|access denied|captcha)/i.test(parsed.title)) throw new SourceError('Требуется подтверждение на сайте')
      title = parsed.title || address.hostname
      excerpt = parsed.text
    }
    return excerpt ? [{ source, url, title: clean(title, 180), snippet: clean(excerpt, 460), excerpt, detail: clean(detail, 130) }] : []
  }
  return { search, read, web: !!web }
}
export type Connectors = ReturnType<typeof connectors>
