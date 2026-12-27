import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Plugin } from '@opencode/plugin'
import type { Snapshot } from '../gui/types.ts'
import plugin from '../src/plugin.ts'
import { toolNames } from '../src/tools.ts'

type Call = (input: object, context: { signal: AbortSignal }) => Promise<unknown>
type Tool = { name: string; execute: Call }
type Handlers = Record<string,Call>
const context = {signal: new AbortController().signal}

async function load(directory: string, store: Map<string, unknown>, failSave = false) {
  const tools = new Map<string, Tool>(), events: object[] = []
  let handlers!: Handlers, provider!: {id: string; execute: Call}
  const close = await plugin.setup({
    location:{directory},
    storage:{
      async get(key: string) {return store.get(key)},
      async set(key: string, value: unknown) {
        if (failSave) throw Error('unavailable')
        store.set(key,value)
      },
    },
    rpc:{async register(spec: {id:string}, methods:Handlers) {
      assert.equal(spec.id,'vector'); handlers = methods
      return {events:{async emit(_name:string,payload:object) {events.push(payload)}}}
    }},
    websearch:{async transform(register:(editor:object)=>void) {
      register({add(value: typeof provider){provider = value},default:{set(){assert.fail('changed search default')}}})
    }},
    tool:{async transform(register:(editor:object)=>void) {
      register({get:(id:string)=>tools.get(id),add:(tool:Tool)=>tools.set(tool.name,tool)})
    }},
  } as unknown as Plugin.Context)
  return {tools,provider,events,close,
    rpc:(method:string, args:object)=>handlers[method](args,context),
    state:()=>handlers.state({},context) as Promise<Snapshot>,
  }
}

test('Desktop RPC and chat share results; only source preferences survive a reload in the same folder', async t => {
  t.mock.method(globalThis,'fetch', async () => new Response(JSON.stringify({items:[{html_url:'https://github.com/a/b',full_name:'a/b'}]})))
  const store = new Map<string,unknown>()
  const app = await load('Studio',store)
  assert.deepEqual([...app.tools.keys()],toolNames)
  assert.equal(app.provider.id,'flightdeck-vector')
  await app.tools.get('vector_search')!.execute({query:'public keywords',sources:['github']},context)
  const state = await app.state()
  assert.equal(state.report?.origin,'chat'); assert.equal(state.report?.count,1)
  assert.equal(store.size,0)
  assert.deepEqual(await app.rpc('toggle',{source:'github',enabled:false}),{})
  assert.deepEqual([...store.values()],[['github']]); assert.equal((await app.state()).cacheSize,0)
  assert(app.events.length > 0 && app.events.every(e=>Object.keys(e).join() === 'revision'))
  await app.close?.()
  const reload = await load('Studio',store), other = await load('Other',store)
  assert.equal((await reload.state()).history.length,0)
  assert.equal((await reload.state()).sources[0].enabled,false)
  assert.equal((await other.state()).sources[0].enabled,true)
  await assert.rejects(reload.tools.get('vector_search')!.execute({query:'react',sources:['github']},context))
  await reload.close?.(); await other.close?.()
})

test('failed settings writes restore the previous selection; disconnected sources retain opt-outs', async () => {
  const store = new Map<string,unknown>()
  const first = await load('Studio',store)
  await first.rpc('toggle',{source:'npm',enabled:false})
  await first.close?.()
  const key = [...store.keys()][0]
  store.set(key,['npm','web','removed-source'])
  const failure = await load('Studio',store,true)
  assert.deepEqual(await failure.rpc('toggle',{source:'npm',enabled:true}),{error:'Сохранить выбор не удалось.'})
  assert.equal((await failure.state()).sources.find(s=>s.id==='npm')?.enabled,false)
  await failure.close?.()
  const restored = await load('Studio',store)
  await restored.rpc('toggle',{source:'npm',enabled:true})
  assert.deepEqual(store.get(key),['web'])
  await restored.close?.()
})

test('native websearch returns versions, shares cache with Vector and respects disabled sources', async t => {
  const calls: string[] = []
  t.mock.method(globalThis,'fetch', async (url:URL) => {
    calls.push(url.hostname)
    if (url.hostname==='registry.npmjs.org') return Response.json({objects:[{package:{name:'zod',version:'1.2.3',description:'Schema library'}}]})
    if (url.hostname==='hn.algolia.com') return Response.json({hits:[]})
    if (url.pathname.endsWith('/search')) return Response.json({results:[]})
    return Response.json({items:[]})
  })
  const app = await load('Studio',new Map())
  t.after(async()=>{ await app.close?.() })
  const output = await app.provider.execute({query:'найди на npm zod'},context) as {content:string}[]
  assert.equal(output[0].content,'1.2.3 — Schema library')
  assert.equal((await app.state()).report?.origin,'chat')
  await app.tools.get('vector_search')!.execute({query:'zod',sources:['npm']},context)
  assert((await app.state()).report?.steps[0].cached)
  await app.rpc('toggle',{source:'npm',enabled:false})
  assert.deepEqual(await app.provider.execute({query:'npm zod'},context),[])
  assert.equal((await app.state()).report?.phase,'empty')
  assert.equal(calls.filter(host=>host==='registry.npmjs.org').length,1)
})

test('native websearch distinguishes a stopped request from an empty result', async t => {
  t.mock.method(globalThis,'fetch', (_url: URL,init:RequestInit) => new Promise((_resolve,reject) => {
    init.signal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})
  }))
  const app = await load('Studio',new Map())
  t.after(async()=>{ await app.close?.() })
  const work = app.provider.execute({query:'npm zod'},context)
  await app.rpc('stop',{id:(await app.state()).report!.id})
  await assert.rejects(work,/остановлен/)
  assert.equal((await app.state()).report?.phase,'stopped')
})

test('reopening history is local and panel refresh retains chat source restrictions and limit', async t => {
  const calls: string[] = []
  t.mock.method(globalThis,'fetch',async (url: URL) => {
    calls.push(url.hostname)
    return Response.json({objects:[{package:{name:'react'}},{package:{name:'react-dom'}}]})
  })
  const app = await load('Studio',new Map())
  t.after(async()=>{ await app.close?.() })
  await app.tools.get('vector_search')!.execute({query:'React',sources:['npm'],limit:1},context)
  const original = (await app.state()).history[0]
  assert.deepEqual(original.options,{topic:'auto',sources:['npm'],limit:1})
  await app.tools.get('vector_search')!.execute({query:'React DOM',sources:['npm']},context)
  const selected = await app.rpc('state',{id:original.id}) as Snapshot
  assert.equal(selected.report?.id,original.id); assert.equal(calls.length,2)
  const repeat = {...original.options,query:original.query,deep:false,refresh:true}
  const result = await app.rpc('submit',repeat) as {id:string}
  const refreshed = (await app.state()).report!
  assert.equal(refreshed.id,result.id); assert.equal(refreshed.count,1)
  assert.equal(refreshed.origin,'panel'); assert.deepEqual(refreshed.plan.primary,['npm'])
  assert.deepEqual(calls,Array(3).fill('registry.npmjs.org'))
  await app.rpc('toggle',{source:'npm',enabled:false})
  assert.match((await app.rpc('submit',repeat) as {error:string}).error,/отключён/)
  assert.equal(calls.length,3)
})
