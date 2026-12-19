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
