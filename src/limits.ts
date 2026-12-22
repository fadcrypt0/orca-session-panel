import type { AgentKind, LimitView } from './protocol'

export type LimitKind = 'fiveHour' | 'week'
export type Reading = {
  agent: AgentKind
  kind: LimitKind
  at: number
  percent: number
  resetsAt: number
  /** Only provider readings from a transcript identify the chat that received them. */
  sessionId?: string
}

const MINUTE = 60_000
const RESET_DRIFT = 2 * MINUTE
type Point = { at: number; percent: number; sessionId?: string }
type LimitWindow = { start: number; end: number; points: Point[] }
type Current = NonNullable<LimitView['current']>
type Saved = Current & { firstReadingAt: number }
export type History = Record<LimitKind, Saved[]>
export const emptyHistory = (): History => ({ fiveHour: [], week: [] })

/** Ignore malformed or incompatible saved values. The store never needs messages or titles. */
export function readHistory(value: unknown): History {
  const result = emptyHistory()
  for (const kind of ['fiveHour', 'week'] as const) {
    const list = (value as History | null)?.[kind]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item) continue
      const { at, resetsAt, percent, chatPercent, localPercent, outsidePercent, firstReadingAt } = item
      if (![at, resetsAt, percent, chatPercent, localPercent, outsidePercent].every(Number.isFinite)) continue
      if (at <= 0 || resetsAt <= at || percent > 100 || chatPercent < 0 || chatPercent > percent) continue
      if (localPercent < 0 || outsidePercent < 0 || Math.abs(chatPercent + localPercent + outsidePercent - percent) > 0.02) continue
      const first = Number.isFinite(firstReadingAt) && firstReadingAt <= at ? firstReadingAt : at
      result[kind].push({ at, resetsAt, percent, chatPercent, localPercent, outsidePercent, firstReadingAt: first })
    }
  }
  return result
}

export function limitWindows(readings: Reading[], agent: AgentKind, kind: LimitKind): LimitWindow[] {
  const length = (kind === 'fiveHour' ? 300 : 10080) * MINUTE
  const list = readings
    .filter((r) => r.agent === agent && r.kind === kind && r.at < r.resetsAt && r.percent >= 0 && r.percent <= 100)
    .sort((a, b) => a.resetsAt - b.resetsAt)
  const windows: LimitWindow[] = []
  let cur: LimitWindow | undefined
  for (const r of list) {
    if (!cur || r.resetsAt - cur.end > RESET_DRIFT) {
      cur = { start: r.resetsAt - length, end: r.resetsAt, points: [] }
      windows.push(cur)
    } else {
      cur.end = r.resetsAt
      cur.start = cur.end - length
    }
    cur.points.push({ at: r.at, percent: r.percent, ...(r.sessionId ? { sessionId: r.sessionId } : {}) })
  }
  for (const w of windows) w.points.sort((a, b) => a.at - b.at || a.percent - b.percent)
  return windows
}

type Usage = { sessionId: string; owner: string; weights: Map<number, number> }
type Spend = { at: number; owner: string; weight: number }
type Share = { percent: number }
type Split = { shares: Map<string, Share>; local: number; last: Point }

/** Consume each request exactly once, including requests stamped at the same time as
 * their reading. Keep pending weights through flat (rounded) readings until a rise. */
function splitWindow(win: LimitWindow, events: Spend[]): Split {
  const shares = new Map<string, Share>()
  const pending = new Map<string, number>()
  let index = 0, weight = 0, peak = 0, local = 0
  events.sort((a, b) => a.at - b.at)
  for (const point of win.points) {
    while (index < events.length && events[index].at <= point.at) {
      const e = events[index++]
      if (!shares.has(e.owner)) shares.set(e.owner, { percent: 0 })
      pending.set(e.owner, (pending.get(e.owner) ?? 0) + e.weight)
      weight += e.weight
    }
    if (point.percent <= peak) continue
    const delta = point.percent - peak
    peak = point.percent
    if (!weight) continue
    local += delta
    for (const [id, w] of pending) shares.get(id)!.percent += delta * w / weight
    pending.clear()
    weight = 0
  }
  const last = win.points[win.points.length - 1]
  // A corrected reading can decrease. Never allocate more than the reported total.
  if (peak > last.percent) {
    for (const share of shares.values()) share.percent *= last.percent / peak
    local *= last.percent / peak
  }
  return { shares, local, last }
}

const r2 = (x: number): number => Math.round(x * 100) / 100

/** The provider rotated the start of this window out of its history. Only allocate
 * growth after the saved sample. Replaying earlier requests would move old usage
 * between chats each time a new request arrived. */
function continueWindow(win: LimitWindow, events: Spend[], owner: string, saved: Saved): Current {
  const later = win.points.filter((p) => p.at > saved.at)
  if (!later.length) return saved
  const tail = splitWindow({ ...win, points: [saved, ...later] }, events.filter((e) => e.at > saved.at))
  const scale = saved.percent > tail.last.percent ? tail.last.percent / saved.percent : 1
  const mine = tail.shares.get(owner)?.percent ?? 0
  const chatPercent = r2(saved.chatPercent * scale + mine)
  const localPercent = r2(saved.localPercent * scale + tail.local - mine)
  return {
    at: tail.last.at, resetsAt: win.end, percent: tail.last.percent,
    chatPercent, localPercent, outsidePercent: r2(Math.max(0, tail.last.percent - chatPercent - localPercent))
  }
}

/** A chat can switch accounts mid-turn. Match requests to the following provider
 * reading in that file, independently for each period, before sharing any growth. */
export function allocateLimits(windows: LimitWindow[], usage: Usage[], now: number) {
  const hints = new Map<string, { at: number; win: LimitWindow }[]>()
  const spends = new Map<LimitWindow, Spend[]>()
  /** Every request of a chat, and whether a reading was taken after it in its window. */
  const requests = new Map<string, { at: number; weight: number; read: boolean }[]>()
  for (const win of windows) {
    spends.set(win, [])
    for (const p of win.points) {
      if (!p.sessionId) continue
      const list = hints.get(p.sessionId) ?? []
      list.push({ at: p.at, win })
      hints.set(p.sessionId, list)
    }
  }
  for (const list of hints.values()) list.sort((a, b) => a.at - b.at)
  for (const { sessionId, owner, weights } of usage) {
    const list = hints.get(sessionId) ?? []
    let index = 0
    const mine = requests.get(owner) ?? []
    requests.set(owner, mine)
    for (const [at, weight] of [...weights].sort(([a], [b]) => a - b)) {
      while (index < list.length && list[index].at < at) index++
      const valid = (w: LimitWindow) => at >= w.start && at < w.end
      const match = [list[index]?.win, list[index - 1]?.win].find((w) => w && valid(w))
        ?? windows.find(valid)
      if (match) spends.get(match)!.push({ at, owner, weight })
      mine.push({ at, weight, read: !!match && at <= match.points[match.points.length - 1].at })
    }
  }
  const splits = windows.map((win) => ({ win, ...splitWindow(win, spends.get(win)!) }))
  return (owner: string, history: Saved[] = []): LimitView => {
    const live: Current[] = []
    const preferred = hints.get(owner)?.at(-1)?.win
    for (const { win, shares, local, last } of splits) {
      const mine = shares.get(owner)
      const previous = history.findIndex((x) => Math.abs(x.resetsAt - win.end) <= RESET_DRIFT)
      let current: Current = {
        at: last.at, resetsAt: win.end, percent: last.percent,
        chatPercent: r2(mine?.percent ?? 0),
        localPercent: r2(Math.max(0, local - (mine?.percent ?? 0))),
        outsidePercent: r2(Math.max(0, last.percent - local))
      }
      // One replaceable entry per reset, never add the same window twice on reload.
      const firstReadingAt = win.points[0].at
      if (previous >= 0) {
        const saved = history[previous]
        if (saved.at > last.at || (win.end <= now && saved.at === last.at)) current = saved
        else if (saved.firstReadingAt < firstReadingAt || !mine) {
          current = continueWindow(win, spends.get(win)!, owner, saved)
          history[previous] = { ...current, firstReadingAt: saved.firstReadingAt }
        } else history[previous] = { ...current, firstReadingAt }
      } else if (mine) history.push({ ...current, firstReadingAt })
      if (current.resetsAt > now) live.push(current)
    }
    for (const saved of history) {
      if (saved.resetsAt > now && !live.some((x) => x.resetsAt === saved.resetsAt)) live.push(saved)
    }
    const current = live.find((x) => x.resetsAt === preferred?.end) ?? live.sort((a, b) => b.at - a.at)[0] ?? null
    // Readings Orca has dropped since still count: their result is in the saved history.
    const length = windows.length ? windows[0].end - windows[0].start : 0
    let total = 0, covered = 0
    for (const { at, weight, read } of requests.get(owner) ?? []) {
      total += weight
      if (read || history.some((x) => at <= x.at && at >= x.resetsAt - length)) covered += weight
    }
    return {
      current,
      chatPercent: history.length ? r2(history.reduce((sum, x) => sum + x.chatPercent, 0)) : null,
      partial: covered < total * 0.95
    }
  }
}

/** Single-chat calculation with the same distribution as the batch path. */
export function limitView(windows: LimitWindow[], chat: Map<number, number>, all: Map<number, number>, now: number): LimitView {
  const others = new Map<number, number>()
  for (const [at, value] of all) if (value > (chat.get(at) ?? 0)) others.set(at, value - (chat.get(at) ?? 0))
  return allocateLimits(windows, [
    { sessionId: 'chat', owner: 'chat', weights: chat },
    { sessionId: 'other', owner: 'other', weights: others }
  ], now)('chat')
}
