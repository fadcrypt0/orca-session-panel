// Claude Code reads the autocompact size when a chat starts. Changing the file later doesn't set that
// size in the open chat, only /autocompact inside it does (see openChatWindowInfo for the details).
// To show the size a chat really works with, remember when the setting changed and compare that with
// the chat's start, which Claude Code writes to ~/.claude/sessions/<pid>.json.

/** The settings that decide a window, and since when they apply. */
export type WindowSetting = { at: number; value: Record<string, unknown> }

const LIMIT = 30
/** /autocompact saves the setting right after it prints its answer. */
export const COMMAND_SLACK_MS = 2_000

/** Only the window values of a settings.json: nothing else is remembered. */
export function windowPart(settings: unknown): Record<string, unknown> {
  const s = (settings ?? {}) as { autoCompactWindow?: unknown; modelSettings?: Record<string, { autoCompactWindow?: unknown } | null>; env?: Record<string, unknown> }
  const out: Record<string, unknown> = {}
  if (s.autoCompactWindow !== undefined) out.autoCompactWindow = s.autoCompactWindow
  const models = Object.entries(s.modelSettings && typeof s.modelSettings === 'object' ? s.modelSettings : {})
    .flatMap(([model, v]) => (v?.autoCompactWindow === undefined ? [] : [[model, { autoCompactWindow: v.autoCompactWindow }] as const]))
    .sort(([a], [b]) => (a < b ? -1 : 1))
  if (models.length) out.modelSettings = Object.fromEntries(models)
  const env = s.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  if (env !== undefined) out.env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: env }
  return out
}

/** The list with the current setting added when it changed. `at`: the settings file's time. */
export function withSetting(list: WindowSetting[], settings: unknown, at: number): WindowSetting[] {
  const value = windowPart(settings)
  const last = list[list.length - 1]
  if (last && JSON.stringify(last.value) === JSON.stringify(value)) return list
  return [...list, { at: last ? Math.max(at, last.at + 1) : at, value }].slice(-LIMIT)
}

/** The setting a chat works with when it last read it at `since`. A change older than everything
 * remembered can't be known: the oldest one is the best guess. */
export const settingAt = (list: WindowSetting[], since: number): Record<string, unknown> | null =>
  (list.filter((x) => x.at <= since).pop() ?? list[0])?.value ?? null

/** Saved list from the plugin's store; anything malformed is dropped. */
export function readSettings(value: unknown): WindowSetting[] {
  if (!Array.isArray(value)) return []
  return value.filter((x) => x && Number.isFinite(x.at) && x.value && typeof x.value === 'object').map((x) => ({ at: x.at, value: windowPart(x.value) })).slice(-LIMIT)
}

/** One ~/.claude/sessions file, or null. */
export function runningSession(json: unknown): { sessionId: string; pid: number; startedAt: number } | null {
  const j = json as { sessionId?: unknown; pid?: unknown; startedAt?: unknown } | null
  if (typeof j?.sessionId !== 'string' || typeof j.pid !== 'number' || typeof j.startedAt !== 'number') return null
  return { sessionId: j.sessionId, pid: j.pid, startedAt: j.startedAt }
}
