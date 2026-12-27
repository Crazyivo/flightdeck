import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectors, webEndpoint } from '../src/sources.ts'
import { clean, extract, link, request, SourceError } from '../src/http.ts'
import type { Provider } from '../gui/types.ts'

const signal = new AbortController().signal
const samples: [Provider, object, string][] = [
  ['github',{items:[{html_url:'https://github.com/a/b',full_name:'a/b',language:'TypeScript',stargazers_count:30}]},'https://github.com/a/b'],
  ['npm',{objects:[{package:{name:'@a/b',version:'1.0.0'}}]},'https://www.npmjs.com/package/@a/b'],
  ['mdn',{documents:[{title:'Test',mdn_url:'/en-US/docs/Test',summary:'Hello'}]},'https://developer.mozilla.org/en-US/docs/Test'],
  ['stack',{items:[{title:'A &amp; B',link:'https://stackoverflow.com/questions/12/example',is_answered:true}]},'https://stackoverflow.com/questions/12/example'],
  ['news',{hits:[{title:'Example', objectID:'123'}]},'https://news.ycombinator.com/item?id=123'],
  ['wiki',{query:{search:[{title:'Foo Bar',snippet:'Some <span>markup</span>'}]}},'https://en.wikipedia.org/wiki/Foo_Bar'],
  ['commons',{query:{search:[{title:'File:Art.jpg',snippet:'Work'}]}},'https://commons.wikimedia.org/wiki/File:Art.jpg'],
  ['papers',{message:{items:[{title:['Paper'],DOI:'10.1234/5',author:[{family:'Smith'}]}]}},'https://doi.org/10.1234/5'],
  ['openverse',{results:[{title:'Image', foreign_landing_url:'https://example.org/picture',license:'by'},{title:'Hidden',foreign_landing_url:'https://example.org/other',mature:true}]},'https://example.org/picture'],
  ['web',{results:[{title:'Page',url:'https://example.org/page?utm_source=x#top',engine:'local'}]},'https://example.org/page'],
]
for (const [id, fixture, expected] of samples) test(`${id} normalizes provider results, encodes untrusted keywords`, async () => {
  const calls: URL[] = []
  const api = connectors(async url => { calls.push(url); return JSON.stringify(fixture) }, 'http://localhost:8000/search')
  const data = await api.search(id,'a&b=something',signal)
  assert.equal(calls.length,1); assert([...calls[0].searchParams.values()].includes('a&b=something'))
  assert.equal(data.length,1); assert.equal(data[0].url,expected); assert.equal(data[0].source,id)
  assert(data[0].title); assert(!data[0].snippet.includes('<span>'))
})
test('direct reads stay on trusted API endpoints and return bounded excerpts', async () => {
  const urls: string[] = []
  const api = connectors(async url => {
    urls.push(url.href)
    return url.hostname === 'registry.npmjs.org' ? JSON.stringify({description:'Test',version:'1'}) : 'a'.repeat(22000)
  })
  const result = await api.read('https://github.com/a/b', signal)
  assert.equal(result[0].excerpt?.length,12000)
  assert.equal((await api.read('https://www.npmjs.com/package/@a/b',signal))[0].excerpt,'Test')
  await assert.rejects(api.read('https://example.org/', signal))
  assert.deepEqual(urls,['https://api.github.com/repos/a/b/readme','https://registry.npmjs.org/%40a%2Fb/latest'])
})
test('Stack Overflow reader uses the public question API, credits the author and checks the ID', async () => {
  const urls: string[] = []
  const api = connectors(async url => {
    urls.push(url.href)
    return JSON.stringify({items:[{question_id:12,title:'Test &amp; example',body:'<p>Body &amp; text</p>',owner:{display_name:'Author'},content_license:'CC BY-SA'}]})
  })
  const [item] = await api.read('https://stackoverflow.com/questions/12/example',signal)
  assert.equal(item.title,'Test & example'); assert.equal(item.excerpt,'Body & text'); assert.equal(item.detail,'Вопрос · Author · CC BY-SA')
  assert.deepEqual(urls,['https://api.stackexchange.com/2.3/questions/12?site=stackoverflow&filter=withbody'])
  assert.deepEqual(await api.read('https://stackoverflow.com/questions/13',signal),[])
  await assert.rejects(api.read('https://stackoverflow.com/questions/12x',signal))
})
test('MDN prefers the exact reference to related properties', async () => {
  const api = connectors(async () => JSON.stringify({documents:[{title:'AbortController.abort()',mdn_url:'/en-US/docs/abort'},{title:'AbortController',mdn_url:'/en-US/docs/AbortController'}]}))
  assert.equal((await api.search('mdn','abortcontroller',signal))[0].title,'AbortController')
})
test('Commons uses the file index only if full text is busy and indicates the narrower match', async () => {
  const calls: URL[] = []
  const api = connectors(async url => {
    calls.push(url)
    return JSON.stringify(calls.length === 1 ? {error:{code:'cirrussearch-too-busy-error'}} : {query:{allimages:[
      {title:'File:Forest.jpg',descriptionurl:'https://commons.wikimedia.org/wiki/File:Forest.jpg'},
      {title:'Wrong host',descriptionurl:'https://example.org/other'},
    ]}})
  })
  const out = await api.search('commons','forest',signal)
  assert.equal(calls.length,2); assert.equal(calls[1].searchParams.get('aiprefix'),'Forest')
  assert.equal(out.length,1); assert.match(out[0].snippet,/имени файла/)
  for (const code of ['maxlag','ratelimited']) {
    let count = 0
    await assert.rejects(connectors(async () => {count++; return JSON.stringify({error:{code}})}).search('commons','forest',signal))
    assert.equal(count,1)
  }
})
test('HTML reader prefers main, removes invisible content, and decodes entities', () => {
  const body = '<title>Docs</title><nav>More</nav><main><h1>A &amp; B</h1><style>style</style><p>Visible<script>secret</script></p><div hidden>Hidden</div></main><footer>Other</footer>'
  assert.deepEqual(extract(body),{title:'Docs',text:'A & B Visible'})
  assert.equal(extract('<main>ABC\u202e</main>').text,'ABC')
})
test('a GitHub clone URL resolves to its repository README and canonical link', async () => {
  const api = connectors(async url => {
    assert.equal(url.href,'https://api.github.com/repos/a/b/readme')
    return 'Readme text'
  })
  const [item] = await api.read('https://github.com/a/b.git/#readme',signal)
  assert.equal(item.title,'a/b'); assert.equal(item.url,'https://github.com/a/b')
})
test('npm metadata without a description still identifies a published version', async () => {
  const [item] = await connectors(async () => '{"version":"1.2.3"}').read('https://www.npmjs.com/package/test',signal)
  assert.equal(item.excerpt,'1.2.3')
})
test('Wikipedia excerpts start with article content, not the language menu or infobox', async () => {
  const html = '<title>JS</title><main><div>Languages</div><div id="mw-content-text"><table class="infobox extra"><tr><td>Logo</td></tr></table><p>JavaScript is a language.</p></div><div>More</div></main>'
  const [item] = await connectors(async () => html).read('https://en.wikipedia.org/wiki/JavaScript',signal)
  assert.equal(item.excerpt,'JavaScript is a language.'); assert.equal(item.title,'JS')
  assert.equal(extract('<main>Text</main>',true).text,'Text')
})
test('truncation on a UTF-16 boundary leaves well formed text for desktop RPC', () => {
  for (const n of [130,180,460,1600,12000]) {
    const value = clean('x'.repeat(n-2)+'🚀!',n)
    assert(value.isWellFormed()); assert(value.length <= n); assert(value.endsWith('…'))
    assert.equal(clean('x'.repeat(n-2)+'🚀',n),'x'.repeat(n-2)+'🚀')
  }
})
test('web connector requires explicit safe configuration; result links exclude local endpoints and tokens', () => {
  for (const v of ['', 'http://example.org', 'https://name:pass@host.org', 'https://host.org/?token=foo', 'file:///tmp']) assert.equal(webEndpoint(v),undefined)
  assert.equal(webEndpoint('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080/search')
  assert.equal(webEndpoint('https://example.org/searx/search/'), 'https://example.org/searx/search')
  assert.equal(webEndpoint('https://example.org//path/'), 'https://example.org//path/search')
  for (const v of ['http://example.org', 'https://127.0.0.1', 'javascript:foo', 'https://[::1]', 'https://intranet.local/', 'https://x:y@site.org', 'https://site.org/?token=x']) assert.equal(link(v),'')
})
test('busy Wikimedia, bot challenges and malformed responses are not valid results', async () => {
  await assert.rejects(connectors(async () => '{"error":{"code":"cirrussearch-too-busy-error"}}').search('commons','art',signal), /перегружен/)
  await assert.rejects(connectors(async () => '<title>Just a moment...</title>').read('https://react.dev/learn/start',signal), SourceError)
  for (const data of ['{}','<html>error</html>']) await assert.rejects(connectors(async () => data).search('github','a',signal),SourceError)
})
test('HTTP transport suppresses credentials and rejects redirects, oversized bodies and non-text data', async t => {
  const target = new URL('https://example.org/foo')
  const responses = [new Response('hello',{status:302,headers:{location:'https://other.org'}}), new Response('x'.repeat(3*1024*1024+1)),
    new Response('foo',{headers:{'content-type':'application/octet-stream'}}), new Response('ok')]
  let count = 0
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    assert.equal(init.redirect,'manual'); assert.equal(init.credentials,'omit'); return responses[count++]
  })
  for (let i=0;i<3;i++) await assert.rejects(request(target,signal),SourceError)
  assert.equal(await request(target,signal),'ok'); assert.equal(count,4)
})
