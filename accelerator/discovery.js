import path from 'node:path'
import { visible } from './project.js'

// Keep the coordinator's successful reads local to this turn. A match tells us
// that a suggested file was opened, not whether the suggestion saved any time.
export class Discovery {
  #opened = new Set()
  #offered = new Set()
  #matches = 0
  #searches = 0
  #first
  #final

  constructor(directory, started) {
    this.directory = directory
    this.started = started
  }

  relative(file) {
    if (typeof file !== 'string' || !file || file.length > 4096) return
    const relative = path.relative(this.directory, path.resolve(this.directory, file)).split(path.sep).join('/')
    if (visible(relative)) return relative
  }

  key(file) {
    const relative = this.relative(file)
    return process.platform === 'win32' ? relative?.toLowerCase() : relative
  }

  has(file) { return this.#opened.has(this.key(file)) }

  offer(files) {
    if (this.#final) return
    for (const file of files) {
      const key = this.key(file)
      if (key && !this.#opened.has(key)) this.#offered.add(key)
    }
  }

  observe({ tool, status, input, result }, now) {
    if (this.#final) return
    if (tool === 'glob' || tool === 'grep') this.#searches++
    if (tool !== 'read' || status !== 'completed' || result?.isError || result?.error ||
        result?.metadata?.directory || result?.metadata?.type === 'directory') return
    const key = this.key(input?.path ?? input?.filePath ?? input?.file_path)
    if (!key || this.#opened.has(key) || this.#opened.size >= 5000) return
    this.#opened.add(key)
    this.#first ??= Math.max(0, now - this.started)
    if (this.#offered.has(key)) this.#matches++
  }

  // The panel keeps the last turn of up to 64 chats. Once a turn ends it
  // needs only the counts, not every path visited during that turn.
  close() {
    this.#final ??= this.snapshot()
    this.#opened.clear()
    this.#offered.clear()
  }

  snapshot() {
    if (this.#final) return { ...this.#final }
    return {
      reads: this.#opened.size, searches: this.#searches,
      hintCount: this.#offered.size, hintHits: this.#matches,
      ...(this.#first === undefined ? {} : { firstReadMs: this.#first }),
    }
  }
}
