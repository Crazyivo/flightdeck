// Optional integration with the actual Windows Desktop CLI runtime. Only the
// public download responses and the client's lifetime are simulated here.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync, cpSync, mkdirSync, watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'

const bin = process.env.APPDATA && join(process.env.APPDATA, 'rune-opencode.stable', 'cli')
const cli = process.env.OPENCODE_TEST_CLI || (bin && existsSync(bin) && readdirSync(bin)
  .filter(name => name.startsWith('2.6.7-')).map(name => join(bin, name, 'opencode-cli.exe')).find(existsSync))
if (!cli) {
  console.log('SKIP: set OPENCODE_TEST_CLI to exercise the standalone Windows CLI')
  process.exit(0)
}
const [pack, zip, index] = process.argv.slice(2)
const dir = dirname(zip)
assert.match(relative(tmpdir(), dir), /^flightdeck test [a-f0-9]{32}$/)
const home = join(dir, 'standalone'), source = join(home, 'release'), fixture = join(source, 'plugins', 'token-meter')
const config = join(home, 'config'), profile = join(config, 'opencode'), plugins = join(profile, 'plugins')
const project = join(home, 'project'), closed = join(home, 'client-exited')
const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: home, TMP: home, HOME: home,
  APPDATA: home, LOCALAPPDATA: home, USERPROFILE: home, RUNE_DIRS_ROOT: home, XDG_CONFIG_HOME: config,
  XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
  OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' }
const opts = { env, cwd: project, windowsHide: true, timeout: 50000, encoding: 'utf8' }
const bytes = readFileSync(zip), manifest = JSON.parse(readFileSync(index)), { version } = manifest
const asset = { name: `flightdeck-${version}-windows.zip`, state: 'uploaded', size: bytes.length,
  digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }
const release = { tag_name: 'v' + version, draft: false, prerelease: false, assets: [asset] }
mkdirSync(project, { recursive: true })
cpSync(pack, source, { recursive: true })
const js = join(fixture, 'updates.js'), ps = join(fixture, 'update.ps1')
writeFileSync(js, readFileSync(js, 'utf8') + `
async function fetch(url) {
  const data = url.endsWith('.zip') ? await readFile(${JSON.stringify(zip)}) : url.endsWith('.json') ?
    await readFile(${JSON.stringify(index)}) : ${JSON.stringify(JSON.stringify(release))}
  return { ok: true, url, headers: new Headers(), body: [Buffer.from(data)] }
}`)
writeFileSync(ps, readFileSync(ps, 'utf8').replace(/^function Busy .*$/m, `
$testEnd = [DateTime]::UtcNow.AddSeconds(55)
function Busy {
    if ([DateTime]::UtcNow -gt $testEnd) { throw 'Test timed out' }
    return !(Test-Path -LiteralPath (Join-Path $env:TEMP 'client-exited'))
}`))
const fixtureManifest = join(fixture, 'versions.json'), current = JSON.parse(readFileSync(fixtureManifest))
for (const name of ['updates.js', 'update.ps1']) {
  current.files['token-meter'][name] = createHash('sha256').update(readFileSync(join(fixture, name))).digest('hex')
}
writeFileSync(fixtureManifest, JSON.stringify(current))
const exec = promisify(execFile)
await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', join(source, 'Plugins.ps1'), 'Install'], opts)
writeFileSync(join(profile, 'opencode.json'), JSON.stringify({ update: 'disable', snapshots: false, automations: false }))
async function runCLI(...args) {
  const run = exec(cli, args, opts)
  run.child.stdin.end()
  const { stdout } = await run
  return stdout.trim()
}
async function api(...args) {
  return JSON.parse(await runCLI('api', ...args, '-H', 'x-opencode-directory:' + encodeURIComponent(project)))
}
const rpc = async name => (await api('post', '/api/rpc/token-meter/' + name, '--data', '{"input":{}}')).output
const port = String(52000 + Math.floor(Math.random() * 1000))
const registry = join(env.XDG_STATE_HOME, 'opencode', 'service.json')
const ours = async () => existsSync(registry) && await runCLI('service', 'status') === 'http://127.0.0.1:' + port
const lock = join(profile, '.flightdeck.lock')
await runCLI('service', 'set', 'port', port)
await runCLI('service', 'start')
try {
  assert.ok(await ours())
  await api('get', '/api/config')
  assert.equal((await api('get', '/api/location')).directory, project)
  await api('get', '/api/agent')
  const deadline = Date.now() + 15000
  let list
  do {
    list = (await api('get', '/api/plugin')).data.filter(x => x.id in manifest.plugins)
    if (list.some(x => x.state.error) || list.filter(x => x.state.status === 'active').length === 9) break
  } while (Date.now() < deadline)
  assert.equal(list.length, 9, 'The test service did not load the full pack')
  for (const plugin of list) assert.equal(plugin.state.status, 'active', plugin.state.error?.message ?? plugin.id)
  const state = await rpc('updates')
  assert.ok(state.available && state.rows.filter(row => row.managed).length === 9)
  assert.deepEqual(await rpc('schedule'), { queued: true })
  assert.ok((await rpc('updates')).queued)
  assert.ok(await ours())
  await runCLI('service', 'stop')
  assert.ok(existsSync(lock), 'update did not outlive the test CLI')
} finally {
  try { if (await ours()) await runCLI('service', 'stop') }
  finally { writeFileSync(closed, '') }
}
await new Promise((resolve, reject) => {
  const watcher = watch(profile, check)
  const timer = setTimeout(() => { watcher.close(); reject(Error('Standalone upgrade timed out')) }, 25000)
  function check() {
    if (existsSync(lock) || readdirSync(profile).some(name => name.startsWith('flightdeck-'))) return
    clearTimeout(timer); watcher.close(); resolve()
  }
  check()
})
for (const id of Object.keys(manifest.plugins)) {
  const marker = JSON.parse(readFileSync(join(plugins, id, '.opencode-plugin-pack')))
  assert.equal(marker.pack, version)
}
console.log('PASS: standalone OpenCode RPC scheduled the upgrade, all nine plugins updated after host exit')
