// Offline Windows integration test invoked by test-update.ps1. Exercise the
// installed JS -> PowerShell handoff, including the real file lock and cleanup.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const [root, zip, index] = process.argv.slice(2)
assert.match(relative(tmpdir(), root).split(sep).join('/'), /^flightdeck test [a-f0-9]{32}\/profile\/opencode\/plugins$/)
assert.equal(root, join(process.env.XDG_CONFIG_HOME, 'opencode', 'plugins'))
const bytes = readFileSync(zip), manifest = JSON.parse(readFileSync(index)), { version } = manifest
const name = `flightdeck-${version}-windows.zip`, digest = createHash('sha256').update(bytes).digest('hex')
const release = { tag_name: 'v' + version, draft: false, prerelease: false,
  assets: [{ name, digest: 'sha256:' + digest, state: 'uploaded', size: bytes.length }] }
const sources = new Map([
  ['https://api.github.com/repos/Crazyivo/flightdeck/releases/latest', JSON.stringify(release)],
  [`https://raw.githubusercontent.com/Crazyivo/flightdeck/v${version}/versions.json`, JSON.stringify(manifest)],
  [`https://github.com/Crazyivo/flightdeck/releases/download/v${version}/${name}`, bytes],
])
let downloads = 0, child, stage
globalThis.fetch = async url => {
  assert.ok(sources.has(url))
  if (url.endsWith('.zip')) downloads++
  return Object.defineProperty(new Response(sources.get(url)), 'url', { value: url })
}

// The helper sees a simulated busy client until the test signals exit. Do not
// interact with any of the user's OpenCode processes, including other profiles.
const spawn = childProcess.spawn
const closed = join(dirname(zip), 'closed')
const diagnostic = join(dirname(zip), 'fixture-error')
childProcess.spawn = (exe, args, options) => {
  assert.equal(child, undefined)
  const { FD_SCRIPT: helper, FD_ZIP: stagedZip, FD_HASH: hash, FD_VERSION: next } = options.env
  assert.deepEqual(args.slice(0, 4), ['/d', '/v:off', '/s', '/c'])
  assert.equal(helper, join(root, 'token-meter', 'update.ps1'))
  assert.equal(hash, digest); assert.equal(next, version); assert.ok(options.detached && options.windowsHide && options.stdio === 'ignore')
  stage = dirname(stagedZip)
  const wrapper = join(dirname(zip), 'fixture & wait!.ps1')
  writeFileSync(wrapper, `$deadlineTest = [DateTime]::UtcNow.AddSeconds(40)
    function Get-Process($Name, $ErrorAction) {
      if ([DateTime]::UtcNow -ge $deadlineTest) { throw 'Simulated client timed out' }
      if (![IO.File]::Exists($env:FIXTURE_CLOSED)) { return 'opencode-desktop' }
    }
    function Start-Sleep($Seconds) { [Threading.Thread]::Sleep(50) }
    try { & $env:FIXTURE_HELPER @args }
    catch { [IO.File]::WriteAllText($env:FIXTURE_ERROR, $_.Exception.Message + $_.ScriptStackTrace); exit 1 }`)
  child = spawn(exe, args, { ...options,
    env: { ...options.env, FD_SCRIPT: wrapper, FIXTURE_ERROR: diagnostic, FIXTURE_CLOSED: closed, FIXTURE_HELPER: helper } })
  child.once('exit', code => { if (code) console.error('Fixture exit', code, existsSync(diagnostic) ? readFileSync(diagnostic, 'utf8') : 'before helper') })
  return child
}
syncBuiltinESMExports()
const { default: meter } = await import(pathToFileURL(join(root, 'token-meter', 'server.js')))
let handlers
await meter.setup({ rpc: { register: (_, methods) => { handlers = methods } } })
const { updates: check, schedule } = handlers
const fetchRelease = globalThis.fetch
globalThis.fetch = async () => { throw Error('offline') }
const offline = await check()
assert.ok(offline.offline && offline.rows.length === 9 && !offline.safe && !offline.available)
await assert.rejects(schedule(), /unavailable/)
globalThis.fetch = fetchRelease
const before = await check()
assert.equal(before.available, true); assert.equal(before.rows.filter(r => r.managed).length, 9)
assert.equal(before.queued, false)
try {
  const scheduled = await Promise.all([schedule(), schedule()])
  assert.deepEqual(scheduled, [{ queued: true }, { queued: true }])
  assert.equal((await check()).queued, true)
  await assert.rejects(schedule(), /unavailable/)
  assert.equal(downloads, 1)
  // Exit the plugin host first. The parent PowerShell test then signals client
  // shutdown and verifies that the helper finishes independently of this host.
  writeFileSync(join(dirname(zip), 'queue.json'), JSON.stringify({ pid: child.pid, stage }))
} catch (error) { writeFileSync(closed, ''); throw error }
