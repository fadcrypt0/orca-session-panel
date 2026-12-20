import { assert, test } from 'orca/testing'
import { UsageHistory } from '../src/history'
import { allocateLimits, limitWindows, readHistory, type LimitKind, type Reading } from '../src/limits'
import { addClaudeLine, addCodexLine, buildChats, contextWindowFor, newSession } from '../src/stats'
import { codePlanArgs, textPlan } from '../src/plan'
import { commandMix, scriptMix } from '../src/commands'
import { demoSnapshot } from '../src/demo'
import { renderPanel } from '../src/view'

const start = Date.UTC(2026, 0, 1)
const at = (s: number) => start + s * 1000
const iso = (s: number) => new Date(at(s)).toISOString()
const usage = (owner: string, seconds: number[]) => ({
  sessionId: owner, owner, weights: new Map(seconds.map((s) => [at(s), 1]))
})
const read = (s: number, percent: number, reset = 18000, sessionId?: string, kind: LimitKind = 'fiveHour'): Reading =>
  ({ agent: 'codex', kind, at: at(s), percent, resetsAt: at(reset), sessionId })
const allocate = (readings: Reading[], sessions: ReturnType<typeof usage>[], now = 100) =>
  allocateLimits(limitWindows(readings, 'codex', 'fiveHour'), sessions, at(now))

test('requests in the same minute do not steal earlier growth or get counted twice', () => {
  const calc = allocate([read(1, 20), read(10, 22), read(10, 22), read(30, 25), read(35, 26)],
    [usage('a', [10]), usage('b', [25])])
  assert.equal(calc('a').current?.chatPercent, 2)
  assert.equal(calc('b').current?.chatPercent, 3)
  assert.equal(calc('b').current?.outsidePercent, 21)
  assert.equal(calc('b').current?.localPercent, 2)
})

test('flat readings carry small requests until the next rise, later work is partial', () => {
  const calc = allocate([read(1, 1), read(12, 1), read(32, 2)], [usage('a', [10]), usage('b', [20, 40])])
  assert.equal(calc('a').chatPercent, 0.5)
  assert.equal(calc('b').chatPercent, 0.5)
  assert.equal(calc('b').partial, true)
})

test('a gap followed by new readings cannot redistribute earlier work between chats', () => {
  const a = readHistory(null).fiveHour
  const b = readHistory(null).fiveHour
  const initial = allocate([read(15, 6), read(45, 14)], [usage('a', [14]), usage('b', [44])])
  initial('a', a)
  initial('b', b)
  const sessions = [usage('a', [14]), usage('b', [44, 80])]
  const after = allocate([read(81, 16)], sessions)
  assert.equal(after('a', a).chatPercent, 6)
  assert.equal(after('b', b).chatPercent, 10)
  const more = allocate([read(81, 16), read(90, 18)], sessions)
  assert.equal(more('a', a).chatPercent, 6)
  assert.equal(more('b', b).chatPercent, 10)
  assert.equal(more('b', b).current?.outsidePercent, 2)
})

test('two overlapping profiles and a mid-chat switch use the right weekly reset', () => {
  const readings = [read(1, 12, 602000, 'a', 'week'), read(20, 14, 602000, 'a', 'week'),
    read(21, 3, 601000, 'b', 'week'), read(35, 4, 601000, 'a', 'week'),
    read(45, 6, 601000, 'b', 'week'), read(50, 16, 602000, 'c', 'week')]
  const calc = allocateLimits(limitWindows(readings, 'codex', 'week'),
    [usage('a', [12, 30]), usage('b', [40]), usage('c', [48])], at(60))
  assert.equal(calc('a').chatPercent, 3)
  assert.equal(calc('a').current?.percent, 6)
  assert.equal(calc('a').current?.chatPercent, 1)
  assert.equal(calc('b').current?.chatPercent, 2)
  assert.equal(calc('c').current?.percent, 16)
  assert.equal(calc('c').current?.chatPercent, 2)
})

test('both periods survive reopening, missing readings and a five hour rollover', async () => {
  const disk = new Map<string, string>()
  let writes = 0
  const store = {
    async get(key: string) { return JSON.parse(disk.get(key) ?? 'null') },
    async set(key: string, value: unknown) { disk.set(key, JSON.stringify(value)); writes++ }
  }
  const a = newSession('codex', 'example', 'project')
  const b = newSession('codex', 'other', 'project')
  for (const s of [a, b]) {
    s.prompts = 1
    s.lastAt = at(30)
    s.fallbackBuckets.set(at(10), 1)
  }
  const keys = ['codex:example', 'codex:other']
  const input = { sessions: [a, b], titles: new Map<string, string>(), now: at(100), claudeWindow: 0, recentHours: 48 }
  const readings = [read(20, 8), read(20, 2, 604800, 'example', 'week')]
  const first = new UsageHistory()
  await first.load(store, keys)
  const chats = buildChats({ ...input, readings, history: first.byChat })
  assert.equal(chats.find((c) => c.key === keys[1])?.limits.fiveHour.chatPercent, 4)
  assert.equal(chats.find((c) => c.key === keys[0])?.limits.week.chatPercent, 1)
  assert.ok(await first.save(store))
  assert.equal(writes, 2)
  assert.ok(!JSON.stringify([...disk]).includes('example'))
  const next = new UsageHistory()
  await next.load(store, keys)
  const history = next.byChat
  buildChats({ ...input, readings, history })
  const [reopened] = buildChats({ ...input, readings: [], history })
  assert.equal(reopened.limits.fiveHour.current?.chatPercent, 4)
  assert.equal(reopened.limits.week.current?.chatPercent, 1)
  await next.save(store)
  assert.equal(writes, 2)
  a.fallbackBuckets.set(at(18020), 1)
  const [after] = buildChats({ ...input, now: at(18100), readings: [read(18030, 3, 36000)], history })
  assert.equal(after.limits.fiveHour.current?.chatPercent, 3)
  assert.equal(after.limits.fiveHour.chatPercent, 7)
  assert.equal(after.limits.week.current?.chatPercent, 1)
})

test('bad storage data and a temporary read failure cannot overwrite real history', async () => {
  assert.deepEqual(readHistory({ fiveHour: [null, {}, { percent: 300 }] }), { fiveHour: [], week: [] })
  const history = new UsageHistory()
  const store = { async get() { throw new Error('busy') }, async set() { throw new Error('unexpected write') } }
  assert.equal(await history.load(store, ['chat']), false)
  assert.equal(history.byChat.size, 0)
  assert.equal(await history.save(store), true)
})

test('old open sessions remain visible, GPT uses the window Codex reports', () => {
  const s = newSession('codex', 'old', 'project')
  s.contextWindow = 258400
  s.model = 'gpt-6.3-astra'
  s.context = 129200
  s.lastAt = start
  const [chat] = buildChats({ sessions: [s], readings: [], titles: new Map(), now: at(900000),
    recentHours: 48, openIds: new Set(['old']), claudeWindow: 0 })
  assert.equal(chat.context?.percent, 50)
  s.contextWindow = 828400
  assert.equal(contextWindowFor(s, 0), 828400)
})

test('GPT progress lists only come from the assistant and disappear with the final answer', () => {
  const s = newSession('codex', 'a', 'project')
  const message = (role: string, phase: string, text: string) => addCodexLine(s, {
    type: 'response_item', timestamp: iso(10), payload: { type: 'message', role, phase, content: [{ text }] }
  }, [])
  const progress = '- Готово · Найти\n- В работе · Исправить\n- Дальше · Проверить'
  message('user', 'commentary', progress)
  assert.equal(s.plan?.tasks.length, undefined)
  message('assistant', 'commentary', progress)
  assert.deepEqual(s.plan?.tasks.map((t) => t.status), ['completed', 'in_progress', 'pending'])
  message('assistant', 'final_answer', progress)
  assert.equal(s.plan, null)
  assert.equal(textPlan('- choices\n- suggestions'), null)
  assert.equal(textPlan('Plan\n1. First\n2. Second')?.length, 2)
  assert.equal(textPlan('- [x] One\n- [ ] Two')?.[0].status, 'completed')
})

test('a GPT request without a plan shows one real task only while active', () => {
  const s = newSession('codex', 'a', 'project')
  const state = { sessions: [s], readings: [], titles: new Map<string, string>(), now: at(30), claudeWindow: 0, recentHours: 48 }
  addCodexLine(s, { type: 'event_msg', timestamp: iso(1), payload: { type: 'user_message', message: 'Check <example>' } }, [])
  const [c] = buildChats(state)
  assert.equal(c.plan, null)
  assert.equal(c.currentTask, 'Check <example>')
  const html = renderPanel({ chats: [c], loading: false, updatedAt: start }, [], start)
  assert.ok(html.includes('Текущая задача') && html.includes('Check &lt;example&gt;'))
  assert.equal(buildChats({ ...state, doneAt: new Map([['a', at(2)]]) })[0].currentTask, undefined)
  addCodexLine(s, { type: 'event_msg', timestamp: iso(3), payload: { type: 'task_complete' } }, [])
  assert.equal(buildChats(state)[0].currentTask, undefined)
})

test('an abandoned plan expires after a day without a closing record, a running one stays visible', () => {
  const s = newSession('claude', 'unfinished', 'project')
  addClaudeLine(s, { type: 'user', timestamp: iso(0), message: { content: 'Example' } })
  addClaudeLine(s, { type: 'assistant', timestamp: iso(1), message: {
    usage: { input_tokens: 100 }, content: [{ type: 'tool_use', name: 'TodoWrite',
      input: { todos: [{ content: 'Check', status: 'in_progress' }] } }]
  } })
  const state = { sessions: [s], readings: [], titles: new Map<string, string>(), now: at(90000), claudeWindow: 0, recentHours: 48 }
  assert.equal(buildChats(state)[0].plan, null)
  assert.equal(buildChats({ ...state, runningIds: new Set([s.sessionId]) })[0].plan?.tasks[0].status, 'in_progress')
  addClaudeLine(s, { type: 'user', timestamp: iso(90000), message: { content: 'New task' } })
  assert.equal(buildChats(state)[0].plan, null)
})

test('Codex tool plans win over commentary and clear on completion, interruption or a new turn', () => {
  for (const type of ['task_complete', 'turn_aborted', 'task_started']) {
    const s = newSession('codex', 'a', 'project')
    addCodexLine(s, { type: 'response_item', timestamp: iso(1), payload: { type: 'custom_tool_call',
      name: 'functions.update_plan', input: { plan: [{ step: 'First', status: 'in_progress' }] } } }, [])
    addCodexLine(s, { type: 'response_item', timestamp: iso(2), payload: { type: 'message', role: 'assistant',
      phase: 'commentary', content: '- Done: X\n- Next: Y' } }, [])
    assert.equal(s.plan?.tasks[0].content, 'First')
    addCodexLine(s, { type: 'event_msg', timestamp: iso(3), payload: { type } }, [])
    assert.equal(s.plan, null)
  }
})

test('Codex code mode: update_plan inside an exec script fills the plan, computed arguments are ignored', () => {
  const s = newSession('codex', 'a', 'project')
  const script = `const r = await tools.exec_command({cmd: 'ls'});
// plan
await tools.update_plan({
  explanation: "Start",
  plan: [
    { step: 'Read the code', status: 'completed' },
    { step: "Fix the \\"bug\\"", status: \`in_progress\` }, // trailing comma
    { step: \`Test it\`, status: 'pending', },
  ],
});`
  addCodexLine(s, { type: 'response_item', timestamp: iso(1), payload: { type: 'custom_tool_call', name: 'exec', input: script } }, [])
  assert.deepEqual(s.plan?.tasks.map((t) => [t.content, t.status]), [
    ['Read the code', 'completed'], ['Fix the "bug"', 'in_progress'], ['Test it', 'pending']
  ])
  assert.equal(codePlanArgs('await tools.update_plan({ plan: steps })'), null)
  assert.equal(codePlanArgs('await tools.update_plan({ plan: [{ step: `${x}`, status: "pending" }] })'), null)
  assert.equal(codePlanArgs('tools.update_plan(makePlan())'), null)
})

test('Claude clears completed results and stale plans at end_turn, including before usage arrives', () => {
  const s = newSession('claude', 'a', 'project')
  const todo = (sec: number, status: string) => addClaudeLine(s, { timestamp: iso(sec), type: 'user',
    toolUseResult: { newTodos: [{ content: 'First', status }] } })
  todo(1, 'in_progress')
  assert.ok(s.plan)
  todo(2, 'completed')
  assert.equal(s.plan, null)
  todo(3, 'in_progress')
  addClaudeLine(s, { timestamp: iso(4), type: 'assistant', message: { stop_reason: 'end_turn' } })
  todo(2, 'in_progress')
  assert.equal(s.plan, null)
  const snap = demoSnapshot(start, 'ru')
  for (const task of snap.chats[0].plan!.tasks) task.status = 'completed'
  assert.ok(!renderPanel(snap, [], start).includes('class="plan"'))
})

test('commands that read files or search count like Read and Grep, for GPT and Claude alike', () => {
  assert.deepEqual(commandMix('Get-Content -LiteralPath a.md | Select-Object -First 5'), { files: 1 })
  assert.deepEqual(commandMix("cd src && rg -n 'a|b' . | head"), { search: 1 })
  assert.deepEqual(commandMix('Set-Location x\n$t = Get-Content b\nGet-ChildItem -Recurse\ngit -C repo show HEAD:a\nnpm test'),
    { files: 2, search: 1, commands: 1 })
  assert.deepEqual(commandMix('"C:\\Windows\\powershell.exe" -Command \'Get-Content x\''), { files: 1 })
  // A long run of flags must not make the shell prefix check backtrack.
  const started = Date.now()
  commandMix('bash ' + '--a-b '.repeat(40) + 'x')
  assert.ok(Date.now() - started < 200)
  const script = 'store("ps",`async (cmd)=>{await tools.exec_command({cmd})}`);await eval(load("ps"))(`rg -n foo src\nGet-Content a.ts`);' +
    'await tools.exec_command({cmd:"git status"})'
  assert.deepEqual(scriptMix(script), { search: 1, files: 1, commands: 1 })

  // One GPT call with a search and a read, one Claude Bash call that reads a file.
  const g = newSession('codex', 'g', 'p')
  addCodexLine(g, { type: 'response_item', timestamp: iso(1), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c1',
    input: 'await tools.exec_command({cmd:`rg -n x .\nGet-Content a`})' } }, [])
  addCodexLine(g, { type: 'response_item', timestamp: iso(2), payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'x'.repeat(1000) } }, [])
  assert.equal(g.chars.search, 500)
  assert.equal(g.chars.files, 500)
  assert.equal(g.chars.commands, 0)
  const c = newSession('claude', 'c', 'p')
  addClaudeLine(c, { timestamp: iso(1), type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat README.md' } }] } })
  addClaudeLine(c, { timestamp: iso(2), type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'y'.repeat(300) }] } })
  assert.equal(c.chars.files, 300)
})

test('Claude also shows the current request while it works without a plan', () => {
  const s = newSession('claude', 'c', 'project')
  const state = { sessions: [s], readings: [], titles: new Map<string, string>(), now: at(30), claudeWindow: 0, recentHours: 48 }
  addClaudeLine(s, { timestamp: iso(1), type: 'user', message: { content: 'Fix the panel' } })
  assert.equal(buildChats(state)[0].currentTask, 'Fix the panel')
  addClaudeLine(s, { timestamp: iso(2), type: 'assistant', message: { stop_reason: 'end_turn', content: [] } })
  assert.equal(buildChats(state)[0].currentTask, undefined)
})

test('the open chat comes from the focused workspace, not the busiest agent elsewhere', async () => {
  const { focusedSessionIds } = await import('../src/focus')
  const agents = [{ sessionId: 'mine', ws: 'w1' }, { sessionId: 'other', ws: 'w2' }]
  const host = (context: unknown, fail = false) => ({
    call: async (method: string, params?: any) => {
      if (method === 'workspace.readContext') {
        if (fail) throw new Error('down')
        return context
      }
      return { agents: agents.filter((a) => !params?.workspaceId || a.ws === params.workspaceId) }
    }
  })
  assert.deepEqual(await focusedSessionIds(host({ workspaceId: 'w1' })), ['mine'])
  assert.deepEqual(await focusedSessionIds(host({ workspaceId: 'w3' })), ['mine', 'other'], 'no agent there: all')
  assert.deepEqual(await focusedSessionIds(host(null)), ['mine', 'other'], 'no workspace focused: all')
  assert.deepEqual(await focusedSessionIds(host(null, true)), ['mine', 'other'], 'Orca cannot say: all')
})

test('demo mode can draw the Resources tab for screenshots, with made up data only', async () => {
  const { mockHost, mountWorker } = await import('orca/testing')
  const worker = await mountWorker(await import('../src/worker'), { host: mockHost({ results: {
    'agents.list': () => ({ agents: [] }), 'agent.listSessions': () => ({ sessions: [], truncated: false }),
    'statusBar.update': () => null, 'workspace.readContext': () => null } }) })
  try {
    await worker.request('demo.set', 'en:resources')
    const snap = (await worker.request('stats.get')) as { demo?: boolean; tab?: string; lang?: string }
    assert.equal(snap.demo, true)
    assert.equal(snap.tab, 'resources')
    assert.equal(snap.lang, 'en')
    const res = (await worker.request('resources.get')) as { workspaces: unknown[] } | null
    assert.ok(res && res.workspaces.length > 0, 'demo resources')
    await worker.request('demo.set', 'en')
    assert.equal(((await worker.request('stats.get')) as { tab?: string }).tab, undefined)
    await worker.request('demo.set', false)
  } finally {
    await worker.deactivate()
  }
})

test('a usage-limit error reply does not reset the context to zero', () => {
  const s = newSession('claude', 'c', 'project')
  addClaudeLine(s, { timestamp: iso(1), type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', content: [],
    usage: { input_tokens: 10, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 1000, output_tokens: 50 } } })
  addClaudeLine(s, { timestamp: iso(2), type: 'assistant', message: { id: 'x1', model: '<synthetic>', stop_reason: 'stop_sequence',
    content: [{ type: 'text', text: "You've hit your limit" }], usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } })
  assert.equal(s.context, 401_010)
  assert.equal(s.model, 'claude-opus-5-5')
  assert.equal(s.requests, 1)
})

test('the Claude context window is the one Claude Code reports: settings, else its auto rule', async () => {
  const { claudeWindow, catalogLimits } = await import('../src/claude-window')
  const limits = catalogLimits({ catalog: { config: { models: [
    { id: 'claude-opus-5-5', runtime: { max_input_tokens: 1_000_000 } },
    { id: 'claude-sonnet-5-5', runtime: { max_input_tokens: 1_000_000 } },
    { id: 'claude-haiku-5-5', runtime: { max_input_tokens: 200_000 } }] } } })
  const user = { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 1_000_000 } } }
  const w = (model: string, ...project: unknown[]) => claudeWindow(model, { settings: [user, ...project], limits })
  assert.equal(w('claude-sonnet-5-5'), 400_000, 'auto on a 1M model is 400K, as Orca shows')
  assert.equal(w('claude-opus-5-5'), 1_000_000, 'set with /autocompact')
  assert.equal(w('claude-opus-5-5[1m]'), 1_000_000)
  assert.equal(w('claude-haiku-5-5'), 200_000, 'auto on a smaller model is its own limit')
  assert.equal(w('claude-sonnet-5-5', { autoCompactWindow: '600k' }), 600_000, 'project settings win')
  assert.equal(w('claude-opus-5-5', { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 'auto' } } }), 400_000)
  assert.equal(w('claude-sonnet-5-5', { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2M' } }), 1_000_000, 'never above the model limit')
  assert.equal(w('claude-unknown-9'), null, 'unknown model: the caller keeps its fallback')
  assert.equal(w('<synthetic>'), null)

  const s = newSession('claude', 'c', 'p')
  s.model = 'claude-sonnet-5-5'
  s.context = 183_700
  s.maxContext = 183_700
  const [chat] = buildChats({ sessions: [s], readings: [], titles: new Map(), now: Date.now(), claudeWindow: 0, recentHours: 48,
    openIds: new Set(['c']), claudeWindowFor: (model) => w(model ?? '') })
  assert.equal(chat.context?.window, 400_000)
  assert.equal(chat.context?.percent, 45.9)
})

test('"Autocompact at": options from the model limit, saved like /autocompact, other settings untouched', async () => {
  const { withWindow, claudeWindowChoice, windowPresets } = await import('../src/claude-window')
  const { withCodexWindow, codexChosen, codexLimits } = await import('../src/codex-window')
  assert.deepEqual(windowPresets(1_000_000), [1_000_000, 500_000, 400_000, 300_000, 200_000])
  assert.deepEqual(windowPresets(200_000), [200_000])
  assert.deepEqual(windowPresets(872_000), [872_000, 500_000, 400_000, 300_000, 200_000])

  const original = '{\n    "theme": "dark",\n    "hooks": { "Stop": [] },\n    "modelSettings": { "claude-opus-5-5": { "autoCompactWindow": 1000000, "effortLevel": "high" } }\n}\n'
  const set = JSON.parse(withWindow(original, 'claude-sonnet-5-5', 500_000))
  assert.equal(set.modelSettings['claude-sonnet-5-5'].autoCompactWindow, 500_000)
  assert.equal(set.modelSettings['claude-opus-5-5'].effortLevel, 'high')
  assert.deepEqual(set.hooks, { Stop: [] })
  assert.ok(withWindow(original, 'x', 'auto').startsWith('{\n    "theme"'), 'keeps the indent')
  const auto = JSON.parse(withWindow(original, 'claude-opus-5-5', 'auto'))
  assert.deepEqual(auto.modelSettings, { 'claude-opus-5-5': { effortLevel: 'high' } })
  assert.equal(JSON.parse(withWindow('{"modelSettings":{"m":{"autoCompactWindow":1}}}', 'm', 'auto')).modelSettings, undefined)
  assert.throws(() => withWindow('{broken', 'm', 400_000), undefined, 'a broken file is never replaced')
  assert.equal(JSON.parse(withWindow(null, 'm', 400_000)).modelSettings.m.autoCompactWindow, 400_000)

  const limits = new Map([['claude-sonnet-5-5', 1_000_000]])
  assert.deepEqual(claudeWindowChoice('claude-sonnet-5-5', {}, [], limits), { model: 'claude-sonnet-5-5', chosen: 'auto', auto: 400_000, limit: 1_000_000 })
  assert.equal(claudeWindowChoice('claude-sonnet-5-5', { modelSettings: { 'claude-sonnet-5-5': { autoCompactWindow: '500k' } } }, [], limits)?.chosen, 500_000)
  assert.equal(claudeWindowChoice('claude-sonnet-5-5', {}, [{ autoCompactWindow: 300_000 }], limits)?.lockedBy, 'project')
  assert.equal(claudeWindowChoice('claude-new-6', {}, [], limits), null, 'unknown limit: no choice offered')

  const toml = 'notify = ["x"]\r\nmodel = "gpt-6.3-astra"\r\nsandbox_mode = "workspace-write"\r\n[tools.update_plan]\r\nenabled = true\r\n'
  const with500 = withCodexWindow(toml, 500_000)
  assert.equal(with500, 'notify = ["x"]\r\nmodel = "gpt-6.3-astra"\r\nmodel_context_window = 500000\r\nsandbox_mode = "workspace-write"\r\n[tools.update_plan]\r\nenabled = true\r\n')
  assert.equal(codexChosen(with500), 500_000)
  assert.equal(withCodexWindow(with500, 872_000).includes('model_context_window = 872000\r\n'), true)
  assert.equal(withCodexWindow(with500, 'auto'), toml)
  assert.equal(codexChosen(toml), 'auto')
  assert.equal(withCodexWindow('[a]\nb = 1\n', 300_000), 'model_context_window = 300000\n[a]\nb = 1\n', 'top-level key goes before tables')
  assert.deepEqual([...codexLimits({ models: [{ slug: 'gpt-6.3-astra', context_window: 272000, max_context_window: 872000 }, { slug: 'x' }] })],
    [['gpt-6.3-astra', { auto: 272_000, limit: 872_000, percent: 95 }]])
})

test('the panel draws "Autocompact at" like Claude Desktop', async () => {
  const { renderPanel } = await import('../src/view')
  const c = newSession('claude', 'c', 'p')
  c.model = 'claude-opus-5-5'
  c.context = 393_500
  c.maxContext = 393_500
  const [chat] = buildChats({ sessions: [c], readings: [], titles: new Map(), now: Date.now(), claudeWindow: 0, recentHours: 48,
    openIds: new Set(['c']), claudeWindowFor: () => 1_000_000,
    windowChoiceFor: () => ({ model: 'claude-opus-5-5', chosen: 1_000_000, auto: 400_000, limit: 1_000_000 }) })
  const html = renderPanel({ chats: [chat], loading: false, updatedAt: Date.now() }, ['c'], Date.now())
  assert.ok(html.includes('Автосжатие при'))
  assert.ok(html.includes('<option value="1000000" selected>1 млн</option>'), html.match(/<select[\s\S]*?<\/select>/)?.[0])
  assert.ok(html.includes('<option value="500000">500 тыс.</option>'))
  assert.ok(html.includes('<option value="400000" disabled>400 тыс. · сжатие начнётся сразу</option>'))
  assert.ok(html.includes('Автоматически (400 тыс.)'))
})

test('free context ends where the agent compacts, like /context: Claude 33K early, Codex at 90%', async () => {
  const { claudeCompactAt } = await import('../src/claude-window')
  const { codexCompactAt, codexCompactLimit, codexLimits } = await import('../src/codex-window')
  // Claude Code docs: auto 400K compacts at about 367K, 1M at about 967K.
  assert.equal(claudeCompactAt(400_000), 367_000)
  assert.equal(claudeCompactAt(1_000_000), 967_000)
  // Codex reports 95% of the configured window and compacts at 90% of it (openai/codex ModelInfo).
  assert.equal(codexCompactAt(828_400), 784_800, '872K window')
  assert.equal(codexCompactAt(258_400), 244_800, '272K window')
  assert.equal(codexCompactAt(475_000), 450_000, '500K window')
  assert.equal(codexCompactAt(828_400, 95, 600_000), 600_000, 'model_auto_compact_token_limit only lowers it')
  assert.equal(codexCompactAt(828_400, 95, 900_000), 784_800)
  assert.equal(codexCompactLimit('model = "x"\nmodel_auto_compact_token_limit = 600_000 # mine\n'), 600_000)
  assert.equal(codexCompactLimit('model = "x"\n'), null)
  assert.equal(codexLimits({ models: [{ slug: 'm', context_window: 1, effective_context_window_percent: 90 }] }).get('m')?.percent, 90)

  const claude = newSession('claude', 'c', 'p')
  claude.model = 'claude-sonnet-5-5'
  claude.context = 100_000
  const gpt = newSession('codex', 'g', 'p')
  gpt.model = 'gpt-6.3-astra'
  gpt.context = 100_000
  gpt.contextWindow = 828_400
  const chats = buildChats({ sessions: [claude, gpt], readings: [], titles: new Map(), now: Date.now(), claudeWindow: 0, recentHours: 48,
    openIds: new Set(['c', 'g']), claudeWindowFor: () => 400_000 })
  const byId = new Map(chats.map((c) => [c.sessionId, c]))
  assert.equal(byId.get('c')?.context?.compactAt, 367_000)
  assert.equal(byId.get('c')?.context?.window, 400_000, 'the window itself stays what Claude Code and Orca show')
  assert.equal(byId.get('g')?.context?.compactAt, 784_800)
  assert.equal(byId.get('g')?.context?.window, 828_400)

  const html = renderPanel({ chats: [byId.get('c')!], loading: false, updatedAt: Date.now() }, ['c'], Date.now())
  const row = (name: string) => html.match(new RegExp(`${name}</span>\\s*<span class="val">([^<]*)</span>\\s*<span class="pct">([^<]*)</span>`))?.slice(1)
  assert.deepEqual(row('Свободно'), ['267,0 тыс.', '67 %'], html)
  assert.deepEqual(row('Запас до сжатия'), ['33,0 тыс.', '8,3 %'])
  assert.ok(html.includes('class="reserve" style="margin-left:auto;width:8.25%"'), 'the reserve sits at the end of the bar')
  assert.match(html, /100[,0]* тыс\. \/ 400[,0]* тыс\./)
})

test('every window and compaction point matches what Claude Code /context printed for that model', async () => {
  const { catalogLimits, claudeWindowInfo } = await import('../src/claude-window')
  // The catalog as Claude Code caches it: 4.6 models list 1M, Haiku 4.5 lists 200K.
  const limits = catalogLimits({ catalog: { config: { models: [
    ...['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-8', 'claude-opus-4-6', 'claude-sonnet-4-6']
      .map((id) => ({ id, runtime: { max_input_tokens: 1_000_000 } })),
    { id: 'claude-haiku-4-5-20251001', runtime: { max_input_tokens: 200_000 } }] } } })
  const info = (model: string, setting?: unknown, wide = false) =>
    claudeWindowInfo(model, { settings: setting === undefined ? [] : [{ modelSettings: { [model.replace(/\[1m\]$/, '')]: { autoCompactWindow: setting } } }], limits }, wide)
  // [model, chosen, "[1m]", window, free space ends at] from `claude -p /context --model ...`
  const cases: [string, unknown, boolean, number, number][] = [
    ['claude-sonnet-5-5', undefined, false, 400_000, 367_000],
    ['claude-haiku-5-5', undefined, false, 400_000, 367_000],
    ['claude-fable-5-2', undefined, false, 400_000, 367_000],
    ['claude-opus-5-5', 'auto', false, 400_000, 367_000],
    ['claude-opus-5-5', 1_000_000, false, 1_000_000, 967_000],
    ['claude-opus-5-5', '300k', false, 300_000, 267_000],
    ['claude-opus-5-5', 250_000, false, 250_000, 217_000],
    ['claude-sonnet-4-6', undefined, false, 200_000, 167_000],
    ['claude-opus-4-6', undefined, false, 200_000, 167_000],
    ['claude-opus-4-6[1m]', undefined, false, 1_000_000, 1_000_000],
    ['claude-sonnet-4-6', undefined, true, 1_000_000, 1_000_000],
    ['claude-opus-4-6[1m]', '1m', false, 1_000_000, 967_000],
    ['claude-haiku-4-5-20251001', undefined, false, 200_000, 200_000],
    ['claude-haiku-4-5-20251001', '150k', false, 150_000, 117_000],
    ['claude-haiku-4-5-20251001', '200k', false, 200_000, 167_000],
    ['claude-opus-5-5', '200', false, 200_000, 167_000],
    ['claude-opus-5-5', 50_000, false, 100_000, 67_000]
  ]
  for (const [model, setting, wide, window, compactAt] of cases)
    assert.deepEqual(info(model, setting, wide), { window, compactAt }, `${model} ${String(setting)}${wide ? ' [1m]' : ''}`)
})
