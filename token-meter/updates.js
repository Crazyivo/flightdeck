import { readFile, lstat, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { watch } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const repo = 'Crazyivo/flightdeck', current = '0.12.1'
const ids = ['accelerator', 'autopilot', 'swarm', 'mission-control', 'token-meter', 'cortex', 'injector', 'vector', 'mirofish']
const semver = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/
const valid = v => typeof v === 'string' && semver.test(v)
export function newer(a, b) {
  if (!valid(a) || !valid(b)) return false
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) > 0
}

export function release(data) {
  const version = data.tag_name?.slice(1)
  if (data.draft !== false || data.prerelease !== false || !valid(version) || data.tag_name !== `v${version}`) throw Error('Invalid stable release')
  const name = `flightdeck-${version}-windows.zip`
  const asset = data.assets?.find(x => x.name === name && x.state === 'uploaded')
  if (!asset || !/^sha256:[a-f0-9]{64}$/.test(asset.digest) || !Number.isSafeInteger(asset.size) || !(asset.size > 0 && asset.size <= 12_000_000)) throw Error('Missing release digest')
  return { version, size: asset.size, hash: asset.digest.slice(7), url: `https://github.com/${repo}/releases/download/v${version}/${name}` }
}

export function compare(installed, manifest, version) {
  if (manifest.version !== version || !valid(version) || ids.some(id => !valid(manifest.plugins?.[id]))) throw Error('Invalid version list')
  return ids.map(id => {
    const item = installed[id], latest = manifest.plugins[id]
    return { id, version: item?.version ?? '', managed: !!item?.managed, latest, outdated: newer(latest, item?.version) }
  })
}

async function download(url, limit) {
  const response = await fetch(url, { signal: AbortSignal.timeout(25000), headers: { 'user-agent': 'FlightDeck-Updater' } })
  if (!response.ok || !response.url.startsWith('https://') || Number(response.headers.get('content-length')) > limit) throw Error('Unavailable release')
  const parts = []
  let size = 0
  for await (const part of response.body) {
    size += part.length
    if (size > limit) throw Error('Oversized download')
    parts.push(part)
  }
  return Buffer.concat(parts)
}
const json = async url => JSON.parse((await download(url, 250000)).toString())
async function inventory() {
  const root = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'plugins')
  if (process.platform !== 'win32' || join(root, 'token-meter').toLowerCase() !== here.toLowerCase()) return {}
  const installed = {}
  for (const id of ids) {
    try {
      const folder = join(root, id), file = join(folder, ['mission-control', 'token-meter'].includes(id) ? '' : 'gui', 'plugin.toml')
      if (!(await lstat(folder)).isDirectory() || !(await lstat(dirname(file))).isDirectory() || !(await lstat(file)).isFile()) continue
      const version = /^version = "([0-9.]+)"/m.exec(await readFile(file, 'utf8'))?.[1]
      if (!valid(version)) continue
      installed[id] = { version, managed: false }
      const marker = join(folder, '.opencode-plugin-pack')
      if ((await lstat(marker)).isFile()) {
        const index = JSON.parse(await readFile(marker, 'utf8'))
        installed[id].managed = index.pack === current && index.id === id
      }
    } catch { /* Missing, legacy and standalone copies are never adopted. */ }
  }
  return installed
}

let lookup, staging
async function pending() {
  const lock = join(dirname(dirname(here)), '.flightdeck.lock')
  return lstat(lock).then(() => true, err => err.code !== 'ENOENT')
}
async function inspect() {
  const installed = await inventory()
  if (!installed['token-meter']?.managed) return { current, supported: false, rows: [] }
  const bundled = JSON.parse(await readFile(join(here, 'versions.json'), 'utf8'))
  try {
    const latest = release(await json(`https://api.github.com/repos/${repo}/releases/latest`))
    const available = newer(latest.version, current)
    const manifest = available ? await json(`https://raw.githubusercontent.com/${repo}/v${latest.version}/versions.json`) : bundled
    const rows = compare(installed, manifest, available ? latest.version : current)
    const safe = rows.every(row => !row.managed || !newer(row.version, row.latest))
    return { current, supported: true, version: latest.version, available, rows, safe, latest }
  } catch {
    // Offline, the bundled inventory can still identify old standalone copies.
    return { current, supported: true, offline: true, available: false, safe: false, rows: compare(installed, bundled, current) }
  }
}
export async function check() {
  lookup ??= inspect().finally(() => { lookup = undefined })
  const { latest, ...state } = await lookup
  return { ...state, queued: state.supported && await pending() }
}
export function verify(bytes, asset) {
  if (bytes.length !== asset.size || createHash('sha256').update(bytes).digest('hex') !== asset.hash) throw Error('Release hash mismatch')
}
async function prepare() {
  const { latest, safe, available } = await inspect()
  if (!available || !safe || await pending()) throw Error('Update unavailable')
  const helper = join(here, 'update.ps1')
  const marker = JSON.parse(await readFile(join(here, '.opencode-plugin-pack'), 'utf8'))
  if (!(await lstat(helper)).isFile() || createHash('sha256').update(await readFile(helper)).digest('hex') !==
    marker.files['update.ps1']?.toLowerCase()) throw Error('Changed local updater')
  const bytes = await download(latest.url, latest.size)
  verify(bytes, latest)
  const stage = await mkdtemp(join(tmpdir(), 'flightdeck-'))
  try {
    const zip = join(stage, 'release.zip')
    await writeFile(zip, bytes, { flag: 'wx' })
    const system = join(process.env.SystemRoot, 'System32')
    const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // A normal child dies with Node's Windows job. PowerShell 5.1 itself can
    // exit before running a script when detached, so detach a waiting cmd and
    // let it launch PowerShell normally. Keep the command fixed: paths are
    // quoted environment values, with autorun and delayed expansion off.
    const command = '""%FD_PS%" -NoProfile -NonInteractive -WindowStyle Hidden -File "%FD_SCRIPT%" "%FD_ZIP%" "%FD_HASH%" "%FD_VERSION%""'
    if ([powershell, helper, zip].some(path => /["\r\n]/.test(path))) throw Error('Invalid update path')
    await new Promise((ok, fail) => {
      let child, timer, settled = false
      const watcher = watch(stage, (_, file) => {
        if (file === 'ready') finish()
      })
      function finish(error) {
        if (settled) return
        settled = true
        watcher.close(); clearTimeout(timer)
        child?.unref()
        if (error) fail(error)
        else ok()
      }
      watcher.once('error', finish)
      try {
        child = spawn(join(system, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', command], {
          cwd: tmpdir(), detached: true, windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore',
          env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(), USERPROFILE: homedir(),
            FD_PS: powershell, FD_SCRIPT: helper, FD_ZIP: zip, FD_HASH: latest.hash, FD_VERSION: latest.version },
        })
        child.once('error', finish)
        child.once('exit', () => finish(Error('Updater declined')))
        timer = setTimeout(() => { child.kill(); finish(Error('Updater timeout')) }, 30000)
      } catch (error) { finish(error) }
    })
    return { queued: true }
  } catch (error) { await rm(stage, { recursive: true, force: true }).catch(() => {}); throw error }
}
export function schedule() {
  staging ??= prepare().finally(() => { staging = undefined })
  return staging
}
