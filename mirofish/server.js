import path from 'node:path'
import { BATCH, MAX, createReview, runReview, snapshot } from './review.js'
import { installed, simulate } from './engine.js'
import { chatResult, connectChat } from './chat.js'

const str = { type: 'string', minLength: 1, maxLength: 256 }
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const method = input => ({ input, output: { type: 'object', additionalProperties: true } })
const target = { sessionID: str }
const job = { ...target, jobID: str }
const definition = {
  id: 'mirofish', methods: {
    usage: method(object({})),
    state: method(object({ ...target, page: { type: 'integer', minimum: 0 },
      filter: { type: 'string', enum: ['all', 'yes', 'maybe', 'no'] } }, ['sessionID'])),
    start: method(object({ ...target, idea: { ...str, maxLength: 12000 }, count: { type: 'integer', minimum: BATCH, maximum: MAX },
      model: object({ providerID: str, id: str, variant: str }, ['providerID', 'id']), previous: { type: 'string' } })),
    stop: method(object(job)), resume: method(object(job)), clear: method(object(job)),
  }, events: { changed: { schema: object(target) }, open: { schema: object(target) } },
}
const normalize = dir => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir)

export default {
  id: 'mirofish',
  async setup(ctx) {
    const directory = normalize(ctx.location.directory)
    const running = new Map(), serial = new Map(), unsaved = new Map(), lifetime = new AbortController()
    const key = id => `review:${directory}:${id}`
    const usage = new Map()
    async function generate(req, opts) {
      const result = await ctx.experimental.generate.text(req, opts)
      const { providerID, id } = req.model, key = JSON.stringify([providerID, id])
      const row = usage.get(key) ?? { model: { providerID, id }, input: 0, output: 0, calls: 0 }
      row.input += req.prompt.length; row.output += result.text.length; row.calls++
      usage.set(key, row)
      return result
    }
    // Only requests concerning the same chat share a transaction. No model call
    // holds this lock, so the panel can interrupt an active review immediately.
    function transact(id, fn) {
      const next = (serial.get(id) || Promise.resolve()).catch(() => {}).then(fn)
      serial.set(id, next)
      const clear = () => { if (serial.get(id) === next) serial.delete(id) }
      next.then(clear, clear)
      return next
    }
    function notify(sessionID) {
      if (!lifetime.signal.aborted) void rpc.events.emit('changed', { sessionID }).catch(() => {})
    }
    function launch(id, review, fromChat = false) {
      const control = new AbortController()
      const run = { control, review, fromChat }
      running.set(id, run)
      unsaved.delete(id)
      run.promise = runReview(review, {
        signal: control.signal, generate, simulate,
        changed: () => notify(id),
      }).catch(() => {
        review.stage = 'failed'; review.active = 0; review.error = 'Проверка прервана. Можно продолжить со следующей группы.'
      }).then(() => transact(id, async () => {
        if (running.get(id) !== run) return
        try { await ctx.storage.set(key(id), JSON.parse(JSON.stringify(review))) }
        catch { unsaved.set(id, review) }
        running.delete(id)
        notify(id)
      }))
      return run
    }
    async function local(id) {
      const session = await ctx.session.get({ sessionID: id })
      return session?.id === id && !session.parentID && !session.metadata?.swarmOwner && !session.time?.archived &&
        session.location?.directory && normalize(session.location.directory) === directory
    }
    const unavailable = 'Проверь MIROFISH_BACKEND и окружение Python или убери переменную для встроенной ленты.'
    const busy = 'Дождись завершения текущей проверки.'
    const handler = op => async input => {
      if (op === 'usage') return { rows: Array.from(usage.values()) }
      const id = input.sessionID
      if (!await local(id)) throw Error('Открой основной чат текущей папки.')
      return transact(id, async () => {
        lifetime.signal.throwIfAborted()
        const current = running.get(id)
        let review = current?.review ?? unsaved.get(id) ?? await ctx.storage.get(key(id))
        function respond(message = '') {
          return { sessionID: id, review: review ? snapshot(review, input) : null,
            message: message || (unsaved.has(id) ? 'Не удалось сохранить результат. Скопируй нужные мнения до закрытия OpenCode.' : '') }
        }
        if (op === 'state') return respond()
        if ((review?.id ?? '') !== (input.previous ?? input.jobID)) return respond('Проверка уже изменилась. Обновил данные.')
        if (op === 'stop') { current?.control.abort(); return respond() }
        if (current) return respond(busy)
        if (op === 'clear') {
          await ctx.storage.remove(key(id)); unsaved.delete(id); review = null; notify(id); return respond()
        }
        if (!installed()) return respond(unavailable)
        if (op === 'resume') {
          if (!review || !['failed', 'stopped'].includes(review.stage)) return respond()
        } else {
          try { review = createReview(input) } catch (error) { return respond(error.message) }
        }
        launch(id, review)
        return respond()
      })
    }
    const rpc = await ctx.rpc.register(definition, Object.fromEntries(Object.keys(definition.methods).map(op => [op, handler(op)])))
    await connectChat(ctx, async (id, input) => {
      const run = await transact(id, async () => {
        if (!await local(id)) return { error: 'Открой основной чат текущей папки.' }
        lifetime.signal.throwIfAborted()
        if (running.has(id)) return { error: busy }
        if (!installed()) return { error: unavailable }
        return launch(id, createReview(input), true)
      })
      if (run.error) return run
      void rpc.events.emit('open', { sessionID: id }).catch(() => {})
      await run.promise
      return chatResult(run.review)
    })
    const types = ['session.deleted', 'session.archived', 'session.moved', 'session.execution.interrupted', 'session.execution.failed']
    const events = (async () => {
      for await (const { type, data: { sessionID: id } } of ctx.event.subscribe({ types, signal: lifetime.signal })) {
        await transact(id, async () => {
          const run = running.get(id)
          if (type.startsWith('session.execution.') && !run?.fromChat) return
          run?.control.abort()
          if (type !== 'session.deleted') return
          running.delete(id); unsaved.delete(id)
          await ctx.storage.remove(key(id))
        }).catch(() => {})
      }
    })().catch(() => {})
    return async () => {
      lifetime.abort()
      for (const run of running.values()) run.control.abort()
      await Promise.allSettled([events, ...Array.from(running.values(), run => run.promise)])
      await rpc.dispose()
    }
  },
}
