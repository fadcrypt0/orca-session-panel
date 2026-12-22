// Session panel markup (HTML panel). renderPanel is pure: snapshot -> HTML string;
// start() wires it to Orca.
import { asLang, dec, detectLang, fmtAgoLang, fmtBytesLang, fmtInLang, fmtTokensIn, strings, type Lang } from './i18n'
import { focusedSessionIds } from './focus'
import { claudeCompactAt, windowPresets } from './claude-window'
import type { ChatView, LimitView, ResourcesView, Snapshot } from './protocol'

let lang: Lang = 'ru'
let T = strings.ru
/** Panel language; Russian by default (tests rely on it). */
export function setLang(l: Lang): void {
  lang = l
  T = strings[l]
}
export const getLang = (): Lang => lang

export type Tab = 'session' | 'resources'

export type Segment = { label: string; value: string; percent: number; color: string; reserve?: boolean }

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

export const fmtTokens = (n: number): string => fmtTokensIn(lang, n)

export const fmtPercent = (p: number): string =>
  `${dec(lang, p > 0 && p < 10 ? p.toFixed(1) : Math.round(p).toString())} %`

export function fmtTotal(p: number): string {
  const text = `≈ ${fmtPercent(p)}`
  return p >= 100 ? `${text} (${dec(lang, (p / 100).toFixed(1))} ${T.limitWord})` : text
}

/** "in 3 h 12 min", "in 4 d 5 h". */
export const fmtIn = (ms: number): string => fmtInLang(lang, ms)

const agentName = (c: ChatView): string => (c.agent === 'claude' ? 'Claude' : 'GPT')

/** The chat open in Orca: the focused workspace's agent, else the latest active chat. */
export function pickChat(chats: ChatView[], focusIds: string[]): ChatView | undefined {
  return chats.find((c) => focusIds.includes(c.sessionId)) ?? chats[0]
}

export function contextSegments(c: ChatView): Segment[] {
  const ctx = c.context
  if (!ctx) return []
  const pct = (n: number) => (n / ctx.window) * 100
  const p = ctx.parts
  // Like Claude Code's /context: free space ends where the agent compacts, the rest is its reserve.
  const compactAt = Math.min(ctx.window, ctx.compactAt ?? ctx.window)
  const free = Math.max(0, compactAt - ctx.used)
  const reserve = Math.max(0, ctx.window - Math.max(ctx.used, compactAt))
  const parts: [string, number, string][] = [
    [T.system, p.system, 'var(--c-system)'],
    [T.yourMessages, p.user, 'var(--c-user)'],
    [T.modelReplies, p.model, 'var(--c-model)'],
    [T.files, p.files, 'var(--c-files)'],
    [T.commands, p.commands, 'var(--c-commands)'],
    [T.search, p.search, 'var(--c-search)'],
    [T.images, p.images, 'var(--c-images)'],
    [T.otherTools, p.other, 'var(--c-misc)']
  ]
  return [
    // Empty categories are hidden to keep the list short.
    ...parts
      .filter(([, n], i) => i < 3 || n > 0)
      .map(([label, n, color]) => ({ label, value: fmtTokens(n), percent: pct(n), color })),
    { label: T.free, value: fmtTokens(free), percent: pct(free), color: '' },
    ...(reserve > 0 ? [{ label: T.compactReserve, value: fmtTokens(reserve), percent: pct(reserve), color: '', reserve: true }] : [])
  ]
}

export function limitSegments(limit: LimitView): Segment[] {
  const c = limit.current
  if (!c) return []
  // Growth sums can miss the total by a fraction: the rest counts as elsewhere.
  const mine = Math.min(c.chatPercent, c.percent)
  const local = Math.min(c.localPercent, c.percent - mine)
  const outside = Math.max(0, c.percent - mine - local)
  const segs: Segment[] = [
    { label: T.thisChat, value: '', percent: mine, color: 'var(--c-user)' },
    { label: T.otherLocal, value: '', percent: local, color: 'var(--c-other)' }
  ]
  if (outside >= 0.5) segs.push({ label: T.outside, value: '', percent: outside, color: 'var(--c-outside)' })
  segs.push({ label: T.left, value: '', percent: Math.max(0, 100 - c.percent), color: '' })
  return segs
}

/** "12 min ago", "2 h ago". */
export const fmtAgo = (ms: number): string => fmtAgoLang(lang, ms)

function bar(segments: Segment[]): string {
  const parts = segments
    .filter((s) => (s.color || s.reserve) && s.percent > 0)
    .map((s) =>
      s.reserve
        ? `<i class="reserve" style="margin-left:auto;width:${Math.min(100, s.percent).toFixed(2)}%"></i>`
        : `<i style="width:${Math.min(100, s.percent).toFixed(2)}%;background:${s.color}"></i>`
    )
    .join('')
  return `<div class="bar">${parts}</div>`
}

function legend(segments: Segment[]): string {
  return `<div class="legend">${segments
    .map(
      (s) => `<div class="row${s.color ? '' : ' free'}">
  <span class="dot${s.reserve ? ' reserve' : ''}" style="background:${s.color || (s.reserve ? '' : 'var(--free)')}"></span>
  <span class="name" title="${esc(s.label)}">${esc(s.label)}</span>
  <span class="val">${esc(s.value)}</span>
  <span class="pct">${fmtPercent(s.percent)}</span>
</div>`
    )
    .join('')}</div>`
}

function planSection(c: ChatView): string {
  const plan = c.plan
  if (!plan && c.currentTask) {
    return `<section><h2>${T.currentTask}</h2><div class="task">${esc(c.currentTask)}</div></section>`
  }
  if (!plan || !plan.tasks.some((t) => t.status !== 'completed')) return ''
  const done = plan.tasks.filter((t) => t.status === 'completed').length
  const items = plan.tasks
    .map((t) => {
      const mark = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '●' : '○'
      const text = t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content
      return `<li class="${t.status}"><span class="mark">${mark}</span><span>${esc(text)}</span></li>`
    })
    .join('')
  return `<section>
  <div class="head"><b>${T.plan}</b><span class="muted">${done} ${T.of} ${plan.tasks.length}</span></div>
  <ul class="plan">${items}</ul>
</section>`
}

/** "1 млн", "500 тыс." / "1M", "500K": round sizes as Claude Desktop shows them. */
function fmtSize(n: number): string {
  if (n >= 1_000_000 && n % 1_000_000 === 0) return lang === 'ru' ? `${n / 1_000_000} млн` : `${n / 1_000_000}M`
  return fmtTokensIn(lang, n, false)
}

/** The size as /autocompact takes it: "auto", "1M", "500k". */
const commandSize = (v: number | 'auto'): string => (v === 'auto' ? v : v % 1_000_000 === 0 ? `${v / 1_000_000}M` : `${v / 1000}k`)

/** "Autocompact at" like Claude Desktop. A running Claude chat keeps the window it started with when
 * the settings file changes (checked with /context); only /autocompact inside it changes that. The options come from the model's limit, so a new model
 * needs no change here. */
function windowRow(c: ChatView): string {
  const w = c.windowChoice
  if (!w || !c.context) return ''
  const used = c.context.used
  const sizes = windowPresets(w.limit)
  if (typeof w.chosen === 'number' && !sizes.includes(w.chosen)) sizes.push(w.chosen)
  sizes.sort((a, b) => b - a)
  const options = [
    `<option value="auto"${w.chosen === 'auto' ? ' selected' : ''}>${T.autoWindow} (${fmtSize(w.auto)})</option>`,
    ...sizes.map((v) => {
      // Codex applies it to new chats only, so nothing compacts right away there.
      const now = !w.newChatsOnly && claudeCompactAt(v) <= used
      return `<option value="${v}"${w.chosen === v ? ' selected' : ''}${now && w.chosen !== v ? ' disabled' : ''}>${fmtSize(v)}${now ? ` · ${T.compactsNow}` : ''}</option>`
    })
  ].join('')
  const note = w.lockedBy === 'env' ? T.setByEnv : w.lockedBy ? T.setByProject : w.newChatsOnly ? T.newChatsOnly : w.notHere ? `${T.openChatCommand} <code>/autocompact ${commandSize(w.chosen)}</code>` : ''
  return `<div class="acw"><span class="muted">${T.autocompactAt}</span><select id="acw" aria-label="${T.autocompactAt}" data-agent="${c.agent}" data-model="${esc(w.model)}"${w.lockedBy ? ' disabled' : ''}>${options}</select></div>${note ? `<p class="age muted">${note}</p>` : ''}`
}

function contextSection(c: ChatView): string {
  const ctx = c.context
  if (!ctx) return `<section><h2>${T.context}</h2><p class="muted">${T.noReply}</p></section>`
  const segs = contextSegments(c)
  return `<section>
  <h2>${T.context}</h2>
  <div class="head"><b>${T.used}: ${fmtPercent(ctx.percent)}</b><span class="muted">${fmtTokens(ctx.used)} / ${fmtTokens(ctx.window)}</span></div>
  ${bar(segs)}
  ${windowRow(c)}
  ${legend(segs)}
</section>`
}

function limitBlock(title: string, limit: LimitView, now: number): string {
  const total = limit.chatPercent
  const showTotal = total !== null && (!limit.current || total > limit.current.chatPercent)
  // Like Orca: the header shows what is left, the bar shows who used what.
  const head = limit.current
    ? `<div class="head"><b>${title}: ${T.leftLower} ${fmtPercent(Math.max(0, 100 - limit.current.percent))}</b><span class="muted">${T.reset} ${fmtIn(limit.current.resetsAt - now)}</span></div>`
    : `<div class="head"><b>${title}</b><span class="muted">${T.noReadings}</span></div>`
  const age = limit.current ? `<div class="age muted">${T.updated} ${fmtAgo(now - limit.current.at)}</div>` : ''
  const body = limit.current ? bar(limitSegments(limit)) + legend(limitSegments(limit)) + age : ''
  const totalRow =
    showTotal && total !== null
      ? `<div class="total"><span class="muted">${T.chatAllTime}</span><b>${fmtTotal(total)}</b></div>`
      : ''
  const note = limit.partial ? `<div class="age muted">${T.partial}</div>` : ''
  return `<div class="limit">${head}${body}${totalRow}${note}</div>`
}

function limitsSection(c: ChatView, now: number): string {
  return `<section>
  <h2>${lang === 'ru' ? `${T.limits} ${agentName(c)}` : `${agentName(c)} ${T.limits}`}</h2>
  ${limitBlock(T.fiveHours, c.limits.fiveHour, now)}
  ${limitBlock(T.week, c.limits.week, now)}
</section>`
}

/** 1.3 GB / 568 MB. */
export const fmtBytes = (b: number): string => fmtBytesLang(lang, b)

const fmtCpu = (c: number): string => `${c > 0 && c < 1 ? '&lt;1' : Math.round(c)} %`

function resourceRow(name: string, cpu: number, memory: number, cls: string, color = ''): string {
  const dot = color ? `<span class="dot" style="background:${color}"></span>` : '<span></span>'
  return `<div class="rrow ${esc(cls)}">${dot}<span class="name" title="${esc(name)}">${esc(name)}</span><span class="cpu">${fmtCpu(cpu)}</span><span class="mem">${fmtBytes(memory)}</span></div>`
}

export function renderResources(res: ResourcesView | null | undefined): string {
  if (res === undefined) return `<p class="muted center">${T.collecting}</p>`
  if (res === null) return `<p class="muted center">${T.noResources}</p>`
  const seg = (b: number) => (b / Math.max(1, res.host.total)) * 100
  const parts: Segment[] = [
    { label: 'Orca', value: fmtBytes(res.orca.memory), percent: seg(res.orca.memory), color: 'var(--c-user)' },
    { label: T.agents, value: fmtBytes(res.agents.memory), percent: seg(res.agents.memory), color: 'var(--c-teal)' },
    { label: T.otherTerminals, value: fmtBytes(res.other.memory), percent: seg(res.other.memory), color: 'var(--c-other)' }
  ]
  const rows = [
    ...res.workspaces.map(
      (w) =>
        resourceRow(w.name, w.cpu, w.memory, 'ws') +
        w.items.map((i) => resourceRow(i.name, i.cpu, i.memory, `item ${i.agent ?? ''}`)).join('')
    ),
    resourceRow('Orca', res.orca.cpu, res.orca.memory, 'ws')
  ].join('')
  return `<section>
  <div class="head"><b>${T.memory}: ${fmtBytes(res.total)}</b><span class="muted">${T.of} ${fmtBytes(res.host.total)}</span></div>
  ${bar(parts)}
  ${legend(parts).replace(/<span class="pct">[^<]*<\/span>/g, '<span class="pct"></span>')}
  <div class="head pc"><span class="muted">${T.wholePc} ${fmtBytes(res.host.used)} (${Math.round(res.host.percent)} %)</span></div>
</section>
<section>
  <div class="rrow th"><span></span><span>${T.name}</span><span class="cpu">${T.cpu}</span><span class="mem">${T.memoryCol}</span></div>
  ${rows}
</section>`
}

export function renderPanel(
  snap: Snapshot | null,
  focusIds: string[],
  now: number,
  tab: Tab = 'session',
  res?: ResourcesView | null
): string {
  const tabs = `<nav class="tabs"><button data-tab="session" class="${tab === 'session' ? 'on' : ''}">${T.tabSession}</button><button data-tab="resources" class="${tab === 'resources' ? 'on' : ''}">${T.tabResources}</button><button class="lang" id="lang" title="${T.langTitle}" aria-label="${T.langTitle}">${T.langButton}</button></nav>`
  const demo = snap?.demo ? `<p class="demo muted">${T.demo}</p>` : ''
  if (tab === 'resources') return tabs + demo + renderResources(res)
  return tabs + demo + renderSession(snap, focusIds, now)
}

function renderSession(snap: Snapshot | null, focusIds: string[], now: number): string {
  if (!snap || snap.loading) return `<p class="muted center">${T.readingHistory}</p>`
  if (snap.chats.length === 0) return `<p class="muted center">${T.noChats}</p>`
  const chat = pickChat(snap.chats, focusIds)
  if (!chat) return `<p class="muted center">${T.noChats}</p>`
  const about = [chat.title, chat.model].filter(Boolean).join(' · ')
  return `<div class="who"><span class="badge ${chat.agent}">${agentName(chat)}</span><span class="muted" title="${esc(about)}">${esc(about)}</span></div>
${snap.storageError ? `<p class="warning" role="status">${T.storageError}</p>` : ''}
${planSection(chat)}
${contextSection(chat)}
${limitsSection(chat, now)}`
}

/** Wires the panel to Orca; called from panel.html. */
export function start(): void {
  const app = document.getElementById('app') as HTMLElement
  let snap: Snapshot | null = null
  let focusIds: string[] = []
  let tab: Tab = 'session'
  let res: ResourcesView | null | undefined
  let lastHtml = ''
  let saved: Lang | null = null
  try {
    saved = asLang(localStorage.getItem('session-panel-lang'))
  } catch {
    saved = null
  }
  const env = (globalThis as { orca?: { env?: { locale?: string } } }).orca?.env
  let userLang: Lang = saved ?? detectLang(env?.locale, ...(navigator.languages ?? []), navigator.language)
  setLang(userLang)
  const tellWorker = (): void => void orca.plugin.request('lang.set', lang, { timeoutMs: 10_000 }).catch(() => {})

  const refreshResources = async (): Promise<void> => {
    if ((snap?.demo && snap.tab ? snap.tab : tab) !== 'resources') return
    try {
      res = await orca.plugin.request('resources.get', undefined, { timeoutMs: 30_000 })
    } catch {
      res = null
    }
    draw()
  }

  // While the "Autocompact at" list is open a redraw would close it. Its closing without a choice
  // sends no event, so the pause also ends by itself.
  let choosingUntil = 0
  let saveFailedUntil = 0
  const onSelect = (e: Event): boolean => (e.target as HTMLElement | null)?.id === 'acw'
  for (const type of ['pointerdown', 'keydown']) {
    app.addEventListener(type, (e) => {
      if (onSelect(e)) choosingUntil = (e as KeyboardEvent).key === 'Escape' ? 0 : Date.now() + 15_000
    })
  }
  app.addEventListener('focusout', (e) => { if (onSelect(e)) choosingUntil = 0 })

  const draw = (): void => {
    if (Date.now() < choosingUntil) return
    // Demo data carries its own language; the person's choice stays as it was.
    setLang(snap?.demo && snap.lang ? snap.lang : userLang)
    // A demo can ask for a tab (screenshots); the person's own choice stays as it was.
    const shown: Tab = snap?.demo && snap.tab ? snap.tab : tab
    const html = renderPanel(snap, focusIds, Date.now(), shown, res)
    if (html === lastHtml) return
    lastHtml = html
    app.innerHTML = html
    if (Date.now() < saveFailedUntil) document.querySelector('.acw')?.insertAdjacentHTML('afterend', `<p class="age warning">${T.saveFailed}</p>`)
    for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('nav.tabs button[data-tab]'))) {
      b.addEventListener('click', () => {
        tab = b.dataset.tab === 'resources' ? 'resources' : 'session'
        try {
          localStorage.setItem('session-panel-tab', tab)
        } catch {
          // Without storage the tab is not remembered.
        }
        draw()
        void refreshResources()
      })
    }
    document.getElementById('lang')?.addEventListener('click', () => {
      userLang = lang === 'ru' ? 'en' : 'ru'
      setLang(userLang)
      try {
        localStorage.setItem('session-panel-lang', userLang)
      } catch {
        // Without storage the language lasts while the panel is open.
      }
      tellWorker()
      draw()
    })
  }
  const refreshFocus = async (): Promise<void> => {
    try {
      focusIds = await focusedSessionIds(orca.host as unknown as Parameters<typeof focusedSessionIds>[0])
      draw()
    } catch {
      // Without access, auto picks the latest active chat.
    }
  }
  const refreshStats = async (): Promise<void> => {
    try {
      snap = await orca.plugin.request('stats.get', undefined, { timeoutMs: 120_000 })
      draw()
    } catch {
      // The worker will push numbers itself.
    }
  }

  // "Autocompact at": saved in the agent's own settings by the worker.
  app.addEventListener('change', (e) => {
    const select = e.target as HTMLSelectElement
    if (select.id !== 'acw') return
    const value = select.value === 'auto' ? 'auto' : Number(select.value)
    const agent = select.dataset.agent === 'codex' ? 'codex' : 'claude'
    select.disabled = true
    choosingUntil = 0
    void orca.plugin.request('window.set', { agent, model: select.dataset.model ?? '', value }, { timeoutMs: 30_000 })
      .then((r) => { saveFailedUntil = r.ok ? 0 : Date.now() + 10_000 }, () => { saveFailedUntil = Date.now() + 10_000 })
      .then(refreshStats)
      .then(() => {
        // Show the saved choice even when the numbers are the same as before.
        lastHtml = ''
        draw()
      })
  })
  orca.plugin.on('stats.changed', (payload) => {
    snap = payload
    draw()
    void refreshResources()
  })
  orca.on('workspace.changed', () => void refreshFocus())
  orca.on('agent.status.changed', () => {
    void refreshFocus()
    void refreshStats()
  })
  try {
    tab = localStorage.getItem('session-panel-tab') === 'resources' ? 'resources' : 'session'
    // The chat picker was removed; drop its old saved choice.
    localStorage.removeItem('session-panel-choice')
  } catch {
    // Without storage the panel opens on its first tab.
  }
  // Refreshes reset countdowns every 30 seconds.
  setInterval(() => draw(), 30_000)
  // Resources refresh every 5 seconds, only on their tab.
  setInterval(() => void refreshResources(), 5_000)
  draw()
  tellWorker()
  void refreshFocus()
  void refreshStats()
  void refreshResources()
}
