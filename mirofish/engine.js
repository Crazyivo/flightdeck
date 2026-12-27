import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The server operator can opt into an external OASIS environment. Do not
// discover executables from the current workspace or from a chat message.
const backend = process.env.MIROFISH_BACKEND
const python = backend && isAbsolute(backend) && join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const script = fileURLToPath(new URL('./opencode_review.py', import.meta.url))

export function installed() {
  return !backend || !!python && existsSync(python) && existsSync(script) && existsSync(join(backend, 'app', 'services', '__init__.py'))
}

// Model responses already specify all posts and replies. Reproduce the
// single-round thread order without claiming to have run OASIS.
export function localFeed(people) {
  const threads = new Map()
  for (const p of people) if (!p.reply) threads.set(p.id, { post: p, replies: [] })
  for (const p of people) {
    if (!p.reply) continue
    const thread = threads.get(p.reply)
    if (!thread) throw Error('Missing parent post')
    thread.replies.push({ ...p, replies: 0 })
  }
  const ordered = [...threads.values()].sort((a, b) => b.replies.length - a.replies.length || a.post.id - b.post.id)
  const rows = ordered.flatMap(({ post, replies }) => [{ ...post, replies: replies.length }, ...replies])
  if (rows.length !== people.length) throw Error('Invalid thread count')
  return { engine: 'MiroFish / JS', people: rows }
}

export async function simulate({ people }, signal) {
  signal.throwIfAborted()
  if (!backend) return localFeed(people)
  if (!installed()) throw Error('Invalid MIROFISH_BACKEND')
  const cwd = await mkdtemp(join(tmpdir(), 'mirofish-'))
  try {
    // Use stdin only. No model credentials, prompt, or project paths in argv.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMDRIVE|COMSPEC|PROGRAMDATA)$/i.test(k)))
    const output = await new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', '-X', 'utf8', script, backend], {
        cwd, env, signal, windowsHide: true, timeout: 180_000, maxBuffer: 12 * 1024 * 1024, encoding: 'utf8',
      }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin.on('error', () => {}) // A failed launch is reported by execFile.
      child.stdin.end(JSON.stringify(people))
    })
    const result = JSON.parse(output)
    const ids = new Set(people.map(p => p.id))
    if (result.engine !== 'MiroFish / OASIS' || result.people.length !== people.length ||
        !result.people.every(p => ids.delete(p.id))) throw Error('Incomplete MiroFish feed')
    return result
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5 }) }
}
