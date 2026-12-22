// The same "Autocompact at" choice for Codex (GPT): `model_context_window` in Codex's config.toml.
// Codex reads it when a chat starts, so a change applies to new GPT chats. The model's default and
// maximum come from Codex's own model cache (models_cache.json), so new models need no update here.

/** `percent`: the share of the window Codex lets a chat fill (`effective_context_window_percent`). */
export type CodexLimit = { auto: number; limit: number; percent: number }

/** Codex's default for `effective_context_window_percent`. */
export const CODEX_USABLE_PERCENT = 95

/** slug -> default window and the largest one Codex allows (`max_context_window`). */
export function codexLimits(json: unknown): Map<string, CodexLimit> {
  const out = new Map<string, CodexLimit>()
  const models = (json as { models?: unknown })?.models
  if (!Array.isArray(models)) return out
  for (const m of models as Record<string, unknown>[]) {
    const auto = m?.context_window
    if (typeof m?.slug !== 'string' || typeof auto !== 'number' || auto <= 0) continue
    const max = typeof m.max_context_window === 'number' && m.max_context_window >= auto ? m.max_context_window : auto
    const p = m.effective_context_window_percent
    const percent = typeof p === 'number' && p > 0 && p <= 100 ? p : CODEX_USABLE_PERCENT
    out.set(m.slug, { auto, limit: max, percent })
  }
  return out
}

/** Tokens in context at which Codex compacts a chat. Codex reports the usable window, `percent`% of the
 * configured one, and compacts at 90% of the configured one, or earlier at
 * `model_auto_compact_token_limit` (openai/codex, ModelInfo::auto_compact_token_limit). */
export function codexCompactAt(reported: number, percent = CODEX_USABLE_PERCENT, configLimit: number | null = null): number {
  const window = Math.round((reported * 100) / percent)
  const at = Math.floor((window * 9) / 10)
  return configLimit && configLimit > 0 ? Math.min(at, configLimit) : at
}

type TopLevel = {
  /** key -> where its line starts and ends in the text. */
  keys: Map<string, { start: number; end: number }>
  /** Where the first [table] starts, or the end of the text. */
  end: number
}

/** The top-level keys of a config.toml: the same names inside a [profile] table, a list or a long
 * string are something else. */
function topLevel(text: string): TopLevel {
  const keys: TopLevel['keys'] = new Map()
  let depth = 0
  let long = '' // the open """ or '''
  for (let start = 0, end = 0; start < text.length; start = end) {
    end = text.indexOf('\n', start) + 1 || text.length
    const line = text.slice(start, end)
    if (!long && depth === 0) {
      if (/^[ \t]*\[/.test(line)) return { keys, end: start }
      const key = line.match(/^[ \t]*(["']?)([\w-]+)\1[ \t]*=/)?.[2]
      if (key) keys.set(key, { start, end })
    }
    for (let i = 0; i < line.length; i++) {
      if (long) {
        const close = line.indexOf(long, i)
        if (close < 0) break
        i = close + 2
        long = ''
        continue
      }
      const c = line[i]
      if (c === '#') break
      if (c === '[' || c === '{') depth++
      else if (c === ']' || c === '}') depth--
      else if (c === '"' || c === "'") {
        if (line.startsWith(c.repeat(3), i)) {
          long = c.repeat(3)
          i += 2
          continue
        }
        for (i++; i < line.length && line[i] !== c; i++) if (c === '"' && line[i] === '\\') i++
      }
    }
  }
  return { keys, end: text.length }
}

/** A whole number set at the top level of config.toml, or null. */
function topNumber(text: string | null, key: string): number | null {
  const at = text ? topLevel(text).keys.get(key) : undefined
  const n = Number(at && text?.slice(at.start, at.end).match(/=[ \t]*([0-9_]+)[ \t]*(?:#.*)?\r?\n?$/)?.[1].replace(/_/g, ''))
  return n > 0 ? n : null
}

/** `model_auto_compact_token_limit` from config.toml, or null. */
export const codexCompactLimit = (text: string | null): number | null => topNumber(text, 'model_auto_compact_token_limit')

/** The window set in config.toml, or "auto" when the line is absent. */
export const codexChosen = (text: string | null): number | 'auto' => topNumber(text, 'model_context_window') ?? 'auto'

/** config.toml with model_context_window set ("auto" removes the line). A new line goes with the
 * top-level keys, before the first [table], where TOML needs it. Nothing else changes. */
export function withCodexWindow(text: string | null, value: number | 'auto'): string {
  const t = text ?? ''
  const nl = t.includes('\r\n') ? '\r\n' : '\n'
  const { keys, end } = topLevel(t)
  const old = keys.get('model_context_window')
  if (value === 'auto') return old ? t.slice(0, old.start) + t.slice(old.end) : t
  const line = `model_context_window = ${value}`
  if (old) return t.slice(0, old.start) + line + (t.slice(old.start, old.end).match(/\r?\n$/)?.[0] ?? '') + t.slice(old.end)
  // After the model's own line when it is there, else after the other top-level keys.
  const at = keys.get('model')?.end ?? end
  return t.slice(0, at) + (at > 0 && t[at - 1] !== '\n' ? nl : '') + line + nl + t.slice(at)
}
