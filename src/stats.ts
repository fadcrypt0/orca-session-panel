// Counts from Claude Code and Codex history lines. No Node APIs and no network: only parsing
// and arithmetic, so tests can cover it.
import type { AgentKind, ChatView, PlanTask, WindowChoiceView } from './protocol'
import { allocateLimits, limitWindows, type History, type LimitKind, type Reading } from './limits'
import { callCommand, commandMix, scriptMix, type Mix } from './commands'
import { codePlanArgs, textPlan } from './plan'
import { claudeCompactAt, modelVersion } from './claude-window'
import { codexCompactAt } from './codex-window'
export { limitWindows, limitView, type LimitKind, type Reading } from './limits'

// An interrupted process can leave a transcript with no final turn event.
const INACTIVE_PLAN_MS = 24 * 3600_000

type ClaudeMsg = {
  start: number
  first: number
  last: number
  input: number
  cacheRead: number
  cacheWrite: number
  /** The part of cacheWrite kept for an hour: it costs more. */
  cacheHour: number
  output: number
}

export type Chars = {
  user: number
  model: number
  files: number
  commands: number
  search: number
  images: number
  other: number
}
const emptyChars = (): Chars => ({ user: 0, model: 0, files: 0, commands: 0, search: 0, images: 0, other: 0 })

export type SessionState = {
  agent: AgentKind
  sessionId: string
  project: string
  /** For a subagent file: the main session id. */
  parentId: string | null
  cwd: string | null
  /** The folder the chat started in: project settings live there, `cwd` moves with every `cd`. */
  root: string | null
  model: string | null
  firstAt: number | null
  lastAt: number | null
  prompts: number
  firstPrompt: string | null
  context: number | null
  contextAt: number
  contextWindow: number | null
  /** The biggest context on the current model. */
  maxContext: number
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }
  /** Request timestamp -> token weight (by model price). */
  buckets: Map<number, number>
  /** Fallback Codex weights when the file has no token_usage_record. */
  fallbackBuckets: Map<number, number>
  speed: { at: number; tokens: number; seconds: number }[]
  requests: number
  lastInputAt: number | null
  msgs: Map<string, ClaudeMsg>
  codexPrevTotal: { input: number; cached: number; output: number } | null
  codexHasRecords: boolean
  codexUserEvents: number
  codexUserItems: number
  /** Text size in context since the last compaction, by part. */
  chars: Chars
  /** Tool call id -> tool name (to classify its result). */
  toolNames: Map<string, string>
  /** What a command call did, for commands that read files or search. */
  toolMix: Map<string, Mix>
  /** System part estimate (prompt, tools, memory) from the first request. */
  baseline: number | null
  /** First session_meta already read (later ones may be copies from other chats). */
  metaSeen: boolean
  plan: { tasks: PlanTask[]; at: number } | null
  planAt: number
  planSource: 'tool' | 'text' | null
  currentTask: string | null
  /** When /autocompact last changed the window inside this chat. */
  windowSetAt: number
}

export function newSession(agent: AgentKind, sessionId: string, project: string, parentId: string | null = null): SessionState {
  return {
    agent,
    sessionId,
    project,
    parentId,
    cwd: null,
    root: null,
    model: null,
    firstAt: null,
    lastAt: null,
    prompts: 0,
    firstPrompt: null,
    context: null,
    contextAt: 0,
    contextWindow: null,
    maxContext: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    buckets: new Map(),
    fallbackBuckets: new Map(),
    speed: [],
    requests: 0,
    lastInputAt: null,
    msgs: new Map(),
    codexPrevTotal: null,
    codexHasRecords: false,
    codexUserEvents: 0,
    codexUserItems: 0,
    chars: emptyChars(),
    toolNames: new Map(),
    toolMix: new Map(),
    baseline: null,
    metaSeen: false,
    plan: null,
    planAt: 0,
    planSource: null,
    currentTask: null,
    windowSetAt: 0
  }
}

/** A finite number from a history line. Absurd magnitudes (a broken write) count as 0, so the
 * panel never shows NaN or Infinity. 1e13 is above any token count and any time in ms. */
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e13 ? v : 0)
const addTo = (m: Map<number, number>, t: number, w: number): void => {
  if (w <= 0) return
  m.set(t, (m.get(t) ?? 0) + w)
}

/** Dollars per million input tokens and the share of it a cache read costs, from Anthropic's price
 * list. A version newer than the list counts as the newest one known. `prompt`: the request's input. */
function claudePrice(model: string | null, prompt: number): { input: number; read: number } {
  const m = (model ?? '').toLowerCase()
  const v = modelVersion(m)
  const from = (version: number): boolean => v !== null && v >= version
  if (m.includes('haiku')) return { input: !from(5.5) ? 1 : prompt > 100_000 ? 0.5 : 0.1, read: 0.1 }
  if (m.includes('sonnet')) return { input: from(5) ? 2 : 3, read: from(5.5) ? 0.05 : 0.1 }
  if (m.includes('fable') || m.includes('mythos')) return { input: from(5.2) ? 8 : 10, read: from(5.1) ? 0.025 : 0.1 }
  return { input: from(5.5) ? 4 : v !== null && v < 4.5 ? 15 : 5, read: from(5.5) ? 0.05 : 0.1 }
}

function touch(s: SessionState, t: number): void {
  if (!Number.isFinite(t)) return
  if (s.firstAt === null || t < s.firstAt) s.firstAt = t
  if (s.lastAt === null || t > s.lastAt) s.lastAt = t
}

function promptText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    if (content.some((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'tool_result')) return null
    const texts = content.flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text as string] : []))
    // Claude Code can put its own <system-reminder> block before the person's text.
    return texts.find((x) => x.trim() && !x.trimStart().startsWith('<')) ?? texts[0] ?? null
  }
  return null
}

const IMAGE_CHARS = 6000
const strLen = (v: unknown): number => (typeof v === 'string' ? v.length : v == null ? 0 : JSON.stringify(v).length)

function blocksLen(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return strLen(content)
  let n = 0
  for (const b of content) {
    if (b?.type === 'image') n += IMAGE_CHARS
    else if (typeof b?.text === 'string') n += b.text.length
    else n += strLen(b?.content ?? '')
  }
  return n
}

/** Which context part a tool result belongs to. */
export function toolKind(name: string | undefined): 'files' | 'commands' | 'search' | 'other' {
  const n = (name ?? '').toLowerCase()
  if (/^(read|edit|write|multiedit|notebookedit|apply_patch|read_file|write_file|view_file)$/.test(n)) return 'files'
  if (/^(bash|powershell|bashoutput|killshell|killbash|monitor|shell|shell_command|exec_command|local_shell|write_stdin|exec|js)$/.test(n)) return 'commands'
  if (/^(grep|glob|ls|websearch|webfetch|web_search|toolsearch|lsp)$/.test(n) || n.startsWith('mcp')) return 'search'
  return 'other'
}

/** Result text goes to the tool's parts, images to Images. */
function addResult(s: SessionState, content: unknown, mix: Mix): void {
  let text = 0
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === 'image' || b?.type === 'input_image') s.chars.images += IMAGE_CHARS
      else text += typeof b?.text === 'string' ? b.text.length : strLen(b?.content ?? b)
    }
  } else text = strLen(content)
  const parts = Object.entries(mix) as [keyof Mix, number][]
  const total = parts.reduce((sum, [, n]) => sum + n, 0)
  for (const [part, n] of parts) s.chars[part] += text * n / total
}

/** Remember a tool call's name and, for shell calls, what its commands did. */
function rememberCall(s: SessionState, id: unknown, name: unknown, input: unknown): void {
  if (typeof id !== 'string' || typeof name !== 'string') return
  s.toolNames.set(id, name)
  if (toolKind(name) !== 'commands') return
  const mix = name === 'exec' && typeof input === 'string' ? scriptMix(input) : (() => {
    const cmd = callCommand(input)
    return cmd === null ? null : commandMix(cmd)
  })()
  if (mix) s.toolMix.set(id, mix)
}

const mixOf = (s: SessionState, id: unknown): Mix => {
  const known = typeof id === 'string' ? s.toolMix.get(id) : undefined
  return known ?? { [toolKind(typeof id === 'string' ? s.toolNames.get(id) : undefined)]: 1 }
}

/** Size of a Claude line by context part. */
function countClaude(s: SessionState, r: Record<string, any>): void {
  const content = r.message?.content
  if (r.type === 'user') {
    if (typeof content === 'string') {
      s.chars.user += content.length
      return
    }
    if (!Array.isArray(content)) return
    for (const b of content) {
      if (b?.type === 'tool_result') addResult(s, b.content, mixOf(s, b.tool_use_id))
      else if (b?.type === 'image') s.chars.images += IMAGE_CHARS
      else if (typeof b?.text === 'string') s.chars.user += b.text.length
    }
    return
  }
  if (!Array.isArray(content)) return
  for (const b of content) {
    if (b?.type === 'text') s.chars.model += strLen(b.text)
    else if (b?.type === 'tool_use') {
      s.chars.model += strLen(b.input)
      rememberCall(s, b.id, b.name, b.input)
      if (b.name === 'TodoWrite') {
        const tasks = parsePlan(b.input)
        const at = parseTime(r.timestamp)
        if (tasks) setPlan(s, tasks, at)
      }
    }
  }
}

/** Size of a Codex history item by context part. */
function countCodexItem(s: SessionState, p: Record<string, any>): void {
  if (p?.type === 'message') {
    if (p.role === 'user' && Array.isArray(p.content)) {
      for (const b of p.content) {
        if (b?.type === 'input_image' || b?.type === 'image') s.chars.images += IMAGE_CHARS
        else s.chars.user += strLen(b?.text ?? '')
      }
    } else if (p.role === 'user') s.chars.user += blocksLen(p.content)
    else if (p.role === 'assistant') s.chars.model += blocksLen(p.content)
  } else if (p?.type === 'function_call' || p?.type === 'custom_tool_call') {
    s.chars.model += strLen(p.type === 'function_call' ? p.arguments : p.input)
    rememberCall(s, p.call_id, p.name, p.type === 'function_call' ? p.arguments : p.input)
  } else if (typeof p?.type === 'string' && p.type.endsWith('_output')) {
    const name = typeof p.call_id === 'string' ? s.toolNames.get(p.call_id) : undefined
    if (name === 'view_image') s.chars.images += IMAGE_CHARS
    else addResult(s, p.output, mixOf(s, p.call_id))
  }
}

const planStatus = (v: unknown): PlanTask['status'] =>
  v === 'completed' || v === 'done' ? 'completed' : v === 'in_progress' || v === 'inProgress' ? 'in_progress' : 'pending'

function setPlan(s: SessionState, tasks: PlanTask[], at: number, source: 'text' | 'tool' = 'tool'): void {
  if (at < s.planAt || (source === 'text' && s.planSource === 'tool')) return
  s.planAt = at
  s.planSource = source
  s.plan = tasks.some((t) => t.status !== 'completed') ? { tasks, at } : null
}

/** An ended or interrupted turn no longer has an active plan. Never invent completion marks. */
function endPlan(s: SessionState, at: number): void {
  if (at < s.planAt) return
  s.plan = null
  s.planAt = at
  s.planSource = null
  s.currentTask = null
}

/** Tasks from TodoWrite ({todos:[{content,status,activeForm}]}) or update_plan ({plan:[{step,status}]}). */
export function parsePlan(input: unknown): PlanTask[] | null {
  const obj = typeof input === 'string' ? (() => { try { return JSON.parse(input) } catch { return null } })() : input
  const list = (obj as any)?.todos ?? (obj as any)?.plan ?? (obj as any)?.steps
  if (!Array.isArray(list)) return null
  const tasks: PlanTask[] = []
  for (const t of list) {
    const content = typeof t?.content === 'string' ? t.content : typeof t?.step === 'string' ? t.step : ''
    if (!content.trim()) continue
    tasks.push({ content, status: planStatus(t.status), ...(typeof t.activeForm === 'string' ? { activeForm: t.activeForm } : {}) })
  }
  return tasks
}

function rememberPrompt(s: SessionState, text: string): void {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean || clean.startsWith('<') || clean.startsWith('# AGENTS.md')) return
  if (!s.firstPrompt) s.firstPrompt = clean.slice(0, 80)
  if (!s.parentId) {
    s.currentTask = clean.length > 140 ? clean.slice(0, 139) + '…' : clean
  }
}

/** A history time. Only an ISO string counts: other values could even throw in Date.parse. */
const parseTime = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN)

/** One Claude Code history line. */
export function addClaudeLine(s: SessionState, r: Record<string, any>): void {
  const t = parseTime(r.timestamp)
  if (!Number.isFinite(t)) return
  if (typeof r.cwd === 'string') {
    s.cwd = r.cwd
    s.root ??= r.cwd
  }
  if (r.type === 'system' && r.subtype === 'compact_boundary' && !s.parentId) {
    s.chars = emptyChars()
    // The exact size comes with the next reply. Until then: the system part plus what was kept.
    const kept = num(r.compactMetadata?.postTokens)
    if (kept > 0 && s.context !== null) {
      s.context = Math.min(s.context, (s.baseline ?? 0) + kept)
      s.contextAt = Math.max(s.contextAt, t)
    }
    return
  }
  if (r.type === 'system' && r.subtype === 'local_command' && typeof r.content === 'string' &&
      /^<local-command-stdout>Auto-compact window .* set to /.test(r.content)) s.windowSetAt = t
  if (!s.parentId && !r.isSidechain) {
    if (r.type === 'user' || r.type === 'assistant') countClaude(s, r)
    if (r.type === 'user' && Array.isArray(r.toolUseResult?.newTodos)) {
      const tasks = parsePlan({ todos: r.toolUseResult.newTodos })
      if (tasks) setPlan(s, tasks, t)
    }
    if ((r.type === 'assistant' && r.message?.stop_reason === 'end_turn') ||
        (r.type === 'system' && r.subtype === 'stop_hook_summary') ||
        (r.type === 'user' && promptText(r.message?.content)?.startsWith('[Request interrupted'))) endPlan(s, t)
  }
  if (r.type === 'user') {
    if (s.plan && s.lastAt !== null && t - s.lastAt >= INACTIVE_PLAN_MS && !r.isMeta &&
        !r.isSidechain && promptText(r.message?.content) !== null) endPlan(s, t)
    touch(s, t)
    s.lastInputAt = t
    // The summary after a compaction and the interruption mark are written by Claude Code.
    if (r.isMeta || r.isSidechain || r.isCompactSummary || s.parentId) return
    const text = promptText(r.message?.content)
    if (text !== null && !text.startsWith('[Request interrupted')) {
      s.prompts += 1
      rememberPrompt(s, text)
    }
    return
  }
  if (r.type !== 'assistant') return
  const m = r.message
  const u = m?.usage
  if (!u || typeof u !== 'object') return
  // Claude Code writes a "<synthetic>" reply with zero usage for errors such as a reached
  // usage limit. It was never sent to the model: keep the last real context and request count.
  if (typeof m.model === 'string' && m.model.startsWith('<')) return
  touch(s, t)
  const model: string | null = typeof m.model === 'string' ? m.model : s.model
  if (s.parentId || !r.isSidechain) {
    if (s.model !== null && model !== s.model) s.maxContext = 0
    s.model = model
  }
  const id: string = typeof m.id === 'string' ? m.id : String(r.uuid ?? t)
  let msg = s.msgs.get(id)
  if (!msg) {
    msg = { start: s.lastInputAt ?? t, first: t, last: t, input: 0, cacheRead: 0, cacheWrite: 0, cacheHour: 0, output: 0 }
    s.msgs.set(id, msg)
    s.requests += 1
  }
  msg.last = Math.max(msg.last, t)
  const next = {
    input: Math.max(msg.input, num(u.input_tokens)),
    cacheRead: Math.max(msg.cacheRead, num(u.cache_read_input_tokens)),
    cacheWrite: Math.max(msg.cacheWrite, num(u.cache_creation_input_tokens)),
    cacheHour: Math.max(msg.cacheHour, num(u.cache_creation?.ephemeral_1h_input_tokens)),
    output: Math.max(msg.output, num(u.output_tokens))
  }
  const d = {
    input: next.input - msg.input,
    cacheRead: next.cacheRead - msg.cacheRead,
    cacheWrite: next.cacheWrite - msg.cacheWrite,
    cacheHour: next.cacheHour - msg.cacheHour,
    output: next.output - msg.output
  }
  Object.assign(msg, next)
  s.tokens.input += d.input
  s.tokens.cacheRead += d.cacheRead
  s.tokens.cacheWrite += d.cacheWrite
  s.tokens.output += d.output
  // A cache write costs 1.25 of the input price for five minutes and 2 for an hour.
  const price = claudePrice(model, next.input + next.cacheRead + next.cacheWrite)
  const w = price.input * (d.input + 1.25 * d.cacheWrite + 0.75 * d.cacheHour + price.read * d.cacheRead + 5 * d.output)
  addTo(s.buckets, msg.first, w)
  if (!s.parentId && !r.isSidechain && msg.first >= s.contextAt) {
    s.contextAt = msg.first
    s.context = next.input + next.cacheRead + next.cacheWrite
    s.maxContext = Math.max(s.maxContext, s.context)
    if (s.baseline === null) s.baseline = Math.max(0, s.context - Math.round(s.chars.user / 3))
  }
}

/** One Codex history line. Limit readings go to readings. */
export function addCodexLine(s: SessionState, r: Record<string, any>, readings: Reading[]): void {
  const t = parseTime(r.timestamp)
  if (!Number.isFinite(t)) return
  const p = r.payload ?? {}
  touch(s, t)
  if (r.type === 'session_meta') {
    if (s.metaSeen) return
    s.metaSeen = true
    if (typeof p.cwd === 'string') s.cwd = p.cwd
    if (typeof p.id === 'string') s.sessionId = p.id
    // Codex subagent: own file, but counts toward the main chat (session_id is its id).
    const isSub = p.thread_source === 'subagent' || (p.source && typeof p.source === 'object' && 'subagent' in p.source)
    if (isSub && typeof p.session_id === 'string' && p.session_id !== p.id) s.parentId = p.session_id
    return
  }
  if (r.type === 'turn_context') {
    if (typeof p.model === 'string') s.model = p.model
    if (typeof p.cwd === 'string') s.cwd = p.cwd
    return
  }
  if (r.type === 'compacted') {
    s.chars = emptyChars()
    if (Array.isArray(p.replacement_history)) for (const item of p.replacement_history) countCodexItem(s, item)
    return
  }
  if (r.type === 'response_item') {
    countCodexItem(s, p)
    if ((p.type === 'function_call' || p.type === 'custom_tool_call') && /^(?:functions\.)?update_plan$/.test(p.name)) {
      const tasks = parsePlan(p.arguments ?? p.input)
      if (tasks) setPlan(s, tasks, t)
    }
    // Code mode: update_plan is called from inside the exec script.
    if (p.type === 'custom_tool_call' && p.name === 'exec' && typeof p.input === 'string' && p.input.includes('update_plan(')) {
      const tasks = parsePlan(codePlanArgs(p.input))
      if (tasks) setPlan(s, tasks, t)
    }
    if (p.type === 'message' && p.role === 'assistant') {
      if (p.phase === 'final_answer') endPlan(s, t)
      else if (p.phase === 'commentary' || !p.phase) {
        const body = Array.isArray(p.content) ? p.content.map((b: any) => b?.text ?? '').join('\n') : p.content
        const tasks = typeof body === 'string' ? textPlan(body) : null
        if (tasks) setPlan(s, tasks, t, 'text')
      }
    }
    if (typeof p.type === 'string' && p.type.endsWith('_output')) s.lastInputAt = t
    if (p.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
      const text = p.content
        .map((b: { text?: unknown }) => (typeof b?.text === 'string' ? b.text : ''))
        .find((x: string) => x.trim() && !x.trimStart().startsWith('<') && !x.startsWith('# AGENTS.md'))
      if (text) {
        s.codexUserItems += 1
        s.prompts = Math.max(s.codexUserEvents, s.codexUserItems)
        s.lastInputAt = t
        rememberPrompt(s, text)
      }
    }
    return
  }
  if (r.type === 'token_usage_record') {
    const u = p.usage ?? {}
    if (typeof p.model === 'string') s.model = p.model
    const input = num(u.input_tokens)
    const cached = Math.min(input, num(u.cached_input_tokens))
    const output = num(u.output_tokens)
    s.codexHasRecords = true
    s.requests += 1
    addTo(s.buckets, t, input - cached + 0.1 * cached + 8 * output)
    if (s.lastInputAt !== null && output > 0) s.speed.push({ at: t, tokens: output, seconds: (t - s.lastInputAt) / 1000 })
    s.lastInputAt = t
    return
  }
  if (r.type !== 'event_msg') return
  if (p.type === 'task_complete' || p.type === 'turn_complete' || p.type === 'turn_aborted') {
    endPlan(s, t)
    return
  }
  if (p.type === 'plan_update' || p.type === 'turn_plan_updated' || p.type === 'plan_updated') {
    const tasks = parsePlan(p)
    if (tasks) setPlan(s, tasks, t)
    return
  }
  if (p.type === 'task_started') {
    endPlan(s, t)
    if (num(p.model_context_window) > 0) s.contextWindow = num(p.model_context_window)
    s.lastInputAt = t
    return
  }
  if (p.type === 'user_message') {
    s.codexUserEvents += 1
    s.prompts = Math.max(s.codexUserEvents, s.codexUserItems)
    s.lastInputAt = t
    if (typeof p.message === 'string') rememberPrompt(s, p.message)
    return
  }
  if (p.type !== 'token_count') return
  s.lastInputAt = t
  const info = p.info
  if (info && typeof info === 'object') {
    if (num(info.model_context_window) > 0) s.contextWindow = num(info.model_context_window)
    const last = info.last_token_usage
    if (last) {
      s.context = num(last.total_tokens) || num(last.input_tokens) + num(last.output_tokens)
      s.maxContext = Math.max(s.maxContext, s.context)
      if (s.baseline === null) s.baseline = Math.max(0, num(last.input_tokens) - Math.round(s.chars.user / 3))
    }
    const tot = info.total_token_usage
    if (tot) {
      const cur = { input: num(tot.input_tokens), cached: num(tot.cached_input_tokens), output: num(tot.output_tokens) }
      s.tokens = { input: Math.max(0, cur.input - cur.cached), cacheRead: cur.cached, cacheWrite: 0, output: cur.output }
      const prev = s.codexPrevTotal ?? { input: 0, cached: 0, output: 0 }
      const dIn = Math.max(0, cur.input - prev.input)
      const dCached = Math.min(dIn, Math.max(0, cur.cached - prev.cached))
      const dOut = Math.max(0, cur.output - prev.output)
      addTo(s.fallbackBuckets, t, dIn - dCached + 0.1 * dCached + 8 * dOut)
      s.codexPrevTotal = cur
    }
  }
  const rl = p.rate_limits
  if (rl && typeof rl === 'object') {
    for (const w of [rl.primary, rl.secondary]) {
      if (!w || typeof w !== 'object') continue
      const minutes = num(w.window_minutes)
      const kind: LimitKind | null = minutes === 300 ? 'fiveHour' : minutes === 10080 ? 'week' : null
      if (!kind || !num(w.resets_at) || !Number.isFinite(w.used_percent)) continue
      readings.push({ agent: 'codex', sessionId: s.sessionId, kind, at: t, percent: num(w.used_percent), resetsAt: num(w.resets_at) * 1000 })
    }
  }
}

/** Limit readings Orca writes to orca-usage-readings.json. */
export function parseOrcaReadings(json: unknown): Reading[] {
  const out: Reading[] = []
  const series = (json as { series?: Record<string, { points?: unknown[] }> })?.series
  if (!series || typeof series !== 'object') return out
  for (const [key, s] of Object.entries(series)) {
    const [host, agent, , window] = key.split('|')
    if (host !== 'local' || (agent !== 'claude' && agent !== 'codex')) continue
    const kind: LimitKind | null = window === 'session' ? 'fiveHour' : window === 'weekly' ? 'week' : null
    if (!kind || !Array.isArray(s?.points)) continue
    for (const p of s.points) {
      if (!Array.isArray(p) || p.length < 3) continue
      const [at, percent, resetsAt] = p as number[]
      if (!num(at) || !num(resetsAt) || !Number.isFinite(percent)) continue
      out.push({ agent, kind, at: at * 1000, percent: num(percent), resetsAt: resetsAt * 1000 })
    }
  }
  return out
}

function speedOf(samples: { tokens: number; seconds: number }[]): number | null {
  const ok = samples.filter((x) => x.tokens >= 30 && x.seconds >= 1 && x.seconds < 3600)
  const tokens = ok.reduce((n, x) => n + x.tokens, 0)
  const seconds = ok.reduce((n, x) => n + x.seconds, 0)
  return seconds > 0 ? Math.round((tokens / seconds) * 10) / 10 : null
}

export function speedSamples(s: SessionState): { at: number; tokens: number; seconds: number }[] {
  if (s.agent === 'codex') return s.speed
  return [...s.msgs.values()].map((m) => ({ at: m.last, tokens: m.output, seconds: (m.last - m.start) / 1000 }))
}

/** `fromClaude`: the window Claude Code itself uses for this chat (see claude-window.ts). */
export function contextWindowFor(s: SessionState, override: number, fromClaude: number | null = null): number {
  if (override > 0) return override
  const model = (s.model ?? '').toLowerCase()
  // Codex reports the usable window itself (95% of the model's, or of model_context_window).
  if (s.contextWindow) return s.contextWindow
  // A bigger context than the window means it was changed during the chat: show the full model size.
  if (fromClaude) return (s.context ?? 0) > fromClaude ? Math.max(1_000_000, fromClaude) : fromClaude
  let window = model.includes('opus') || model.includes('[1m]') ? 1_000_000 : 200_000
  if (s.maxContext > window) window = 1_000_000
  return window
}

/** Claude Code compacts 33K before the end of its window; Codex at 90% of the configured window. */
const defaultCompactAt = (s: SessionState, window: number): number =>
  s.agent === 'claude' ? claudeCompactAt(window) : codexCompactAt(window)

const weightOf = (s: SessionState): Map<number, number> =>
  s.agent === 'codex' && !s.codexHasRecords ? s.fallbackBuckets : s.buckets

/** Splits used context: system from the first request, the rest by text size. */
export type ContextParts = { system: number } & Chars

/** Splits used context: system from the first request, the rest by content size. */
export function contextParts(s: SessionState): ContextParts {
  const used = s.context ?? 0
  const system = Math.min(used, s.baseline ?? 0)
  const rest = used - system
  const keys = Object.keys(s.chars) as (keyof Chars)[]
  const total = keys.reduce((n, k) => n + s.chars[k], 0)
  const out = { system, ...emptyChars() }
  if (total <= 0) {
    out.user = rest
    return out
  }
  let given = 0
  for (const k of keys) {
    out[k] = Math.round((rest * s.chars[k]) / total)
    given += out[k]
  }
  out.model += rest - given // rounding remainder
  return out
}

export type BuildInput = {
  sessions: SessionState[]
  readings: Reading[]
  titles: Map<string, string>
  now: number
  claudeWindow: number
  /** Claude Code's own window for a model in a chat folder, when it can be read. */
  claudeWindowFor?: (model: string | null, cwd: string | null, maxContext: number, s: SessionState) => number | null
  /** "Autocompact at" for a chat, when the model's limit is known. */
  windowChoiceFor?: (s: SessionState) => WindowChoiceView | null
  /** Tokens at which the agent compacts this chat, given its window (default: each agent's rule). */
  compactAtFor?: (s: SessionState, window: number) => number
  /** How many hours back a chat stays in the list. */
  recentHours: number
  history?: Map<string, History>
  openIds?: Set<string>
  doneAt?: Map<string, number>
  runningIds?: Set<string>
}

/** A chat can be copied into two folders (moved project): keep one copy. */
export function dedupe(sessions: SessionState[]): SessionState[] {
  const best = new Map<string, SessionState>()
  for (const s of sessions) {
    const key = `${s.agent}:${s.parentId ?? ''}:${s.sessionId}`
    const cur = best.get(key)
    if (!cur || s.requests > cur.requests || (s.requests === cur.requests && (s.lastAt ?? 0) > (cur.lastAt ?? 0))) best.set(key, s)
  }
  return [...best.values()]
}

export function buildChats(input: BuildInput): ChatView[] {
  const { readings, titles, now } = input
  const sessions = dedupe(input.sessions)
  const mains = sessions.filter((s) => !s.parentId)
  const subs = new Map<string, SessionState[]>()
  for (const s of sessions) if (s.parentId) subs.set(s.parentId, [...(subs.get(s.parentId) ?? []), s])

  const forAgent = (agent: AgentKind) => {
    const usage = sessions.filter((s) => s.agent === agent).map((s) => ({
      sessionId: s.sessionId, owner: s.parentId ?? s.sessionId, weights: weightOf(s)
    }))
    const compute = (kind: LimitKind) => allocateLimits(limitWindows(readings, agent, kind), usage, now)
    return { fiveHour: compute('fiveHour'), week: compute('week') }
  }
  const limits = { claude: forAgent('claude'), codex: forAgent('codex') }

  const since = now - input.recentHours * 3600_000
  return mains
    .filter((s) => (input.openIds?.has(s.sessionId) || (s.lastAt ?? 0) >= since) && (s.requests > 0 || s.prompts > 0 || s.context !== null))
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    .filter((s, i) => i < 100 || input.openIds?.has(s.sessionId))
    .map((s) => {
      const children = subs.get(s.sessionId) ?? []
      const history = input.history?.get(`${s.agent}:${s.sessionId}`)
      let subTokens = 0
      const tokens = { ...s.tokens }
      for (const c of children) {
        const t = c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite + c.tokens.output
        subTokens += t
        tokens.input += c.tokens.input
        tokens.cacheRead += c.tokens.cacheRead
        tokens.cacheWrite += c.tokens.cacheWrite
        tokens.output += c.tokens.output
      }
      const window = s.agent === 'claude'
        ? contextWindowFor(s, input.claudeWindow, input.claudeWindowFor?.(s.model, s.root ?? s.cwd, s.maxContext, s) ?? null)
        : contextWindowFor(s, 0)
      const reportedDone = (input.doneAt?.get(s.sessionId) ?? 0) >= (s.lastAt ?? Infinity)
      const inactive = s.lastAt !== null && now - s.lastAt >= INACTIVE_PLAN_MS && !input.runningIds?.has(s.sessionId)
      const hidePlan = reportedDone || inactive
      const samples = speedSamples(s).sort((a, b) => a.at - b.at)
      const view: ChatView = {
        key: `${s.agent}:${s.sessionId}`,
        agent: s.agent,
        sessionId: s.sessionId,
        title: titles.get(s.sessionId) || s.firstPrompt || s.project || s.sessionId.slice(0, 8),
        project: s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('\\') : s.project,
        model: s.model,
        firstAt: s.firstAt,
        lastAt: s.lastAt,
        prompts: s.prompts,
        requests: s.requests,
        context: s.context === null ? null : { used: s.context, window, compactAt: Math.min(window, input.compactAtFor?.(s, window) ?? defaultCompactAt(s, window)), percent: Math.min(100, Math.round((s.context / window) * 1000) / 10), parts: contextParts(s) },
        tokens: { ...tokens, total: tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output },
        subagentTokens: subTokens,
        speed: { recent: speedOf(samples.slice(-5)), session: speedOf(samples) },
        plan: hidePlan ? null : s.plan,
        ...(!hidePlan && !s.planSource && s.currentTask ? { currentTask: s.currentTask } : {}),
        ...((choice) => (choice ? { windowChoice: choice } : {}))(input.windowChoiceFor?.(s) ?? null),
        limits: {
          fiveHour: limits[s.agent].fiveHour(s.sessionId, history?.fiveHour),
          week: limits[s.agent].week(s.sessionId, history?.week)
        }
      }
      return view
    })
}
