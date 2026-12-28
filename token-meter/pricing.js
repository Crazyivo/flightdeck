import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Only known families can fall back across providers. Never strip suffixes
// (e.g. :free, -preview, -mini) or guess a nearby version from a display name.
const families = [
  [/^(?:gpt-|o[134](?:-|$)|codex-)/, 'openai'], [/^claude-/, 'anthropic'],
  [/^(?:gemini-|gemma-)/, 'google'], [/^deepseek-/, 'deepseek'], [/^grok-/, 'xai', 'x-ai'],
  [/^glm-/, 'zai', 'zhipuai', 'z-ai'], [/^kimi-/, 'moonshotai'], [/^minimax-/, 'minimax'],
  [/^qwen/, 'alibaba', 'qwen'], [/^(?:mistral|ministral|magistral|codestral|devstral)-/, 'mistral', 'mistralai'],
  [/^command-/, 'cohere'], [/^llama-/, 'meta', 'meta-llama'], [/^mimo-/, 'xiaomi'],
]
const valid = n => Number.isFinite(n) && n >= 0 && n < 1e7
function fields(cost, publicRate) {
  if (!cost) return
  const { input, output, reasoning } = cost
  const read = publicRate ? cost.cache_read : cost.cache?.read
  const write = publicRate ? cost.cache_write : cost.cache?.write
  if (![input, output].every(valid) || [read, write, reasoning].some(n => n !== undefined && !valid(n))) return
  if (!publicRate && (read === undefined || write === undefined)) return
  const rate = { input, output, read: read ?? input, write: write ?? input }
  if (read === undefined || write === undefined) rate.cacheFallback = true
  if (reasoning !== undefined && reasoning !== output) rate.reasoning = reasoning
  return rate
}

function tariff(base, tiers, publicRate = false) {
  const rate = fields(base, publicRate)
  if (!rate || !Array.isArray(tiers) || tiers.length > 32) return
  const levels = []
  for (const item of tiers) {
    const tier = item?.tier, next = fields(item, publicRate)
    if (!next || tier?.type !== 'context' || !Number.isSafeInteger(tier.size) || tier.size <= 0 || levels.some(x => x.over === tier.size)) return
    levels.push({ over: tier.size, ...next })
  }
  if (levels.length) rate.tiers = levels.sort((a, b) => a.over - b.over)
  return rate
}

const key = (provider, id) => provider.toLowerCase() + '/' + id.toLowerCase()
export function indexCatalog(data) {
  const index = new Map()
  for (const [provider, group] of Object.entries(data)) {
    if (!/^[a-z0-9_.-]{1,80}$/i.test(provider)) continue
    const aliases = new Map()
    for (const [id, model] of Object.entries(group?.models ?? {})) {
      const cost = model?.cost
      if (!cost || !cost.input && !cost.output || /:(?:free|tee|nitro|online)$/i.test(id)) continue
      const tiers = cost.tiers ?? (cost.context_over_200k ? [{ ...cost.context_over_200k, tier: { type: 'context', size: 200000 } }] : [])
      const rate = tariff(cost, tiers, true)
      if (!rate) continue
      rate.source = provider
      index.set(key(provider, id), rate)
      const canonical = model.canonical_model_id
      if (typeof canonical !== 'string' || !canonical.includes('/')) continue
      const name = key(provider, canonical)
      const previous = aliases.get(name)
      // Multiple routes for one canonical model can have different prices.
      aliases.set(name, previous === undefined || JSON.stringify(previous) === JSON.stringify(rate) ? rate : null)
    }
    for (const [name, rate] of aliases) if (rate && !index.has(name)) index.set(name, rate)
  }
  return index
}

const local = /^(?:ollama|lmstudio|llamacpp|local)(?:-|$)/i
function lookup(index, provider, id) {
  const name = id.toLowerCase()
  const exact = index.get(key(provider, name))
  if (exact) return exact
  const parts = name.split('/'), leaf = parts.at(-1)
  const family = families.find(([pattern]) => pattern.test(leaf))
  if (!family || parts.length > 2 || parts.length === 2 && !family.includes(parts[0])) return
  const [, lab, ...other] = family
  const normalized = leaf.replace(/^(claude-[a-z]+-\d+)\.(\d+)(?=-|$)/, '$1-$2')
  for (const source of [lab, 'opencode', 'openrouter', 'vercel']) {
    const direct = index.get(key(source, normalized))
    if (direct) return direct
    for (const prefix of [lab, ...other]) {
      const match = index.get(key(source, prefix + '/' + normalized))
      if (match) return match
    }
  }
}

const day = 86400000, limit = 24 * 1024 * 1024
async function download() {
  // A single public URL; model IDs, providers, headers and chats stay local.
  const response = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(8000), redirect: 'error' })
  if (!response.ok || Number(response.headers.get('content-length')) > limit) throw Error('Catalog unavailable')
  const chunks = []
  let size = 0
  for await (const part of response.body) {
    size += part.length
    if (size > limit) throw Error('Catalog too large')
    chunks.push(part)
  }
  return indexCatalog(JSON.parse(Buffer.concat(chunks).toString()))
}

export function catalogReader(env = process.env, fetchIndex = download) {
  const file = join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'opencode', 'models.json')
  let pending, saved, expires = 0
  async function refresh() {
    let modified = 0
    try {
      const info = await lstat(file)
      if (info.isFile() && info.size <= limit) {
        const local = indexCatalog(JSON.parse(await readFile(file, 'utf8')))
        if (local.size) {
          modified = Math.min(info.mtimeMs, Date.now())
          if (!saved || modified > Date.now() - day) saved = local
        }
      }
    } catch { /* OpenCode may have no local catalog yet. */ }
    if (!env.OPENCODE_DISABLE_MODELS_FETCH && !env.OPENCODE_MODELS_URL && !env.OPENCODE_MODELS_PATH && Date.now() - modified >= day) {
      try {
        const fresh = await fetchIndex()
        if (fresh.size) { saved = fresh; modified = Date.now() }
      } catch { /* Keep the last usable prices when offline. */ }
    }
    expires = Math.max(modified + day, Date.now() + 3600000)
    return saved ?? new Map()
  }
  return () => {
    if (Date.now() < expires) return saved ?? new Map()
    return pending ??= refresh().finally(() => { pending = undefined })
  }
}

const readCatalog = catalogReader()
export async function priceRows(models, read = readCatalog) {
  const rows = [], missing = []
  for (const { providerID, id, modelID, cost } of models) {
    if (!providerID || !id) continue
    const model = { providerID, id }
    if (!cost?.length) {
      const name = modelID || id
      if (!local.test(providerID) && ![id, name].some(s => /(?:^|[-/:])free$/i.test(s))) missing.push({ model, name })
      continue
    }
    const base = cost.filter(c => c && !c.tier)
    const rate = base.length === 1 && tariff(base[0], cost.filter(c => c?.tier))
    if (!rate) continue
    // Only accept a zero tariff from explicitly free OpenCode/OpenRouter routes.
    if (!rate.input && !rate.output && !(providerID === 'opencode' || providerID === 'openrouter' && (id.endsWith(':free') || id === 'openrouter/free'))) continue
    rows.push({ model, rate })
  }
  if (missing.length) {
    const index = await read()
    for (const { model, name } of missing) {
      const rate = lookup(index, model.providerID, name)
      if (rate) rows.push({ model, rate })
    }
  }
  return rows
}
