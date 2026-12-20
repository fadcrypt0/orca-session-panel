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

/** `model_auto_compact_token_limit` from config.toml, or null. */
export function codexCompactLimit(text: string | null): number | null {
  const m = text?.match(/^[ \t]*model_auto_compact_token_limit[ \t]*=[ \t]*([0-9_]+)[ \t]*(?:#.*)?$/m)
  const n = m ? Number(m[1].replace(/_/g, '')) : NaN
  return n > 0 ? n : null
}

const LINE = /^[ \t]*model_context_window[ \t]*=[ \t]*([0-9_]+)[ \t]*(?:#.*)?$/m

/** The window set in config.toml, or "auto" when the line is absent. */
export function codexChosen(text: string | null): number | 'auto' {
  const m = text?.match(LINE)
  return m ? Number(m[1].replace(/_/g, '')) : 'auto'
}

/** config.toml with model_context_window set ("auto" removes the line). A new line goes with the
 * top-level keys, before the first [table], where TOML needs it. Nothing else changes. */
export function withCodexWindow(text: string | null, value: number | 'auto'): string {
  let t = text ?? ''
  const nl = t.includes('\r\n') ? '\r\n' : '\n'
  if (LINE.test(t)) {
    if (value === 'auto') return t.replace(new RegExp(LINE.source + '(?:\\r?\\n)?', 'm'), '')
    return t.replace(LINE, `model_context_window = ${value}`)
  }
  if (value === 'auto') return t
  const line = `model_context_window = ${value}${nl}`
  const model = t.match(/^[ \t]*model[ \t]*=.*(?:\r?\n|$)/m)
  const table = t.search(/^[ \t]*\[/m)
  if (model && model.index !== undefined && (table < 0 || model.index < table)) {
    const at = model.index + model[0].length
    const lead = model[0].endsWith('\n') ? '' : nl
    return t.slice(0, at) + lead + line + t.slice(at)
  }
  if (table >= 0) return t.slice(0, table) + line + t.slice(table)
  if (t && !t.endsWith('\n')) t += nl
  return t + line
}
