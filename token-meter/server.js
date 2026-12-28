import { check, schedule } from './updates.js'
import { priceRows } from './pricing.js'

const method = { input: { type: 'object', properties: {}, additionalProperties: false }, output: { type: 'object', additionalProperties: true } }
const definition = { id: 'token-meter', methods: { prices: method, updates: method, schedule: method }, events: {} }

export default {
  id: 'token-meter',
  async setup(ctx) {
    const rpc = await ctx.rpc.register(definition, {
      async prices() {
        const { data } = await ctx.model.list({}, { signal: AbortSignal.timeout(6000) })
        return { rows: await priceRows(data) }
      },
      updates: () => check(),
      schedule: () => schedule(),
    })
    return () => rpc.dispose()
  },
}
