import { test } from 'node:test'
import assert from 'node:assert/strict'
import { limit, rewrite } from '../gui/prompt.ts'
import injector from '../server.js'

test('rewrite uses a single stateless generation, preserving the selected model, cancellation and draft boundaries', async () => {
  const text = 'почему не работает @app.ts?\n"только объясни"\n\nDo not edit!'
  const model = { providerID: 'local', id: 'fixture', variant: 'medium' }
  const calls = [], signal = new AbortController().signal
  let rpc
  const close = await injector.setup({
    rpc: { register(def, methods) { assert.equal(def.id, 'injector'); rpc = methods; return { dispose() { rpc = undefined } } } },
    experimental: { generate: { async text(body, options) { calls.push(body); assert.equal(options.signal, signal); return { text: 'result' } } } },
  })
  for (const invalid of [' ', ' /compact', '!cmd', 'a\ufffc', 'a'.repeat(limit + 1)]) await rpc.improve({ text: invalid, model }, { signal })
  await rpc.improve({ text, model }, { signal: AbortSignal.abort() })
  assert.equal(calls.length, 0)
  assert.deepEqual(await rpc.improve({ text, model }, { signal }), { text: 'result' })
  assert.equal(calls.length, 1)
  const [body] = calls
  assert.deepEqual((await rpc.usage()).rows, [{ model: { providerID: 'local', id: 'fixture' }, calls: 1, input: body.prompt.length, output: 6 }])
  assert.deepEqual(Object.keys(body).sort(), ['model', 'prompt'])
  assert.deepEqual(body.model, { providerID: 'local', id: 'fixture', variant: 'medium' })
  assert.deepEqual(JSON.parse(body.prompt.split('\n').at(-1)), { draft: text })
  assert.match(body.prompt, /draft's language/)
  assert.match(body.prompt, /Do not answer/)
  await close(); assert.equal(rpc, undefined)
})

test('accepts only a single usable draft and protects references and command prefixes', () => {
  const src = 'глянь @app.ts и @menu.ts', result = 'Посмотри @menu.ts и @app.ts.'
  const json = JSON.stringify({ prompt: result })
  assert.equal(rewrite(json, src), result)
  assert.equal(rewrite('```json\n' + json + '\n```', src), result)
  assert.equal(rewrite('{"prompt":"Посмотри файлы"}', 'глянь @"menu 2.ts"'), undefined)
  for (const bad of ['Here is a solution', '{}', 'null', '{"prompt":22}', json + ' trailing', '', null, undefined]) {
    assert.equal(rewrite(bad, src), undefined)
  }
  for (const prompt of ['@menu.ts', '@app.ts @other.ts', '@app.ts @menu.ts @extra', '@app.ts @menu.ts @menu.ts']) {
    assert.equal(rewrite(JSON.stringify({ prompt }), src), undefined)
  }
  for (const prompt of ['   ', ' /help', '\n!echo 123', '@added', 'abc\0def', 'a'.repeat(2 * limit + 1)]) {
    assert.equal(rewrite(JSON.stringify({ prompt }), 'Улучши'), undefined)
  }
})
