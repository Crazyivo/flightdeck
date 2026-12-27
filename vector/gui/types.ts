export const providers = ['github', 'npm', 'mdn', 'stack', 'wiki', 'news', 'papers', 'commons', 'openverse', 'web', 'docs'] as const
export type Provider = typeof providers[number]
export const topics = ['auto', 'code', 'docs', 'design', 'science', 'news', 'general'] as const
export type Topic = typeof topics[number]
export type Hit = {
  title: string; url: string; snippet: string; source: Provider; also?: Provider[]
  detail?: string; excerpt?: string; readError?: string
}
export type Plan = {
  topic: Exclude<Topic, 'auto'> | 'page'; phrase: string; reason: string
  primary: Provider[]; fallback: Provider[]
}
export type Phase = 'running' | 'ok' | 'empty' | 'error' | 'stopped'
export type Step = {
  source: Provider; kind: 'search' | 'fallback' | 'read'; phase: Phase
  ms: number; count: number; cached?: boolean; fetchedAt?: string; error?: string
}
export type Entry = {
  id: string; query: string; time: number; origin: 'panel' | 'chat' | 'mcp'; phase: Phase
  mode: 'search' | 'research' | 'read'; ms: number; count: number; plan: Plan; steps: Step[]
  options: { topic: Topic; sources?: Provider[]; limit?: number }
}
export type Report = Entry & { hits: Hit[] }
export type Source = {
  id: Provider; title: string; description: string; enabled: boolean; available: boolean
  calls: number; success: number; cached: number; meanMs: number
}
export type Snapshot = {
  sources: Source[]; history: Entry[]; report?: Report; revision: number; cacheSize: number
}
