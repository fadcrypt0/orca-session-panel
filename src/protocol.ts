// Contract between the panel (src/view.ts) and the worker (src/worker.ts).
// The plugin only reads agent history files on disk and never calls a model, so it spends no tokens.

export type AgentKind = 'claude' | 'codex'

/** Usage of one limit (5 hours or week) for one chat. */
export type LimitView = {
  /** Approximate share of the limit this chat used in total (can exceed 100
   *  across several windows); null when unknown. */
  chatPercent: number | null
  /** true when part of the chat ran with no limit readings. */
  partial: boolean
  /** Current window: total used, this chat's part, and reset time. */
  current: {
    percent: number
    resetsAt: number
    /** When the last reading was taken. */
    at: number
    /** Window percent split: this chat, other local chats, elsewhere (phone, web, other machines). */
    chatPercent: number
    localPercent: number
    outsidePercent: number
  } | null
}

export type PlanTask = { content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }

export type ChatView = {
  key: string
  agent: AgentKind
  sessionId: string
  title: string
  project: string
  model: string | null
  firstAt: number | null
  lastAt: number | null
  /** User messages. */
  prompts: number
  /** Model requests. */
  requests: number
  context: {
    used: number
    window: number
    /** Tokens at which the agent compacts the chat (Claude Code: window - 33K; Codex: 90% of its window). */
    compactAt: number
    percent: number
    /** Approximate breakdown of used context (tokens, sums to used). */
    parts: { system: number; user: number; model: number; files: number; commands: number; search: number; images: number; other: number }
  } | null
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number; total: number }
  /** Subagent tokens (already in tokens). */
  subagentTokens: number
  speed: { recent: number | null; session: number | null }
  limits: { fiveHour: LimitView; week: LimitView }
  /** Latest agent plan (TodoWrite in Claude, update_plan in Codex). */
  plan: { tasks: PlanTask[]; at: number } | null
  /** An active GPT request when the assistant hasn't supplied a plan. */
  currentTask?: string
  /** "Autocompact at" for this chat's model, when its limit is known. */
  windowChoice?: WindowChoiceView
}

export type WindowChoiceView = {
  /** Model id as the agent's settings name it. */
  model: string
  chosen: number | 'auto'
  /** What "auto" means for this model. */
  auto: number
  /** The largest window the model allows. */
  limit: number
  /** A project setting or CLAUDE_CODE_AUTO_COMPACT_WINDOW overrides the choice (Claude). */
  lockedBy?: 'project' | 'env'
  /** This chat still works with the size it started with. */
  notHere?: boolean
  /** Codex reads the setting when a chat starts. */
  newChatsOnly?: boolean
}

export type Snapshot = {
  updatedAt: number
  chats: ChatView[]
  /** While the first history read runs. */
  loading: boolean
  /** The chat is usable even if Orca's private storage is temporarily unavailable. */
  storageError?: boolean
  /** Demo mode: made up data for screenshots. */
  demo?: boolean
  /** Demo mode only: the language to draw in. */
  lang?: 'ru' | 'en'
  /** Demo mode only: the tab to draw, for screenshots of the Resources tab. */
  tab?: 'session' | 'resources'
}

/** Resource monitor (like Orca's Resources window): memory in bytes, CPU in %. */
export type ResourceRow = { name: string; agent: string | null; cpu: number; memory: number }
export type ResourcesView = {
  collectedAt: number
  host: { total: number; used: number; percent: number }
  orca: { cpu: number; memory: number }
  agents: { cpu: number; memory: number }
  other: { memory: number }
  /** Orca + agents + terminals. */
  total: number
  workspaces: (ResourceRow & { items: ResourceRow[] })[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Resource snapshot (orca diagnostics memory); null if Orca returned none. */
    'resources.get': { output: ResourcesView | null }
    /** Current numbers for recent chats. */
    'stats.get': { output: Snapshot }
    /** Panel language, so the status bar uses it too. */
    'lang.set': { input: 'ru' | 'en'; output: void }
    /** Demo mode with made up data (for screenshots); a language turns it on in that language. */
    'demo.set': { input: boolean | 'ru' | 'en' | 'ru:resources' | 'en:resources'; output: void }
    /** Saves "Autocompact at" in the agent's own settings (Claude settings.json, Codex config.toml). */
    'window.set': { input: { agent: AgentKind; model: string; value: number | 'auto' }; output: { ok: boolean } }
  }
  interface PluginPanelEvents {
    /** The worker pushes new numbers when something changes. */
    'stats.changed': Snapshot
  }
}
