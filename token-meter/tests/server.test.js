import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import meter from '../server.js'
import { compare, newer, release, verify } from '../updates.js'

test('model catalog sends only single-tier numeric prices and model identifiers', async () => {
  let handler
  const cost = { input: 2, output: 8, cache: { read: 1, write: 4 } }
  const data = [[cost], [], [cost, cost], [{ ...cost, tier: { type: 'context', size: 64000 } }], [{ ...cost, input: -1 }]]
    .map((cost, id) => ({ id: String(id), providerID: 'local', settings: { ignored: true }, headers: { ignored: true }, cost }))
  await meter.setup({ model: { list: async () => ({ data }) }, rpc: { register: (_, methods) => { handler = methods } } })
  assert.deepEqual((await handler.prices()).rows, [{ model: { id: '0', providerID: 'local' }, rate: { input: 2, output: 8, read: 1, write: 4 } }])
  assert.equal((await handler.updates()).supported, false)
  await assert.rejects(handler.schedule())
})

test('only stable Windows packages with the right size, SHA-256 and fixed release URL qualify', () => {
  const bytes = Buffer.from('fixture'), digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const asset = { state: 'uploaded', name: 'flightdeck-0.12.1-windows.zip', digest, size: bytes.length }
  const data = { tag_name: 'v0.12.1', draft: false, prerelease: false, assets: [asset] }
  const result = release(data)
  assert.equal(result.url, 'https://github.com/Crazyivo/flightdeck/releases/download/v0.12.1/flightdeck-0.12.1-windows.zip')
  verify(bytes, result)
  assert.throws(() => verify(Buffer.from('changed'), result))
  assert.throws(() => verify(bytes, { ...result, size: 80 }))
  for (const patch of [{ tag_name: 'v0.12.2-rc' }, { prerelease: true }, { draft: true }, { assets: [] },
    { assets: [{ ...asset, size: 16000000 }] }, { assets: [{ ...asset, digest: '' }] }]) assert.throws(() => release({ ...data, ...patch }))
})

test('version checks distinguish standalone, absent, current and stale plugins', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../versions.json', import.meta.url)))
  const rows = compare({ mirofish: { version: '1.0.0' }, 'token-meter': { managed: true, version: manifest.plugins['token-meter'] } }, manifest, manifest.version)
  assert.equal(rows.length, 9); assert.equal(rows.filter(x => x.outdated).length, 1)
  assert.equal(rows.find(x => x.outdated).managed, false)
  assert.equal(newer('1.10.0', '1.9.9'), true); assert.equal(newer('1.0.2', '1.1.0'), false)
  assert.equal(newer('2.0.0-rc', '1.0.0'), false)
  assert.throws(() => compare({}, { ...manifest, plugins: {} }, manifest.version))
})
