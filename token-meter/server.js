import { check, schedule } from './updates.js'

const method = { input: { type: 'object', properties: {}, additionalProperties: false }, output: { type: 'object', additionalProperties: true } }
const definition = { id: 'token-meter', methods: { prices: method, updates: method, schedule: method }, events: {} }

export default {
  id: 'token-meter',
  async setup(ctx) {
    const rpc = await ctx.rpc.register(definition, {
      async prices() {
        const { data } = await ctx.model.list({}, { signal: AbortSignal.timeout(6000) })
        // Never forward model headers, provider settings or credentials. A single
        // per-million rate cannot represent context tiers; use server costs there.
        return { rows: data.flatMap(({ providerID, id, cost }) => {
          if (cost?.length !== 1 || cost[0].tier) return []
          const { input, output, cache } = cost[0], read = cache?.read, write = cache?.write
          if (![input, output, read, write].every(n => Number.isFinite(n) && n >= 0) || !input && !output) return []
          return [{ model: { providerID, id }, rate: { input, output, read, write } }]
        }) }
      },
      updates: () => check(),
      schedule: () => schedule(),
    })
    return () => rpc.dispose()
  },
}
