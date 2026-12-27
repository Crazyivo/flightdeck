import type { Plugin } from '@opencode/plugin'
import { z } from 'zod'
import { providers, topics } from '../gui/types.ts'
import { Vector } from './engine.ts'
import { definitions, invoke, toolNames } from './tools.ts'
import { InputError } from './route.ts'

const select = z.strictObject({ id: z.string().max(64).optional() })
const submit = definitions.vector_search.schema.extend({ topic: z.enum(topics), deep: z.boolean(), refresh: z.boolean() })
const toggle = z.strictObject({ source: z.enum(providers), enabled: z.boolean() })
const cancel = z.strictObject({ id: z.string().max(64) })
const method = (schema: z.ZodObject) => ({ input: schema, output: { type: 'object' as const, additionalProperties: true } })
const rpcSpec = {
  id: 'vector', methods: { state: method(select), submit: method(submit), toggle: method(toggle), stop: method(cancel), clear: method(z.strictObject({})) },
  events: { changed: { schema: { type: 'object' as const, properties: { revision: { type: 'integer' as const } }, required: ['revision'] } } },
}

// Store only disabled source identifiers. History and results live for one location's server lifetime.
const plugin: Plugin.Plugin = {
  id: 'vector',
  async setup(ctx) {
    const key = 'disabled:' + JSON.stringify([ctx.location.workspaceID, ctx.location.directory])
    const saved = await ctx.storage.get(key)
    const disabled = providers.filter(id => Array.isArray(saved) && saved.includes(id))
    let notify = (_revision: number) => {}, saving = false
    const engine = new Vector({ disabled, onChange: revision => notify(revision) })
    const rpc = await ctx.rpc.register(rpcSpec, {
      async state(input) { return engine.snapshot(select.parse(input).id) },
      async submit(input, { signal }) {
        const { deep, ...query } = submit.parse(input)
        try {
          if (saving) throw new InputError('Сохраняю настройки. Повтори через секунду.')
          const report = await engine.run(query, deep ? 'research' : 'search', 'panel', signal)
          return { id: report.id }
        } catch (e) { return { error: e instanceof InputError ? e.message : 'Не удалось завершить поиск.' } }
      },
      async stop(input) { engine.stop(cancel.parse(input).id); return {} },
      async clear() {
        try { engine.clear(); return {} } catch { return { error: 'Дождись завершения активных запросов.' } }
      },
      async toggle(input) {
        const { source, enabled } = toggle.parse(input)
        if (saving) return { error: 'Настройки уже сохраняются.' }
        saving = true
        try {
          const before = engine.status().sources.find(s => s.id === source)!
          engine.setEnabled(source, enabled)
          // Preserve an explicit opt-out while an optional provider is unconfigured.
          const next = engine.status().sources.filter(s => s.available ? !s.enabled : disabled.includes(s.id))
          try { await ctx.storage.set(key, next.map(s => s.id)) }
          catch { engine.setEnabled(source, before.enabled); return { error: 'Сохранить выбор не удалось.' } }
          return {}
        } catch (e) { return { error: e instanceof InputError ? e.message : 'Проверь настройки источников.' } }
        finally { saving = false }
      },
    })
    notify = revision => { void rpc.events.emit('changed', { revision }).catch(() => {}) }
    // The user can also select Vector as a web search provider. Preserve the host's default.
    await ctx.websearch.transform(editor => editor.add({
      id: 'flightdeck-vector', name: 'FlightDeck Vector',
      async execute({ query }, { signal }) {
        if (saving) throw new InputError('Сохраняются настройки Vector.')
        const report = await engine.run({ query }, 'search', 'chat', signal)
        if (report.phase === 'error') throw new Error('Источники Vector недоступны.')
        if (report.phase === 'stopped') throw new Error('Поиск Vector остановлен.')
        return report.hits.map(({ title, url, snippet, detail }) => ({
          url, title, content: detail && detail !== snippet ? [detail, snippet].filter(Boolean).join(' — ') : snippet, time: {},
        }))
      },
    }))
    await ctx.tool.transform(editor => {
      for (const name of toolNames) {
        if (editor.get(name)) continue
        const def = definitions[name]
        editor.add({ name, description: def.description, input: def.schema, options: { codemode: false },
          async execute(args, context) {
            if (saving) throw new InputError('Сохраняются настройки Vector.')
            const output = await invoke(engine, name, args, 'chat', context.signal)
            return { content: JSON.stringify(output) }
          },
        })
      }
    })
    return () => engine.close()
  },
}
export default plugin
