// Worker: reads Claude Code (~/.claude/projects) and Codex (~/.codex/sessions) history
// and Orca's limit readings. Saves per-chat numeric usage in the plugin store.
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { demoResources, demoSnapshot } from './demo'
import { canonicalModel, catalogLimits, claudeCompactAt, claudeWindowInfo, type ClaudeWindowInfo, type ClaudeWindowSources, claudeWindowChoice, openChatWindowInfo, withWindow } from './claude-window'
import { codexChosen, codexCompactAt, codexCompactLimit, codexLimits, withCodexWindow, type CodexLimit } from './codex-window'
import { COMMAND_SLACK_MS, readSettings, runningSession, settingAt, withSetting, type WindowSetting } from './running'
import { focusedSessionIds } from './focus'
import { UsageHistory } from './history'
import { asLang, dec, detectLang, fmtTokensIn, strings, type Lang } from './i18n'
import type { ChatView, ResourceRow, ResourcesView, Snapshot } from './protocol'
import {
  addClaudeLine,
  addCodexLine,
  buildChats,
  newSession,
  parseOrcaReadings,
  type Reading,
  type SessionState
} from './stats'

const TICK_MS = 3_000
const DISCOVER_MS = 20_000
const TITLES_MS = 60_000
const LOOKBACK_MS = 8 * 24 * 3600_000
const CHUNK = 8 * 1024 * 1024
const STATUS_ID = 'session-stats'

type Track = {
  file: string
  kind: 'claude' | 'codex'
  offset: number
  rest: Buffer
  state: SessionState
  readings: Reading[]
}

const home = os.homedir()
const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
const claudeRoot = path.join(claudeHome, 'projects')
const codexHome = process.env.CODEX_HOME || path.join(home, '.codex')
const codexRoot = path.join(codexHome, 'sessions')
/** Orca data folder on Windows, macOS and Linux. */
export function orcaDataDir(platform: string = process.platform, env: Record<string, string | undefined> = process.env, homeDir = home): string {
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'orca')
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'orca')
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'orca')
}
const orcaData = orcaDataDir()
const readingsFile = path.join(orcaData, 'orca-usage-readings.json')

const tracks = new Map<string, Track>()
const history = new UsageHistory()
let openIds = new Set<string>()
/** Agents of the workspace the person has focused: the status bar shows their chat. */
let focusIds = new Set<string>()
let doneAt = new Map<string, number>()
let lastFullScan = 0
let orcaReadings: Reading[] = []
let readingsMtime = 0
let titles = new Map<string, string>()
let runningIds = new Set<string>()
let snapshot: Snapshot = { updatedAt: Date.now(), chats: [], loading: true }
let lastDiscover = 0
let lastTitles = 0
let running: Promise<void> | null = null
/** Files whose read failed, logged once each. */
const readErrors = new Set<string>()
let lastSignature = ''
let lang: Lang = detectLang(Intl.DateTimeFormat().resolvedOptions().locale, process.env.LANG)
/** The person's language: a demo can draw in another one. */
let userLang: Lang = lang
let demo = false
let demoTab: 'session' | 'resources' = 'session'
const demoSnap = (now: number): Snapshot =>
  ({ ...demoSnapshot(now, lang), ...(demoTab === 'resources' ? { tab: 'resources' as const } : {}) })

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir)
  } catch {
    return []
  }
}

async function mtimeOf(file: string): Promise<number> {
  try {
    return (await fsp.stat(file)).mtimeMs
  } catch {
    return 0
  }
}

function track(file: string, kind: Track['kind'], state: SessionState): void {
  if (!tracks.has(file)) tracks.set(file, { file, kind, offset: 0, rest: Buffer.alloc(0), state, readings: [] })
}

async function* codexDays(fullScan: boolean): AsyncGenerator<string> {
  // Codex files stay under their creation date even when the chat resumes months later.
  if (fullScan) {
    for (const year of await listDir(codexRoot)) {
      if (!/^\d{4}$/.test(year)) continue
      for (const month of await listDir(path.join(codexRoot, year))) {
        if (!/^\d\d$/.test(month)) continue
        for (const day of await listDir(path.join(codexRoot, year, month))) {
          if (/^\d\d$/.test(day)) yield path.join(codexRoot, year, month, day)
        }
      }
    }
    return
  }
  for (let d = 0; d <= 8; d++) {
    const day = new Date(Date.now() - d * 24 * 3600_000)
    yield path.join(codexRoot, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
  }
}

/** Transcripts of a chat's helpers, also those a workflow keeps in folders of its own. */
async function subagentFiles(dir: string, depth = 0): Promise<string[]> {
  const out: string[] = []
  for (const name of await listDir(dir)) {
    if (name.endsWith('.jsonl')) {
      if (name !== 'journal.jsonl') out.push(path.join(dir, name))
    } else if (depth < 3 && !name.includes('.')) out.push(...await subagentFiles(path.join(dir, name), depth + 1))
  }
  return out
}

async function discover(fullScan: boolean): Promise<void> {
  const since = Date.now() - LOOKBACK_MS
  for (const project of await listDir(claudeRoot)) {
    const dir = path.join(claudeRoot, project)
    for (const name of await listDir(dir)) {
      const full = path.join(dir, name)
      if (name.endsWith('.jsonl')) {
        if (!tracks.has(full) && (openIds.has(name.slice(0, -6)) || (await mtimeOf(full)) >= since)) {
          track(full, 'claude', newSession('claude', name.slice(0, -6), project))
        }
        continue
      }
      for (const subFile of await subagentFiles(path.join(full, 'subagents'))) {
        if (!tracks.has(subFile) && (openIds.has(name) || (await mtimeOf(subFile)) >= since)) {
          track(subFile, 'claude', newSession('claude', path.basename(subFile).slice(0, -6), project, name))
        }
      }
    }
  }
  for await (const dir of codexDays(fullScan)) {
    for (const name of await listDir(dir)) {
      if (!name.endsWith('.jsonl')) continue
      const full = path.join(dir, name)
      const id = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1] ?? name
      if (tracks.has(full) || (!openIds.has(id) && (await mtimeOf(full)) < since)) continue
      track(full, 'codex', newSession('codex', id, ''))
    }
  }
}

function handleLine(t: Track, line: string): void {
  if (!line.trim()) return
  let r: Record<string, any>
  try {
    r = JSON.parse(line)
  } catch {
    return
  }
  // Valid JSON that isn't a record (null, a number, a list) is not a history line.
  if (!r || typeof r !== 'object' || Array.isArray(r)) return
  try {
    if (t.kind === 'claude') {
      addClaudeLine(t.state, r)
      return
    }
    addCodexLine(t.state, r, t.readings)
    if (!t.state.project && t.state.cwd) t.state.project = path.basename(t.state.cwd)
  } catch {
    // One odd line must not drop the lines after it in the same chunk.
  }
}

/** Reads only new lines. Returns true if anything was read. */
async function readNew(t: Track): Promise<boolean> {
  let size: number
  try {
    size = (await fsp.stat(t.file)).size
  } catch {
    tracks.delete(t.file)
    return true
  }
  if (size < t.offset) {
    // File was rewritten: read it again.
    const s = t.state
    t.state = newSession(s.agent, s.sessionId, s.project, s.parentId)
    t.readings = []
    t.offset = 0
    t.rest = Buffer.alloc(0)
  }
  if (size === t.offset) return false
  const fh = await fsp.open(t.file, 'r')
  try {
    while (t.offset < size) {
      const len = Math.min(CHUNK, size - t.offset)
      const buf = Buffer.alloc(len)
      const { bytesRead } = await fh.read(buf, 0, len, t.offset)
      if (bytesRead <= 0) break
      t.offset += bytesRead
      const data = t.rest.length ? Buffer.concat([t.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
      const cut = data.lastIndexOf(0x0a)
      if (cut < 0) {
        t.rest = Buffer.from(data)
        continue
      }
      t.rest = Buffer.from(data.subarray(cut + 1))
      for (const line of data.subarray(0, cut).toString('utf8').split('\n')) handleLine(t, line)
      await new Promise((resolve) => setImmediate(resolve))
    }
  } finally {
    await fh.close()
  }
  return true
}

async function readOrcaReadings(): Promise<boolean> {
  const m = await mtimeOf(readingsFile)
  if (!m || m === readingsMtime) return false
  try {
    orcaReadings = parseOrcaReadings(JSON.parse(await fsp.readFile(readingsFile, 'utf8')))
    readingsMtime = m
    return true
  } catch {
    return false
  }
}

async function refreshTitles(orca: OrcaWorkerApi): Promise<boolean> {
  try {
    const { sessions } = await orca.host.call('agent.listSessions', { limit: 200 })
    const running = new Set(sessions.filter((s) => s.running).map((s) => s.sessionId))
    const next = new Map<string, string>()
    for (const s of sessions) if (s.title) next.set(s.sessionId, s.title.replace(/\s+/g, ' ').trim().slice(0, 80))
    const changed = next.size !== titles.size || [...next].some(([k, v]) => titles.get(k) !== v) ||
      running.size !== runningIds.size || [...running].some((id) => !runningIds.has(id))
    titles = next
    runningIds = running
    return changed
  } catch {
    return false
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    // Windows editors can start the file with a byte order mark.
    return JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

async function readProjects(projects: Map<string, unknown[]>, cwds: string[]): Promise<void> {
  for (const cwd of cwds) {
    if (projects.has(cwd)) continue
    projects.set(cwd, [await readJson(path.join(cwd, '.claude', 'settings.json')), await readJson(path.join(cwd, '.claude', 'settings.local.json'))])
  }
}

/** Claude Code's settings and model catalog, re-read at most every 30 s. */
let claudeConfig: { at: number; user: unknown; userAt: number; limits: Map<string, number>; projects: Map<string, unknown[]> } | null = null
async function loadClaudeConfig(cwds: string[]): Promise<NonNullable<typeof claudeConfig>> {
  if (claudeConfig && Date.now() - claudeConfig.at < 30_000) {
    // A chat in a new folder doesn't wait for the next full read.
    await readProjects(claudeConfig.projects, cwds)
    return claudeConfig
  }
  const catalogDir = path.join(claudeHome, 'cache', 'model-catalog')
  let limits = new Map<string, number>()
  let newest = 0
  for (const name of await listDir(catalogDir)) {
    if (!/-cc\.json$/.test(name)) continue
    const m = await mtimeOf(path.join(catalogDir, name))
    if (m <= newest) continue
    const found = catalogLimits(await readJson(path.join(catalogDir, name)))
    if (found.size) { limits = found; newest = m }
  }
  const projects = new Map<string, unknown[]>()
  await readProjects(projects, cwds)
  const userFile = path.join(claudeHome, 'settings.json')
  claudeConfig = { at: Date.now(), userAt: await mtimeOf(userFile), user: await readJson(userFile), limits, projects }
  return claudeConfig
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch {
    return null
  }
}

/** Codex homes: Orca runs Codex with its own home per account; plain Codex uses ~/.codex. */
async function codexHomes(): Promise<string[]> {
  const accounts = path.join(orcaData, 'codex-accounts')
  const orcaHomes = (await listDir(accounts)).map((a) => path.join(accounts, a, 'home'))
  const out: string[] = []
  for (const h of [...orcaHomes, codexHome]) if (await mtimeOf(path.join(h, 'config.toml'))) out.push(h)
  return out
}

/** The folder whose project settings apply to a chat. */
const rootOf = (s: SessionState): string | null => s.root ?? s.cwd

/** How the user's window setting changed over time, kept across restarts. */
let windowSettings: WindowSetting[] = []
let windowSettingsLoaded = false
let windowSettingsSaved = ''
const WINDOW_SETTINGS_KEY = 'claude-windows'
/** Open Claude chats -> when their process started. */
let startedAt = new Map<string, number>()

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

async function readRunning(): Promise<void> {
  const dir = path.join(claudeHome, 'sessions')
  const next = new Map<string, number>()
  for (const name of await listDir(dir)) {
    if (!/^\d+\.json$/.test(name)) continue
    const s = runningSession(await readJson(path.join(dir, name)))
    if (s && alive(s.pid)) next.set(s.sessionId, Math.max(s.startedAt, next.get(s.sessionId) ?? 0))
  }
  startedAt = next
}

async function rememberSetting(orca: OrcaWorkerApi, config: NonNullable<typeof claudeConfig>): Promise<void> {
  try {
    if (!windowSettingsLoaded) {
      windowSettings = readSettings(await orca.storage.get(WINDOW_SETTINGS_KEY))
      windowSettingsSaved = JSON.stringify(windowSettings)
      windowSettingsLoaded = true
    }
    windowSettings = withSetting(windowSettings, config.user, config.userAt)
    const text = JSON.stringify(windowSettings)
    if (text === windowSettingsSaved) return
    await orca.storage.set(WINDOW_SETTINGS_KEY, JSON.parse(text))
    windowSettingsSaved = text
  } catch {
    // Orca's store is unavailable for a moment: the next pass tries again.
  }
}

/** The user's settings as this chat knows them: an open chat keeps those it started with. */
function userSettingsOf(config: NonNullable<typeof claudeConfig>, s: SessionState): unknown {
  const started = startedAt.get(s.sessionId)
  if (started === undefined) return config.user
  return settingAt(windowSettings, Math.max(started, s.windowSetAt ? s.windowSetAt + COMMAND_SLACK_MS : 0)) ?? config.user
}

/** The window a chat works with now. */
const windowOf = (config: NonNullable<typeof claudeConfig>, s: SessionState): ClaudeWindowInfo | null =>
  openChatWindowInfo(s.model, claudeSources(config, s, userSettingsOf(config, s)), claudeSources(config, s, config.user), s.maxContext > 200_000)

/** Settings files that decide a chat's window: the user's, then its folder's. */
const claudeSources = (config: NonNullable<typeof claudeConfig>, s: SessionState, user: unknown): ClaudeWindowSources =>
  ({ settings: [user, ...(config.projects.get(rootOf(s) ?? '') ?? [])], limits: config.limits })

/** Codex's chosen window and model limits, re-read at most every 30 s. */
let codexConfig: { at: number; chosen: number | 'auto'; compactLimit: number | null; limits: Map<string, CodexLimit> } | null = null
async function loadCodexConfig(): Promise<NonNullable<typeof codexConfig>> {
  if (codexConfig && Date.now() - codexConfig.at < 30_000) return codexConfig
  const homes = await codexHomes()
  let limits = new Map<string, CodexLimit>()
  for (const h of [...homes, codexHome]) {
    limits = codexLimits(await readJson(path.join(h, 'models_cache.json')))
    if (limits.size) break
  }
  const config = homes[0] ? await readText(path.join(homes[0], 'config.toml')) : null
  codexConfig = { at: Date.now(), chosen: codexChosen(config), compactLimit: codexCompactLimit(config), limits }
  return codexConfig
}

/** Writes a file through a temporary copy, so a crash never leaves it half written. A link stays
 * a link (settings kept in a dotfiles folder) and the file keeps its access rights. */
async function writeSafely(link: string, text: string): Promise<void> {
  const file = await fsp.realpath(link).catch(() => link)
  const mode = await fsp.stat(file).then((s) => s.mode & 0o777, () => undefined)
  const tmp = `${file}.session-panel-${process.pid}.tmp`
  try {
    await fsp.writeFile(tmp, text, { encoding: 'utf8', mode })
    await fsp.rename(tmp, file)
  } catch (error) {
    await fsp.rm(tmp, { force: true })
    throw error
  }
}

/** Saves "Autocompact at" where the agent itself keeps it. */
async function setWindow(input: unknown): Promise<{ ok: boolean }> {
  const { agent, model, value } = (input ?? {}) as { agent?: unknown; model?: unknown; value?: unknown }
  if ((agent !== 'claude' && agent !== 'codex') || typeof model !== 'string' || !model) return { ok: false }
  if (value !== 'auto' && !(typeof value === 'number' && Number.isInteger(value) && value >= 100_000)) return { ok: false }
  try {
    if (agent === 'claude') {
      const config = await loadClaudeConfig([])
      const id = canonicalModel(model, config.limits)
      const limit = config.limits.get(id)
      if (!limit || (value !== 'auto' && value > limit)) return { ok: false }
      const file = path.join(claudeHome, 'settings.json')
      await writeSafely(file, withWindow(await readText(file), id, value))
    } else {
      const limit = (await loadCodexConfig()).limits.get(model)?.limit
      if (!limit || (value !== 'auto' && value > limit)) return { ok: false }
      const homes = await codexHomes()
      // Codex works without a config.toml: the first choice creates it.
      for (const h of homes.length ? homes : [codexHome]) {
        const file = path.join(h, 'config.toml')
        await writeSafely(file, withCodexWindow(await readText(file), value))
      }
    }
  } catch (error) {
    windowLog(`window.set failed: ${error instanceof Error ? error.message : String(error)}`)
    return { ok: false }
  }
  // A pass already running may have read the old settings: the next one must read them again.
  await running
  claudeConfig = null
  codexConfig = null
  snapshot = { ...snapshot, updatedAt: 0 }
  return { ok: true }
}
/** One change at a time: two at once would overwrite each other. */
let saving: Promise<unknown> = Promise.resolve()
let windowLog: (message: string) => void = () => {}

async function claudeWindowSetting(orca: OrcaWorkerApi): Promise<number> {
  try {
    const v = await orca.settings.get('claudeContextWindow')
    return typeof v === 'number' && v > 0 ? v : 0
  } catch {
    return 0
  }
}

export function statusFor(chat: ChatView | undefined, l: Lang = lang): { text: string; tooltip: string } {
  const T = strings[l]
  const tok = (n: number): string => fmtTokensIn(l, n, false)
  if (!chat) return { text: T.noActiveChat, tooltip: T.noActiveTip }
  const parts: string[] = []
  if (chat.context) parts.push(`${T.ctxShort} ${Math.round(chat.context.percent)}%`)
  for (const [label, limit] of [[T.fiveShort, chat.limits.fiveHour], [T.weekShort, chat.limits.week]] as const) {
    if (limit.current) parts.push(`${label} ≈${dec(l, limit.current.chatPercent.toFixed(1))}%`)
  }
  const who = chat.agent === 'claude' ? 'Claude' : 'GPT'
  return {
    text: parts.join(' · ') || who,
    tooltip: `${who}: ${chat.title}\n${T.context}: ${chat.context ? `${tok(chat.context.used)} ${T.of} ${tok(chat.context.window)}` : T.noData}`
  }
}

function postStatus(orca: OrcaWorkerApi, chats: ChatView[], now: number): void {
  const active = chats.find((c) => focusIds.has(c.sessionId)) ?? chats.find((c) => openIds.has(c.sessionId)) ??
    chats.find((c) => (c.lastAt ?? 0) > now - 10 * 60_000)
  const status = statusFor(active)
  void orca.host.call('statusBar.update', { id: STATUS_ID, text: status.text, tooltip: status.tooltip }).catch(() => {})
}

/** One pass; if one is running, wait for it instead of starting another. */
function tick(orca: OrcaWorkerApi): Promise<void> {
  if (!running) running = runTick(orca).finally(() => (running = null))
  return running
}

async function runTick(orca: OrcaWorkerApi): Promise<void> {
  try {
    const now = Date.now()
    let changed = false
    try {
      const { agents } = await orca.host.call('agents.list')
      const done = new Map(agents.flatMap((a) => a.sessionId && a.state === 'done' ? [[a.sessionId, a.stateStartedAt] as const] : []))
      if (done.size !== doneAt.size || [...done].some(([id, at]) => doneAt.get(id) !== at)) {
        doneAt = done
        changed = true
      }
      const next = new Set(agents.flatMap((a) => a.sessionId ? [a.sessionId] : []))
      if (next.size !== openIds.size || [...next].some((id) => !openIds.has(id))) {
        openIds = next
        changed = true
        lastDiscover = lastFullScan = 0
      }
    } catch {
      // Keep the last known workspace when Orca is momentarily unavailable.
    }
    try {
      const next = new Set(await focusedSessionIds(orca.host as unknown as Parameters<typeof focusedSessionIds>[0]))
      if (next.size !== focusIds.size || [...next].some((id) => !focusIds.has(id))) {
        focusIds = next
        changed = true
      }
    } catch {
      // Keep the last focus.
    }
    if (now - lastDiscover > DISCOVER_MS) {
      lastDiscover = now
      const full = now - lastFullScan > 5 * 60_000
      await discover(full)
      if (full) lastFullScan = now
    }
    if (now - lastTitles > TITLES_MS) {
      lastTitles = now
      if (await refreshTitles(orca)) changed = true
    }
    if (await readOrcaReadings()) changed = true
    for (const t of [...tracks.values()]) {
      try {
        if (await readNew(t)) changed = true
      } catch (error) {
        // A busy transcript should not prevent all the other chats from updating.
        changed = true
        const message = error instanceof Error ? error.message : String(error)
        if (!readErrors.has(t.file)) orca.log(`read failed (${path.basename(t.file)}): ${message}`)
        readErrors.add(t.file)
      }
    }

    if (!changed && !snapshot.loading && now - snapshot.updatedAt < 30_000) return
    const sessions = [...tracks.values()].map((t) => t.state)
    const roots = sessions.flatMap((s) => (s.agent === 'claude' ? [rootOf(s) ?? ''] : [])).filter(Boolean)
    await rememberSetting(orca, await loadClaudeConfig(roots))
    await readRunning()
    const loaded = await history.load(orca.storage, sessions.filter((s) => !s.parentId).map((s) => `${s.agent}:${s.sessionId}`))
    const chats = buildChats({
      sessions,
      readings: [...orcaReadings, ...[...tracks.values()].flatMap((t) => t.readings)],
      history: history.byChat,
      openIds,
      doneAt,
      runningIds: new Set([...runningIds, ...[...openIds].filter((id) => !doneAt.has(id))]),
      titles,
      now,
      claudeWindow: await claudeWindowSetting(orca),
      windowChoiceFor: await (async () => {
        const claude = await loadClaudeConfig(roots)
        const codex = await loadCodexConfig()
        return (s: SessionState) => {
          if (s.agent === 'claude') {
            const wide = s.maxContext > 200_000
            const choice = claudeWindowChoice(s.model, claude.user, claude.projects.get(rootOf(s) ?? '') ?? [], claude.limits, wide)
            const notHere = windowOf(claude, s)?.window !== claudeWindowInfo(s.model, claudeSources(claude, s, claude.user), wide)?.window
            return choice && notHere ? { ...choice, notHere } : choice
          }
          const lim = s.model ? codex.limits.get(s.model) : undefined
          if (!s.model || !lim) return null
          const chosen = typeof codex.chosen === 'number' ? Math.min(codex.chosen, lim.limit) : 'auto'
          return { model: s.model, chosen, auto: lim.auto, limit: lim.limit, newChatsOnly: true }
        }
      })(),
      compactAtFor: await (async () => {
        const codex = await loadCodexConfig()
        const claude = await loadClaudeConfig(roots)
        return (s: SessionState, window: number) => {
          if (s.agent !== 'claude') return codexCompactAt(window, (s.model && codex.limits.get(s.model)?.percent) || undefined, codex.compactLimit)
          const info = windowOf(claude, s)
          return info && info.window === window ? info.compactAt : claudeCompactAt(window)
        }
      })(),
      claudeWindowFor: await (async () => {
        const config = await loadClaudeConfig(roots)
        return (_model: string | null, _cwd: string | null, _maxContext: number, s: SessionState) => windowOf(config, s)?.window ?? null
      })(),
      recentHours: 8 * 24
    })
    const storageError = !loaded || !(await history.save(orca.storage))
    snapshot = { updatedAt: now, chats, loading: false, storageError }
    const signature = JSON.stringify([chats, storageError])
    // In demo mode real numbers never reach the panel.
    if (signature !== lastSignature && !demo) {
      lastSignature = signature
      orca.panels.post('stats.changed', snapshot)
    }
    if (!demo) postStatus(orca, chats, now)
  } catch (error) {
    orca.log(`tick failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Orca CLI: from the environment, else the default install path (Windows), else `orca` on PATH. */
const orcaCli =
  process.env.ORCA_CLI_COMMAND ||
  (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    : 'orca')
let resourcesCache: { at: number; value: ResourcesView | null } | null = null
let resourcesRunning: Promise<ResourcesView | null> | null = null

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** Turns `orca diagnostics memory --json` output into the panel's shape. */
export function toResources(raw: any): ResourcesView | null {
  const r = raw?.result ?? raw
  if (!r || typeof r !== 'object' || !r.host) return null
  const row = (x: any, fallback: string): ResourceRow => ({
    name: typeof x?.name === 'string' && x.name ? x.name : fallback,
    agent: x?.agent === 'claude' || x?.agent === 'codex' ? x.agent : null,
    cpu: n(x?.cpu),
    memory: n(x?.memory)
  })
  const orcaMem = n(r.app?.memory)
  const agentsMem = n(r.agentProcesses?.memory)
  const total = n(r.totalMemory)
  return {
    collectedAt: n(r.collectedAt) || Date.now(),
    host: { total: n(r.host.totalMemory), used: n(r.host.usedMemory), percent: n(r.host.memoryUsagePercent) },
    orca: { cpu: n(r.app?.cpu), memory: orcaMem },
    agents: { cpu: n(r.agentProcesses?.cpu), memory: agentsMem },
    other: { memory: Math.max(0, total - orcaMem - agentsMem) },
    total,
    workspaces: (Array.isArray(r.worktrees) ? r.worktrees : []).filter(Boolean).map((w: any) => ({
      name: typeof w.worktreeName === 'string' && w.worktreeName ? w.worktreeName : String(w.repoName ?? strings[lang].untitled),
      agent: null,
      cpu: n(w.cpu),
      memory: n(w.memory),
      items: [
        ...(Array.isArray(w.chats) ? w.chats.map((c: any) => row(c, strings[lang].chat)) : []),
        ...(Array.isArray(w.sessions) ? w.sessions.map((c: any) => row(c, strings[lang].terminal)) : [])
      ].sort((a: ResourceRow, b: ResourceRow) => b.memory - a.memory)
    }))
  }
}

/** Resource snapshot at most every 3 seconds (the Orca command is not cheap). */
function readResources(): Promise<ResourcesView | null> {
  if (resourcesCache && Date.now() - resourcesCache.at < 3000) return Promise.resolve(resourcesCache.value)
  if (!resourcesRunning) {
    resourcesRunning = new Promise<ResourcesView | null>((resolve) => {
      execFile(orcaCli, ['diagnostics', 'memory', '--json'], { timeout: 20_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        let value: ResourcesView | null = null
        if (!error) {
          try {
            value = toResources(JSON.parse(stdout))
          } catch {
            value = null
          }
        }
        resourcesCache = { at: Date.now(), value }
        resolve(value)
      })
    }).finally(() => (resourcesRunning = null))
  }
  return resourcesRunning
}

let timer: ReturnType<typeof setInterval> | null = null

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('resources.get', () => (demo ? demoResources(Date.now(), lang) : readResources()))
  orca.panels.handle('stats.get', async () => {
    if (demo) return demoSnap(Date.now())
    if (snapshot.loading) await tick(orca)
    return snapshot
  })
  orca.panels.handle('lang.set', (input) => {
    const next = asLang(input)
    // During a demo the language comes from demo.set only, so a reloading panel cannot change it.
    if (next) userLang = next
    if (!next || next === lang || demo) return
    lang = next
    resourcesCache = null
    postStatus(orca, snapshot.chats, Date.now())
  })
  windowLog = (message) => orca.log(message)
  orca.panels.handle('window.set', async (input) => {
    const result = saving.then(() => setWindow(input))
    saving = result
    // Answer once the new choice is in the numbers the panel asks for next.
    if ((await result).ok) await tick(orca)
    return result
  })
  orca.panels.handle('demo.set', (input) => {
    // "en", "ru", or "en:resources" to draw the Resources tab with made up data.
    const [code, view] = typeof input === 'string' ? input.split(':') : [input]
    const pick = asLang(code)
    if (pick) lang = pick
    demoTab = view === 'resources' ? 'resources' : 'session'
    demo = input === true || pick !== null
    if (!demo) {
      lastSignature = ''
      lang = userLang
    }
    const now = Date.now()
    const snap = demo ? demoSnap(now) : snapshot
    orca.panels.post('stats.changed', snap)
    postStatus(orca, snap.chats, now)
  })
  void tick(orca)
  timer = setInterval(() => void tick(orca), TICK_MS)
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = null
}
