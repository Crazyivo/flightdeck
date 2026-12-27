export const limit = 12000

// A rewrite must not inject a command or change which files the composer references.
const references = (s: string) => (s.match(/@(?:"[^"\n]+"|'[^'\n]+'|`[^`\n]+`|[^\s`"'<>]+)/g) ?? [])
  .map(ref => ref.replace(/[.,;:!?)}\]]+$/, "")).sort()

export function rewrite(raw: unknown, original: string): string | undefined {
  if (typeof raw !== "string" || raw.length > limit * 4) return
  try {
    const result = JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1"))
    if (typeof result?.prompt !== "string") return
    const text = result.prompt.trim()
    if (!text || text.length > limit * 2 || /^[!/]/.test(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffc]/.test(text)) return
    if (JSON.stringify(references(text)) !== JSON.stringify(references(original))) return
    return text
  } catch { return }
}
