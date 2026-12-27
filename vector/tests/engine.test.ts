import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { Provider, Hit } from '../gui/types.ts'
import { Vector, merge } from '../src/engine.ts'
import { InputError } from '../src/route.ts'
import { SourceError } from '../src/http.ts'
import type { Connectors } from '../src/sources.ts'
import { invoke } from '../src/tools.ts'

const hit = (source: Provider, url = `https://example.org/${source}`): Hit => ({ title: source, url, source, snippet: 'public' })
function fixture(search: Connectors['search'] = async source => [hit(source)], read: Connectors['read'] = async () => []): Connectors {
  return { web: false, search, read }
}
const v = new Vector({ api: fixture() })
for (const [query, topic, source] of [
  ['Найди репозиторий TypeScript', 'code', 'github'], ['npm zod', 'code', 'npm'], ['MDN AbortController', 'docs', 'mdn'],
  ['ошибка CSS', 'docs', 'stack'], ['Фото архитектуры', 'design', 'openverse'], ['Научные публикации об оптике', 'science', 'papers'],
  ['Новости технологий', 'news', 'news'], ['Венеция', 'general', 'wiki'],
  ['AbortController', 'docs', 'mdn'], ['@opencode/plugin', 'code', 'npm'], ['Найди GitHub CSS', 'code', 'github'],
  ['найди пакет React', 'code', 'npm'],
  ['FlightDeck Vector', 'code', 'github'], ['ChatGPT', 'general', 'wiki'], ['MutationObserver', 'docs', 'mdn'],
  ['@types/css', 'code', 'npm'], ['fetch', 'docs', 'mdn'], ['C++ std::map', 'code', 'github'], ['C#', 'code', 'github'],
]) test(`automatic route: ${query}`, () => {
  const plan = v.plan({ query })
  assert.equal(plan.topic, topic); assert.equal(plan.primary[0], source)
  assert.ok(!plan.primary.includes('web')); assert.ok(plan.primary.length <= 2)
})
test('explicit prefixes handle colons and take precedence over secondary keywords', () => {
  const plan = v.plan({query:'github:error reporting'})
  assert.equal(plan.primary[0], 'github'); assert.equal(plan.phrase,'error reporting')
  assert.equal(v.plan({query:'mdn: Error'}).primary[0], 'mdn')
})
test('natural source requests route to the named provider and keep only the subject', () => {
  for (const [query,first,phrase] of [
    ['Найди репозиторий CSS','github','CSS'], ['найди пакет для CSS','npm','CSS'],
    ['найди на npm lodash','npm','lodash'], ['найди пакет npm zod','npm','zod'],
    ['Найди репозиторий FlightDeck на GitHub','github','FlightDeck'],
    ['поищи на Википедии Ньютон','wiki','Ньютон'], ['Найди на Stack Overflow ошибку npm','stack','ошибку npm'],
    ['Find documentation for AbortController','mdn','AbortController'], ['Find the GitHub repository for TypeScript','github','TypeScript'],
    ['Search for css on GitHub','github','css'], ['find React on npm','npm','React'],
    ['GitHub Actions','github','GitHub Actions'], ['npm install','npm','npm install'],
  ]) {
    const result = v.plan({query})
    assert.deepEqual([result.primary[0],result.phrase],[first,phrase],query)
  }
  assert.equal(v.plan({query:'найди пакет для CSS'}).topic,'code')
  assert.equal(v.plan({query:'React на npm',topic:'science'}).topic,'science')
  assert.deepEqual(v.plan({query:'React на npm',sources:['stack']}).primary,['stack'])
  assert(!new Vector({api:fixture(),disabled:['npm']}).plan({query:'React на npm'}).primary.includes('npm'))
})
test('local route and status generate no traffic and no history', async () => {
  let calls = 0
  const engine = new Vector({ api: fixture(async () => { calls++; return [] }) })
  const route = await invoke(engine, 'vector_route', { query: 'Найди документацию по AbortController', deep: true }, 'chat')
  assert('phrase' in route && route.phrase === 'AbortController' && route.primary.length === 4)
  const sources = await invoke(engine, 'vector_sources', {}, 'mcp')
  assert(!('history' in sources)); assert.equal(calls, 0); assert.deepEqual(engine.snapshot().history, [])
  assert.deepEqual(JSON.parse(JSON.stringify(engine.snapshot())), engine.snapshot())
})
test('invalid inputs fail before outbound requests or storing query text', async () => {
  let calls = 0
  const engine = new Vector({ api: fixture(async () => { calls++; return [] }) })
  for (const input of [{}, {query:'ok', topic:'random'}, {query:'ok', limit:0}, {query:'ok', extra:1}, {query:'ok', sources:['npm','npm']},
    ...['', 'x'.repeat(501), 'line\nbreak', 'bad\uD83D', 'api_key=REDACTED', 'foo@sample.net', 'Bearer example', 'C:\\folder\\doc', '/home/user/doc',
      'file:///home/user/secret', 'http://localhost', 'https://github.com/x/y?q=private', 'https://a:b@react.dev/learn/x', 'https://github.com:8443/a/b',
      'https://example.org/docs/doc', 'https://developer.mozilla.org/en-US/docs/a other words', 'find https://example.org', 'https://github.com.mydomain.com/a/b', 'https://react.dev/learn/%2Ffoo'].map(query => ({query}))]) {
    await assert.rejects(engine.run(input, 'search', 'chat'), InputError)
  }
  assert.equal(engine.snapshot().history.length, 0); assert.equal(calls, 0)
})
test('restriction applies to routes, research and direct page reads', async () => {
  const engine = new Vector({ api: fixture(), disabled: ['github'] })
  assert(!engine.plan({ query: 'typescript' }, true).primary.includes('github'))
  assert.throws(() => engine.plan({ query: 'foo', sources: ['github'] }), InputError)
  assert.throws(() => engine.plan({ query: 'https://github.com/x/y' }), InputError)
  assert.throws(() => engine.setEnabled('web', true), InputError)
  await assert.rejects(invoke(engine, 'vector_read', { url: 'plain words' }, 'mcp'), InputError)
  await assert.rejects(invoke(engine, 'vector_search', { query: 'test', sources: ['docs'] }, 'chat'), InputError)
})
test('mixed response uses one fallback and preserves useful evidence', async () => {
  const engine = new Vector({ api: fixture(async id => {
    if (id === 'github') throw new SourceError('HTTP 429')
    return [hit(id)]
  }) })
  const r = await engine.run({ query: 'typescript' }, 'search', 'panel')
  assert.equal(r.phase, 'ok'); assert.equal(r.steps[0].error, 'HTTP 429'); assert.equal(r.steps[2].kind, 'fallback')
  assert.deepEqual(r.hits.map(h => h.source), ['npm', 'stack'])
})
test('a partial answer reaches the panel while a slower primary is pending; final ordering is stable', async () => {
  const slow = Promise.withResolvers<Hit[]>(), visible = Promise.withResolvers<void>()
  const engine = new Vector({
    api: fixture(async id => id === 'github' ? slow.promise : id === 'npm' ? [] : [hit(id)]),
    onChange() { if (engine.snapshot().report?.hits.length) visible.resolve() },
  })
  const work = engine.run({query:'typescript'},'search','panel')
  await visible.promise
  const partial = engine.snapshot().report!
  assert.equal(partial.phase, 'running'); assert.equal(partial.hits[0].source, 'stack')
  slow.resolve([hit('github')])
  const done = await work
  assert.deepEqual(done.hits.map(h => h.source), ['github','stack'])
  assert.equal(done.steps.filter(s => s.kind === 'fallback').length, 1)
})
test('explicit sources never expand even on a complete outage', async () => {
  const engine = new Vector({ api: fixture(async () => { throw Error('private diagnostic') }) })
  const r = await engine.run({ query: 'typescript', sources: ['npm'] }, 'research', 'mcp')
  assert.equal(r.phase, 'error'); assert.equal(r.steps.length, 1); assert(!JSON.stringify(r).includes('private diagnostic'))
})
test('empty result and unavailable sources are distinct', async () => {
  const engine = new Vector({ api: fixture(async () => []) })
  const r = await engine.run({ query: 'TypeScript' }, 'search', 'panel')
  assert.equal(r.phase, 'empty'); assert.equal(r.steps.length, 3); assert.equal(engine.status().cacheSize, 0)
})
test('round robin, canonical duplicate, second source and result limit', () => {
  const h = hit('npm')
  assert.deepEqual(merge([[h, hit('stack')], [hit('wiki'), hit('github', h.url + '/')]], 2), [{...h, also:['github']}, hit('wiki')])
  assert(!h.also)
})
test('research reads only selected provider URLs, one per source; cached search is not mutated', async () => {
  const reads: string[] = []
  const engine = new Vector({ api: fixture(async id => [hit(id, 'https://example.org/no'), hit(id, 'https://github.com/a/b'), hit(id, 'https://github.com/a/c')],
    async url => { reads.push(url); return [{...hit('github', url), excerpt:'e'.repeat(2000)}] }) })
  const q = { query:'library', sources:['github','wiki'] }
  const out = await engine.run(q, 'research', 'mcp')
  assert.deepEqual(reads, ['https://github.com/a/b']); assert.equal(out.hits[1].excerpt?.length, 1600)
  const next = await engine.run(q, 'search', 'mcp')
  assert.equal(next.hits[1].excerpt, undefined); assert(next.steps.every(step => step.cached))
})
test('direct read bypasses search and strips fragments', async () => {
  const engine = new Vector({ api: fixture(async () => { throw Error() }, async url => [hit('docs', url)]) })
  const out = await invoke(engine, 'vector_read', {url:'https://react.dev/learn/start#heading'}, 'mcp')
  assert('hits' in out && out.hits?.[0].url === 'https://react.dev/learn/start'); assert.equal(out.hits[0].citation, 1)
  assert.equal(engine.snapshot().report?.query, 'https://react.dev/learn/start')
})
test('bounded history, local cache and source statistics stay inside an instance', async () => {
  const first = new Vector({api:fixture()}), other = new Vector({api:fixture()})
  const q = {query:'q0',sources:['github']}
  const r = await first.run(q,'search','panel')
  const cached = (await first.run(q,'search','chat')).steps[0]
  assert(cached.cached); assert(cached.fetchedAt); assert.equal(cached.fetchedAt,r.steps[0].fetchedAt)
  assert(!(await first.run({...q,refresh:true},'search','chat')).steps[0].cached)
  assert.equal(first.snapshot(r.id).report?.id, r.id)
  assert.equal(first.status().sources[0].calls,2); assert.equal(first.status().sources[0].cached,1)
  assert.equal(other.status().cacheSize,0); assert.equal(other.snapshot().history.length,0)
  for (let i=1;i<=70;i++) await first.run({...q,query:`q${i}`},'search','chat')
  assert.equal(first.snapshot().history.length,20); assert.equal(first.status().cacheSize,64)
  first.setEnabled('github',false); assert.equal(first.status().cacheSize,0); assert(other.status().sources[0].enabled)
  first.clear(); assert.equal(first.snapshot().history.length,0); assert.equal(first.status().sources[0].calls,0); assert(!first.status().sources[0].enabled)
})
test('expired cache entries are not returned', async () => {
  const engine = new Vector({api:fixture(),ttl:0})
  await engine.run({query:'x'},'search','panel')
  assert.equal(engine.status().cacheSize,0)
  assert((await engine.run({query:'x'},'search','panel')).steps.every(step => !step.cached))
})
test('failed refresh invalidates a previously successful cached answer', async () => {
  let calls = 0
  const engine = new Vector({api:fixture(async id => {
    if (++calls === 2) throw new SourceError('HTTP 503')
    return [hit(id)]
  })})
  const q = {query:'typescript',sources:['npm']}
  await engine.run(q,'search','chat')
  const refresh = await engine.run({...q,refresh:true},'search','chat')
  assert.equal(refresh.phase,'error'); assert.equal(engine.status().cacheSize,0)
  const next = await engine.run(q,'search','chat')
  assert.equal(next.phase,'ok'); assert(!next.steps[0].cached); assert.equal(calls,3)
})
test('late responses cannot overwrite or clear more recent refreshes across chat and panel', async () => {
  for (const outdated of [[hit('npm','https://example.org/old')], []]) {
    const slow = Promise.withResolvers<Hit[]>()
    let calls = 0
    const latest = hit('npm','https://example.org/new')
    const engine = new Vector({api:fixture(async () => ++calls === 1 ? slow.promise : [latest])})
    const q = {query:'typescript',sources:['npm']}
    const first = engine.run(q,'search','chat')
    await engine.run({...q,refresh:true},'search','panel')
    slow.resolve(outdated)
    assert.deepEqual((await first).hits,outdated)
    const result = await engine.run(q,'search','chat')
    assert(result.steps[0].cached); assert.deepEqual(result.hits,[latest]); assert.equal(calls,2)
  }
})
test('an older response cannot repopulate the cache after a failed refresh', async () => {
  const slow = Promise.withResolvers<Hit[]>()
  let calls = 0
  const engine = new Vector({api:fixture(async () => {
    if (++calls === 1) return slow.promise
    throw new SourceError('HTTP 503')
  })})
  const q = {query:'typescript',sources:['npm']}
  const first = engine.run(q,'search','chat')
  assert.equal((await engine.run({...q,refresh:true},'search','panel')).phase,'error')
  slow.resolve([hit('npm')]); await first
  assert.equal(engine.status().cacheSize,0)
})
test('stopping during a fallback clears partial results and skips subsequent reads', async () => {
  const started = Promise.withResolvers<void>()
  const api = fixture(async (id,_q,signal) => {
    if (id === 'github') return [hit(id,'https://github.com/a/b')]
    if (id !== 'news') return []
    started.resolve()
    return delay(2000,[hit(id)],{signal})
  })
  const engine = new Vector({api:{...api,web:true}})
  const deep = engine.run({query:'typescript'},'research','panel')
  await started.promise
  const partial = engine.snapshot().report!
  assert.equal(partial.count,1)
  assert.equal(partial.steps.at(-1)?.kind,'fallback')
  engine.stop(partial.id)
  const final = await deep
  assert.equal(final.phase,'stopped'); assert.equal(final.count,0); assert.deepEqual(final.hits,[])
  assert(!final.steps.some(s=>s.kind==='read'))
})
const slow = () => fixture(async (source, _phrase, signal) => delay(2000, [hit(source)], {signal}))
test('cancel via panel or host aborts active searches without fallback', async () => {
  for (const fromPanel of [true,false]) {
    const engine = new Vector({api:slow()}), controller = new AbortController()
    const job = engine.run({query:'typescript'},'search','panel',controller.signal)
    const r = engine.snapshot().report!
    assert.equal(r.phase,'running'); assert.throws(() => engine.clear()); assert.throws(() => engine.setEnabled('npm',false))
    if (fromPanel) engine.stop(r.id); else controller.abort()
    const out = await job
    assert.equal(out.phase,'stopped'); assert.equal(out.steps.length,2); assert(out.steps.every(s=>s.phase==='stopped'))
    engine.clear()
  }
})
test('timeout is surfaced; stalled calls cannot use all workers', async () => {
  const engine = new Vector({api:slow(),timeout:8})
  const q = {query:'typescript',sources:['npm']}
  const jobs = Array.from({length:5},()=>engine.run(q,'search','mcp'))
  await assert.rejects(engine.run(q,'search','mcp'), InputError)
  for(const out of await Promise.all(jobs)) assert.match(out.steps[0].error!, /вовремя/)
})
