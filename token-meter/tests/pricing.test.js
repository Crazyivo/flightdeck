import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { catalogReader, indexCatalog, priceRows } from '../pricing.js'

const cost = { input: 8, output: 40, cache_read: .4, cache_write: 10 }
const model = (id, providerID = 'proxy') => ({ id, providerID, cost: [] })
const data = {
  openai: { models: { 'gpt-6.3-astra': { cost: { ...cost, tiers: [{ ...cost, input: 16, tier: { type: 'context', size: 272000 } }],
    context_over_200k: { ...cost, input: 99 } } }, 'gpt-bad': { cost: { ...cost, output: -1 } } } },
  anthropic: { models: { 'claude-sonnet-5-6': { cost: { input: 2, output: 10 } } } },
  openrouter: { models: { 'google/gemini-test': { cost }, 'openai/gpt-6.3-astra': { cost: { ...cost, input: 99 } } } },
  deepseek: { models: { 'deepseek-flash': { canonical_model_id: 'deepseek/deepseek-flash-1214', cost } } },
  proxy: { models: { 'custom': { cost }, 'gpt-bad-tier': { cost: { ...cost, tiers: [{ ...cost, tier: { size: -1, type: 'context' } }] } } } },
}
const catalog = indexCatalog(data)

test('provider first, then public reference rates for exact IDs, canonical names and vendor aliases', async () => {
  const rows = await priceRows([
    { ...model('custom'), settings: { private: true }, headers: { private: true } },
    { ...model('alias'), modelID: 'gpt-6.3-astra' }, model('claude-sonnet-5.6'), model('deepseek-flash-1214'),
    model('google/gemini-test'), model('openai/gpt-6.3-astra', 'openrouter'),
  ], () => catalog)
  assert.equal(rows.length, 6)
  assert.deepEqual(rows[0], { model: { providerID: 'proxy', id: 'custom' }, rate: { input: 8, output: 40, read: .4, write: 10, source: 'proxy' } })
  assert.equal(rows[1].model.id, 'alias'); assert.equal(rows[1].rate.source, 'openai')
  assert.deepEqual(rows[1].rate.tiers, [{ over: 272000, input: 16, output: 40, read: .4, write: 10 }])
  assert.deepEqual(rows[2].rate, { input: 2, output: 10, read: 2, write: 2, cacheFallback: true, source: 'anthropic' })
  assert.equal(rows[3].rate.source, 'deepseek'); assert.equal(rows[4].rate.source, 'openrouter')
  assert.equal(rows[5].rate.input, 99)
})

test('no approximate name guessing, local model billing, free-route substitution or invalid prices', async () => {
  const rows = await priceRows([model('gpt-6'), model('gpt-6.3-astra-mini'), model('gpt-6.3-astra', 'ollama'),
    model('gpt-bad'), model('gpt-bad-tier'), model('custom/gpt-6.3-astra'), model('gpt-6.3-astra:free'),
    { ...model('free'), modelID: 'gpt-6.3-astra' }, { ...model('gpt-6.3-astra'), modelID: 'undocumented' }], () => catalog)
  assert.deepEqual(rows, [])
})

test('provider tiers and explicit free routes avoid any external lookup', async () => {
  const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } }
  const base = { ...zero, input: 1, output: 2 }
  const tier = size => ({ ...base, tier: { type: 'context', size } })
  const rows = await priceRows([{ ...model('gpt-6.3-astra'), cost: [tier(500), base, tier(100)] },
    { ...model('x:free', 'openrouter'), cost: [zero] }, { ...model('unknown'), cost: [zero] },
    { ...model('duplicate'), cost: [base, tier(10), tier(10)] }, model('gpt-6.3-astra', 'local')], () => assert.fail('catalog lookup'))
  assert.equal(rows.length, 2); assert.equal(rows[0].rate.input, 1)
  assert.deepEqual(rows[0].rate.tiers.map(t => t.over), [100, 500]); assert.equal(rows[1].rate.output, 0)
})

test('catalog respects disabled downloads, reuses a fresh cache and falls back to stale prices offline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'meter-cost-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { XDG_CACHE_HOME: dir }, file = join(dir, 'opencode', 'models.json')
  let calls = 0
  const offline = () => { calls++; throw Error('offline') }
  await mkdir(join(dir, 'opencode'))
  await writeFile(file, JSON.stringify(data))
  assert.equal((await catalogReader(env, offline)()).size, catalog.size)
  await utimes(file, 1, 1)
  assert.equal((await catalogReader({ ...env, OPENCODE_DISABLE_MODELS_FETCH: '1' }, offline)()).size, catalog.size)
  assert.equal(calls, 0)
  const read = catalogReader(env, offline)
  const [first, second] = await Promise.all([read(), read()])
  assert.equal(first.size, catalog.size); assert.equal(first, second); assert.equal(await read(), first); assert.equal(calls, 1)
  await writeFile(file, 'partial')
  assert.equal((await catalogReader(env, offline)()).size, 0)
  assert.equal(await catalogReader(env, async () => catalog)(), catalog)
})
