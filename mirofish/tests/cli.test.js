import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const bin = process.env.APPDATA && join(process.env.APPDATA, 'rune-opencode.stable', 'cli')
const cli = process.env.OPENCODE_TEST_CLI || (bin && existsSync(bin) && readdirSync(bin)
  .filter(name => name.startsWith('2.6.7-')).map(name => join(bin, name, 'opencode-cli.exe')).find(existsSync))

test('standalone OpenCode: one local generation for 25 participants plus the normal chat reply', {
  skip: !cli && 'Set OPENCODE_TEST_CLI to test with the desktop CLI', timeout: 95000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mirofish-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const requests = []
  const server = createServer(async (req, res) => {
    if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end()
    let data = ''
    req.setEncoding('utf8')
    for await (const part of req) data += part
    const body = JSON.parse(data)
    const text = JSON.stringify(body.messages.filter(m => m.role === 'user'))
    const batch = text.includes('Группа №1.')
    requests.push({ batch, text })
    const content = batch ? JSON.stringify(Array.from({ length: 25 }, (_, i) => [
      `Имя ${i}`, `Арендатор ${i}`, 'yes', `Мнение ${i}`, `Проверка ${i}`, i >= 15 ? 1 : 0,
    ])) : 'Local chat response'
    const frame = { id: 'chatcmpl-test', model: 'test', created: 1 }
    const message = { role: 'assistant', content }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const [delta, finish_reason] of [[message, null], [{}, 'stop']]) {
        res.write(`data: ${JSON.stringify({ ...frame, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...frame, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir, HOME: dir,
    APPDATA: dir, LOCALAPPDATA: dir, USERPROFILE: dir, RUNE_DIRS_ROOT: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir,
    XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir, OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' }
  await writeFile(join(dir, 'opencode.json'), JSON.stringify({ update: 'disable', snapshots: false, automations: false,
    plugins: [new URL('../', import.meta.url).href], model: 'fixture/test', providers: { fixture: {
      package: '@opencode/ai/providers/openai-compatible', models: { test: { name: 'Test' } },
      settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'local-fixture' },
    } } }))
  const send = async (msg, ...opts) => {
    const run = promisify(execFile)(cli, ['run', '--standalone', '--print-logs', '--model', 'fixture/test', ...opts, msg],
      { cwd: dir, env, windowsHide: true, timeout: 40000 })
    run.child.stdin.end()
    const { stdout, stderr } = await run.catch(e => { throw Error(`${e.message}\n${e.stderr.slice(-1400)} (${requests.length} requests)`) })
    assert.match(stdout + stderr, /Local chat response/)
  }
  await send('Прокат дрелей для соседей', '--title', 'Local test')
  assert.equal(requests.length, 1)
  await send('проверь в morefish', '--continue')
  assert.deepEqual(requests.map(r => r.batch), [false, true, false])
  assert.match(requests[1].text, /Прокат дрелей для соседей/)
  assert.match(requests[2].text, /MiroFish \/ JS/)
  assert.match(requests[2].text, /Мнение 24/)
})
