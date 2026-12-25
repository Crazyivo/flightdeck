import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Host } from '@opencode/plugin/host'

// Resolve the installed package exactly as the OpenCode 2.6.7 host does.
const root = process.argv[2]
assert(root && path.isAbsolute(root))
for (const id of ['accelerator', 'autopilot', 'swarm', 'mission-control', 'token-meter']) {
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
}
console.log('PASS: OpenCode resolved five GUI manifests and three server plugins from the installed package')
