// The context window Claude Code itself reports (`/context`, the status line, Orca's chat):
// the auto-compact window. It comes from the person's settings, else Claude Code's "auto" rule
// over the model's limit from its model catalog. Reading the same files gives the same number
// instead of a guess per model name.

/** Claude Code's "auto" window on 1M models (its changelog: "near 400K on most current 1M models"). */
export const AUTO_ON_1M = 400_000
const ONE_MILLION = 1_000_000

/** Claude Code keeps this much of the window free and compacts when the rest is full: "On auto at
 * 400K, compaction runs at about 367K tokens", 1M runs to "about 967K" (its /context calls it the
 * "Autocompact buffer"). */
export const CLAUDE_COMPACT_BUFFER = 33_000

/** Tokens in context at which Claude Code compacts a chat with this window. */
export const claudeCompactAt = (window: number): number => Math.max(0, window - CLAUDE_COMPACT_BUFFER)

type Settings = { autoCompactWindow?: unknown; modelSettings?: Record<string, { autoCompactWindow?: unknown }>; env?: Record<string, unknown> }

export type ClaudeWindowSources = {
  /** ~/.claude/settings.json, then the chat folder's .claude/settings.json and settings.local.json. */
  settings: unknown[]
  /** Model limits from Claude Code's model catalog cache: id -> max input tokens. */
  limits: Map<string, number>
}

/** "400k", "1M", 400000 -> tokens; "auto" or anything else -> null. Like Claude Code, a bare 100 to
 * 1000 means thousands (`exact`: tokens, as in the environment variable) and anything smaller than
 * 100K counts as 100K. */
function parseWindow(v: unknown, exact = false): number | null {
  let n: number
  if (typeof v === 'number') n = v
  else if (typeof v === 'string') {
    const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/)
    if (!m) return null
    n = Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1_000 : m[2].toLowerCase() === 'm' ? 1_000_000 : 1)
  } else return null
  if (!Number.isFinite(n) || n <= 0) return null
  if (!exact && n >= 100 && n <= 1000) n *= 1_000
  return Math.max(MIN_WINDOW, Math.round(n))
}

const MIN_WINDOW = 100_000
const LEGACY_WINDOW = 200_000

/** "claude-opus-4-6" -> 4.6, "claude-sonnet-5" -> 5, unknown -> null. */
export function modelVersion(model: string): number | null {
  const m = baseModel(model).match(/^claude-[a-z]+-(\d+)(?:-(\d))?(?:-|$)/)
  return m ? Number(m[1]) + (m[2] ? Number(m[2]) / 10 : 0) : null
}

/** Claude Code gives a 1M model its full window by default ("native 1M") from the 4.7 generation
 * on; Opus 4.6 and Sonnet 4.6 run at 200K unless chosen with "[1m]" (its /context shows this). */
function isNative1M(model: string, catalogLimit: number): boolean {
  const v = modelVersion(model)
  return catalogLimit >= ONE_MILLION && (v === null || v > 4.6)
}

/** Model ids in settings and the catalog are canonical; transcripts may add a date or "[1m]". */
const baseModel = (model: string) => model.toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, '')
const matches = (key: string, model: string) => baseModel(key) === baseModel(model)

/** CLAUDE_CODE_AUTO_COMPACT_WINDOW from the settings files; Claude Code ignores an unusable value. */
function envWindow(files: unknown[]): number | null {
  let v: unknown
  for (const file of files) v = (file as Settings | null)?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? v
  return parseWindow(v, true)
}

/** The window the person chose: per model beats the file's general value, later files beat earlier. */
function chosenWindow(model: string, files: unknown[]): number | 'auto' | null {
  let chosen: number | 'auto' | null = null
  for (const file of files) {
    const s = file as Settings | null
    if (!s || typeof s !== 'object') continue
    const perModel = Object.entries(s.modelSettings ?? {}).find(([k]) => matches(k, model))?.[1]?.autoCompactWindow
    const value = perModel ?? s.autoCompactWindow
    if (value === undefined) continue
    chosen = value === 'auto' ? 'auto' : parseWindow(value) ?? chosen
  }
  return chosen
}

export type ClaudeWindowInfo = { window: number; compactAt: number }

/** The window Claude Code uses for this model and where it compacts, or null when the model is
 * unknown to the catalog and nothing is set (the caller then keeps its own fallback). `wide`: the
 * chat runs the "[1m]" variant (transcripts don't say; a context over 200K shows it).
 * Checked against Claude Code's /context: a chosen or reduced window keeps a 33K "Autocompact
 * buffer"; a model left on auto at its full size (Haiku 4.5, a 4.6 "[1m]") shows none. */
export function claudeWindowInfo(model: string | null, src: ClaudeWindowSources, wide = false): ClaudeWindowInfo | null {
  if (!model || model.startsWith('<')) return null
  const catalog = [...src.limits].find(([id]) => matches(id, model))?.[1] ?? null
  const chosen = envWindow(src.settings) ?? chosenWindow(model, src.settings)
  const native = catalog !== null && isNative1M(model, catalog)
  const limit = catalog === null ? null : catalog >= ONE_MILLION && !native && !wide && !model.endsWith('[1m]') ? LEGACY_WINDOW : catalog
  if (typeof chosen === 'number') {
    const window = limit ? Math.min(chosen, limit) : chosen
    return { window, compactAt: claudeCompactAt(window) }
  }
  if (limit === null || catalog === null) return null
  const window = native ? AUTO_ON_1M : limit
  return { window, compactAt: window < catalog ? claudeCompactAt(window) : window }
}

/** The same for a chat that is open now. `then`: the settings it started with, `now`: the current ones.
 * Checked with /context while the file changes: a size set at start stays; a chat started on auto
 * leaves the tuned window for the model's full one as soon as any size is set. */
export function openChatWindowInfo(model: string | null, then: ClaudeWindowSources, now: ClaudeWindowSources, wide = false): ClaudeWindowInfo | null {
  const info = claudeWindowInfo(model, then, wide)
  if (!model || !info) return info
  const size = (src: ClaudeWindowSources) => envWindow(src.settings) ?? chosenWindow(model, src.settings)
  const limit = now.limits.get(canonicalModel(model, now.limits))
  if (typeof size(then) === 'number' || typeof size(now) !== 'number' || !limit || !isNative1M(model, limit)) return info
  return { window: limit, compactAt: claudeCompactAt(limit) }
}

export function claudeWindow(model: string | null, src: ClaudeWindowSources, wide = false): number | null {
  return claudeWindowInfo(model, src, wide)?.window ?? null
}

/** Model limits from a catalog file: every object with an `id` and `runtime.max_input_tokens`. */
export function catalogLimits(json: unknown): Map<string, number> {
  const out = new Map<string, number>()
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return }
    if (!v || typeof v !== 'object') return
    const o = v as Record<string, unknown>
    const runtime = o.runtime as Record<string, unknown> | undefined
    const max = runtime?.max_input_tokens
    if (typeof o.id === 'string' && typeof max === 'number' && max > 0) out.set(o.id, max)
    for (const x of Object.values(o)) walk(x)
  }
  walk(json)
  return out
}

/** What "Autocompact at" offers for a model: Auto, the model's limit and common sizes below it. */
export function windowPresets(limit: number): number[] {
  return [...new Set([limit, 500_000, 400_000, 300_000, 200_000])].filter((v) => v <= limit && v >= 100_000).sort((a, b) => b - a)
}

export type WindowChoice = {
  /** The model id as settings and the catalog name it. */
  model: string
  chosen: number | 'auto'
  auto: number
  limit: number
  /** A project setting or CLAUDE_CODE_AUTO_COMPACT_WINDOW decides instead of the user's choice. */
  lockedBy?: 'project' | 'env'
}

/** The catalog's id for a transcript model name ("claude-opus-5-5-20261101" -> "claude-opus-5-5"). */
export function canonicalModel(model: string, limits: Map<string, number>): string {
  return [...limits.keys()].find((id) => matches(id, model)) ?? baseModel(model)
}

/** The choice to show for this chat: from the user's settings file, which is where it is saved.
 * `wide`: as in claudeWindowInfo. */
export function claudeWindowChoice(model: string | null, user: unknown, project: unknown[], limits: Map<string, number>, wide = false): WindowChoice | null {
  if (!model || model.startsWith('<')) return null
  const id = canonicalModel(model, limits)
  const catalog = limits.get(id)
  if (!catalog) return null
  const native = isNative1M(id, catalog)
  const limit = catalog >= ONE_MILLION && !native && !wide && !model.endsWith('[1m]') ? LEGACY_WINDOW : catalog
  const auto = native ? AUTO_ON_1M : limit
  const env = envWindow([user, ...project])
  const mine = env ?? chosenWindow(model, [user])
  const theirs = chosenWindow(model, project)
  return {
    model: id,
    chosen: typeof mine === 'number' ? Math.min(mine, limit) : 'auto',
    auto,
    limit,
    ...(env !== null ? { lockedBy: 'env' as const } : theirs !== null ? { lockedBy: 'project' as const } : {})
  }
}

/** The settings file text with this model's autoCompactWindow set ("auto" removes it, or is written
 * out when a general autoCompactWindow would decide instead). Everything else stays as it was. Throws on a file that isn't a JSON object, so a broken file is never replaced. */
export function withWindow(text: string | null, model: string, value: number | 'auto'): string {
  // Windows editors can start the file with a byte order mark, which JSON.parse refuses.
  const mark = text?.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = text?.slice(mark.length)
  const data: Record<string, any> = body?.trim() ? JSON.parse(body) : {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('settings.json is not an object')
  const all: Record<string, any> = data.modelSettings && typeof data.modelSettings === 'object' ? data.modelSettings : {}
  const entry: Record<string, unknown> = all[model] && typeof all[model] === 'object' ? all[model] : {}
  if (value === 'auto' && (data.autoCompactWindow ?? 'auto') === 'auto') delete entry.autoCompactWindow
  else entry.autoCompactWindow = value
  if (Object.keys(entry).length) all[model] = entry
  else delete all[model]
  if (Object.keys(all).length) data.modelSettings = all
  else delete data.modelSettings
  const indent = text?.match(/\n([ \t]+)"/)?.[1] ?? '  '
  const out = JSON.stringify(data, null, indent) + (text === null || text.endsWith('\n') ? '\n' : '')
  return mark + (text?.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out)
}
