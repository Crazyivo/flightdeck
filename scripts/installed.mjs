import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Host } from '@opencode/plugin/host'
import { exercise } from './flow.mjs'

// Resolve the installed package exactly as the OpenCode 2.6.7 host does.
const root = process.argv[2]
assert(root && path.isAbsolute(root))
const plugins = []
for (const id of ['accelerator', 'autopilot', 'swarm', 'mission-control', 'token-meter', 'cortex', 'injector', 'vector', 'mirofish']) {
  const directory = path.join(root, id)
  const entry = Host.resolve({ directory })
  assert.equal(entry.guiError, undefined, entry.guiError)
  assert.equal(entry.gui?.format, 'psychoscript', id)
  const manifest = fileURLToPath(entry.gui.manifest)
  const gui = await readFile(manifest, 'utf8')
  assert.equal(/^id = "(.+)"$/m.exec(gui)?.[1], id)
  assert.match(gui, /^contract = "1\.22"$/m)
  assert.match(gui, /^entry = "init\.ts"$/m)
  assert((await stat(path.join(path.dirname(manifest), 'init.ts'))).isFile())
  if (['mission-control', 'token-meter'].includes(id)) {
    assert.equal(entry.server, undefined)
    continue
  }
  const pkg = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
  assert.equal(/^version = "(.+)"$/m.exec(gui)?.[1], pkg.version)
  assert.equal(fileURLToPath(entry.server), path.join(directory, 'server.js'))
  const { default: plugin } = await import(entry.server)
  assert.equal(plugin.id, id)
  assert.equal(typeof plugin.setup, 'function')
  plugins.push(plugin)
}
assert.match(await readFile(path.join(root, 'vector', 'THIRD_PARTY.txt'), 'utf8'), /htmlparser2 /)
assert.match(await readFile(path.join(root, 'mirofish', 'LICENSE'), 'utf8'), /GNU AFFERO GENERAL PUBLIC LICENSE/)
console.log('PASS: OpenCode resolved nine GUI manifests and seven server plugins from the installed package')
const advisor = await import(pathToFileURL(path.join(root, 'accelerator', 'gui', 'advisor.ts')))
await exercise(plugins, advisor)
console.log('PASS: installed advisor checked real plugin state before and after enabling Swarm and Maximum')
console.log('PASS: concurrent Maximum and Fast Swarm teams kept separate queues, policies and review requirements')
console.log('PASS: installed plugins shared a simulated AutoPilot turn, token budget and independent review in quiet mode')
