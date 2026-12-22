// Bugs found by checking the panel against real transcripts, one test each.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { canonicalModel, claudeWindow, claudeWindowChoice, openChatWindowInfo, withWindow } from '../src/claude-window'
import { codexChosen, codexCompactLimit, withCodexWindow } from '../src/codex-window'
import { fmtBytesLang, fmtInLang, fmtTokensIn } from '../src/i18n'
import { allocateLimits, limitWindows, type History } from '../src/limits'
import { codePlanArgs } from '../src/plan'
import type { ChatView } from '../src/protocol'
import { readSettings, settingAt, withSetting } from '../src/running'
import { renderPanel } from '../src/view'
import { addClaudeLine, buildChats, contextWindowFor, newSession, type SessionState } from '../src/stats'

const root = path.join(os.tmpdir(), `sp fixes ${process.pid}`)
const claudeHome = path.join(root, '.claude')
const codexHome = path.join(root, '.codex')
process.env.CLAUDE_CONFIG_DIR = claudeHome
process.env.CODEX_HOME = codexHome
process.env.ORCA_USER_DATA_PATH = path.join(root, 'orca')

const T0 = Date.parse('2026-12-13T10:00:00.000Z')
const iso = (sec: number): string => new Date(T0 + sec * 1000).toISOString()
const say = (sec: number, content: unknown, more = {}) => ({ type: 'user', timestamp: iso(sec), message: { content }, ...more })
const reply = (sec: number, id: string, context: number, model = 'claude-opus-5-5', more = {}) => ({ type: 'assistant', timestamp: iso(sec),
  message: { id, model, content: [], usage: { input_tokens: context, output_tokens: 0 } }, ...more })
const weight = (s: SessionState) => [...s.buckets.values()].reduce((a, b) => a + b, 0)
const chatOf = (s: SessionState, more = {}) => buildChats({ sessions: [s], readings: [], titles: new Map(), now: T0 + 3600_000, claudeWindow: 0, recentHours: 48, ...more })[0]

test('a compaction summary and "[Request interrupted]" are not the person\'s request', () => {
  const s = newSession('claude', 'c', 'p')
  addClaudeLine(s, say(1, 'Fix the panel'))
  addClaudeLine(s, { type: 'system', subtype: 'compact_boundary', timestamp: iso(2), compactMetadata: {} })
  addClaudeLine(s, say(3, 'This session is being continued from a previous conversation', { isCompactSummary: true }))
  assert.equal(chatOf(s).currentTask, 'Fix the panel')
  assert.equal(s.prompts, 1)
  addClaudeLine(s, say(4, [{ type: 'text', text: '[Request interrupted by user]' }]))
  assert.equal(chatOf(s).currentTask, undefined)
  assert.equal(s.prompts, 1)
})

test('a request behind a <system-reminder> block is still the current task', () => {
  const s = newSession('claude', 'c', 'p')
  addClaudeLine(s, say(1, [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'Fix the panel' }]))
  assert.equal(chatOf(s).currentTask, 'Fix the panel')
})

test('the context drops right after a compaction, the next reply brings the exact number', () => {
  const s = newSession('claude', 'c', 'p')
  addClaudeLine(s, reply(1, 'm1', 60_000))
  addClaudeLine(s, reply(2, 'm2', 900_000))
  addClaudeLine(s, { type: 'system', subtype: 'compact_boundary', timestamp: iso(3), compactMetadata: { preTokens: 900_000, postTokens: 20_000 } })
  assert.equal(s.context, 80_000)
  addClaudeLine(s, reply(2, 'm2', 900_000))
  assert.equal(s.context, 80_000, 'a repeated old line does not bring the old number back')
  addClaudeLine(s, reply(5, 'm3', 78_000))
  assert.equal(s.context, 78_000)
})

test('the window follows the current context and model, not the biggest context of the chat', () => {
  const s = newSession('claude', 'c', 'p')
  addClaudeLine(s, reply(1, 'm1', 350_000))
  addClaudeLine(s, reply(2, 'm2', 50_000))
  assert.equal(contextWindowFor(s, 0, 300_000), 300_000, 'a smaller window was chosen after compaction')
  addClaudeLine(s, reply(3, 'm3', 60_000, 'claude-haiku-4-5'))
  assert.equal(contextWindowFor(s, 0), 200_000, 'the new model never held more than 200K')
  addClaudeLine(s, reply(4, 'm4', 9_000, 'claude-opus-5-5', { isSidechain: true }))
  assert.equal(s.model, 'claude-haiku-4-5', 'a side chain does not change the chat model')
})

test('the panel offers /autocompact only for a chat that still works with another size', () => {
  const html = (windowChoice: object) => {
    const s = newSession('claude', 'c', 'p')
    addClaudeLine(s, reply(1, 'm1', 1000))
    const chat = { ...chatOf(s), windowChoice: { model: 'm', chosen: 'auto', auto: 400_000, limit: 1_000_000, ...windowChoice } } as ChatView
    return renderPanel({ chats: [chat], loading: false, updatedAt: T0 }, ['c'], T0)
  }
  assert.ok(!html({}).includes('/autocompact'))
  assert.ok(html({ notHere: true }).includes('<code>/autocompact auto</code>'))
  assert.ok(html({ notHere: true, chosen: 1_000_000 }).includes('<code>/autocompact 1M</code>'))
  assert.ok(html({ notHere: true, chosen: 500_000 }).includes('<code>/autocompact 500k</code>'))
  assert.ok(!html({ newChatsOnly: true }).includes('/autocompact'))
  assert.ok(html({ lockedBy: 'env' }).includes('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))
})

test('an open chat after the setting changed: every case as /context printed it', () => {
  const limits = new Map([['claude-opus-5-6', 1_000_000], ['claude-opus-4-6', 1_000_000]])
  const src = (v: unknown, model = 'claude-opus-5-6') => ({ settings: [{ modelSettings: { [model]: { autoCompactWindow: v } } }], limits })
  const w = (then: unknown, now: unknown) => openChatWindowInfo('claude-opus-5-6', src(then), src(now))?.window
  assert.deepEqual([w('auto', 1_000_000), w('auto', 600_000), w('auto', 300_000), w('auto', 'auto')], [1_000_000, 1_000_000, 1_000_000, 400_000])
  assert.deepEqual([w(600_000, 1_000_000), w(1_000_000, 300_000), w(1_000_000, 'auto')], [600_000, 1_000_000, 1_000_000])
  assert.equal(openChatWindowInfo('claude-opus-4-6', src('auto', 'claude-opus-4-6'), src(150_000, 'claude-opus-4-6'))?.window, 200_000)
})

test('an open chat keeps the window it started with, by the remembered setting changes', () => {
  const size = (n: number) => ({ theme: 'dark', modelSettings: { m: { autoCompactWindow: n, effortLevel: 'high' }, x: { effortLevel: 'low' } } })
  let list = withSetting([], size(300_000), 100)
  list = withSetting(list, { ...size(300_000), theme: 'light' }, 150)
  assert.deepEqual(list, [{ at: 100, value: { modelSettings: { m: { autoCompactWindow: 300_000 } } } }], 'other settings are neither kept nor a change')
  list = withSetting(list, size(600_000), 200)
  const at = (since: number) => (settingAt(list, since) as any).modelSettings.m.autoCompactWindow
  assert.deepEqual([50, 199, 200].map(at), [300_000, 300_000, 600_000])
  assert.deepEqual(readSettings(JSON.parse(JSON.stringify(list))), list)
  assert.deepEqual(readSettings([null, 1, { at: 'x', value: {} }]), [])
  assert.equal(readSettings('garbage').length, 0)
})

test('request weights follow the price list: model, cache reads and one hour cache writes', () => {
  const cost = (model: string, usage: object) => {
    const s = newSession('claude', 'c', 'p')
    addClaudeLine(s, { type: 'assistant', timestamp: iso(1), message: { id: 'm', model, usage } })
    return Math.round(weight(s) * 1000) / 1000
  }
  const input = { input_tokens: 1000 }
  assert.deepEqual(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001']
    .map((m) => cost(m, input)), [8000, 10_000, 4000, 5000, 2000, 3000, 100, 1000])
  assert.equal(cost('claude-haiku-5-5', { input_tokens: 200_000 }), 100_000, 'Haiku 5.5 costs more over 100K')
  assert.equal(cost('claude-opus-5-5', { cache_read_input_tokens: 1000 }), 200)
  assert.equal(cost('claude-opus-4-8', { cache_read_input_tokens: 1000 }), 500)
  assert.equal(cost('claude-opus-5-5', { cache_creation_input_tokens: 1000 }), 5000)
  assert.equal(cost('claude-opus-5-5', { cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000 } }), 8000)
  assert.equal(cost('claude-opus-5-5', { output_tokens: 1000 }), 20_000)
})

test('project settings are looked up where the chat started, not where a command moved it', () => {
  const s = newSession('claude', 'c', 'p')
  addClaudeLine(s, { ...reply(1, 'm1', 10), cwd: '/work' })
  addClaudeLine(s, { ...reply(2, 'm2', 10), cwd: '/work/src' })
  const asked: (string | null)[] = []
  chatOf(s, { claudeWindowFor: (_: string, cwd: string | null) => { asked.push(cwd); return null } })
  assert.deepEqual(asked, ['/work'])
})

test('usage saved earlier counts as measured after Orca drops its readings', () => {
  const HOUR = 3600_000
  const old = T0 - 100 * HOUR
  const saved: History = { week: [], fiveHour: [{ at: old + HOUR, resetsAt: old + 3 * HOUR, percent: 10, chatPercent: 10, localPercent: 0, outsidePercent: 0, firstReadingAt: old }] }
  const windows = limitWindows([{ agent: 'claude', kind: 'fiveHour', at: T0, percent: 5, resetsAt: T0 + HOUR }], 'claude', 'fiveHour')
  const view = (weights: [number, number][]) => allocateLimits(windows, [{ sessionId: 'c', owner: 'c', weights: new Map(weights) }], T0)('c', [...saved.fiveHour])
  assert.equal(view([[old + 1, 10], [T0 - 1, 1]]).partial, false)
  assert.equal(view([[old + 2 * HOUR, 10], [T0 - 1, 1]]).partial, true, 'work after the last saved reading is still unmeasured')
})

test('CLAUDE_CODE_AUTO_COMPACT_WINDOW beats every setting and its bare number means tokens', () => {
  const limits = new Map([['claude-opus-5-5', 1_000_000]])
  const w = (...settings: unknown[]) => claudeWindow('claude-opus-5-5', { settings, limits })
  const env = (v: string) => ({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: v } })
  assert.equal(w({ ...env('300k'), modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 500_000 } } }), 300_000)
  assert.equal(w(env('300k'), { autoCompactWindow: 500_000 }), 300_000)
  assert.equal(w(env('200')), 100_000)
  assert.equal(w(env('auto'), { autoCompactWindow: 500_000 }), 500_000, 'an unusable value is ignored')
  assert.deepEqual(claudeWindowChoice('claude-opus-5-5', env('300k'), [], limits), { model: 'claude-opus-5-5', chosen: 300_000, auto: 400_000, limit: 1_000_000, lockedBy: 'env' })
})

test('"Automatic" wins over a general window in the same file', () => {
  const text = withWindow('{"autoCompactWindow":300000}', 'claude-opus-5-5', 'auto')
  assert.equal(claudeWindowChoice('claude-opus-5-5', JSON.parse(text), [], new Map([['claude-opus-5-5', 1_000_000]]))?.chosen, 'auto')
  assert.equal(JSON.parse(text).autoCompactWindow, 300_000, 'other models keep it')
})

test('a [1m] chat of a 4.6 model is offered its full window', () => {
  const limits = new Map([['claude-opus-4-6', 1_000_000]])
  assert.equal(claudeWindowChoice('claude-opus-4-6', {}, [], limits)?.limit, 200_000)
  assert.equal(claudeWindowChoice('claude-opus-4-6', {}, [], limits, true)?.limit, 1_000_000)
  assert.equal(canonicalModel('claude-opus-4-6-20260101', limits), 'claude-opus-4-6')
})

test('settings.json keeps its byte order mark and line endings', () => {
  const text = withWindow('\uFEFF{\r\n  "theme": "dark"\r\n}\r\n', 'm', 400_000)
  assert.ok(text.startsWith('\uFEFF{\r\n  "theme": "dark",\r\n'), JSON.stringify(text))
  assert.ok(!/[^\r]\n/.test(text))
})

test('config.toml: only the top-level keys count, tables, lists and long strings stay whole', () => {
  const profile = 'model = "a"\n[profiles.big]\nmodel_context_window = 900000\nmodel_auto_compact_token_limit = 5\n'
  assert.equal(codexChosen(profile), 'auto')
  assert.equal(codexCompactLimit(profile), null)
  assert.equal(withCodexWindow(profile, 'auto'), profile)
  assert.equal(withCodexWindow(profile, 300_000), profile.replace('[profiles', 'model_context_window = 300000\n[profiles'))
  const list = 'notify = [\n  ["x"],\n  ["y"]\n]\nmodel_context_window = 200000\n[a]\nb = 1\n'
  assert.equal(codexChosen(list), 200_000)
  assert.equal(withCodexWindow(list, 300_000), list.replace('200000', '300000'))
  const long = 'developer_instructions = """\nmodel = "fake"\n[not a table]\n"""\n[a]\n'
  assert.equal(withCodexWindow(long, 300_000), long.replace('[a]', 'model_context_window = 300000\n[a]'))
})

test('update_plan in a script: \\x and \\u{} escapes', () => {
  assert.deepEqual(codePlanArgs(String.raw`update_plan({ plan: [{ step: '\x41\u{1F600}\u0042', status: 'pending' }] })`), { plan: [{ step: 'A😀B', status: 'pending' }] })
})

test('rounding never shows "1000K", "1024 MB" or "in 0 min"', () => {
  assert.equal(fmtTokensIn('en', 999_990), '1M')
  assert.equal(fmtTokensIn('en', 999_700, false), '1.0M')
  assert.equal(fmtTokensIn('en', 999_900), '999.9K')
  assert.equal(fmtBytesLang('en', 1024 ** 3 - 1), '1.0 GB')
  assert.equal(fmtInLang('en', 10_000), 'in 1 min')
})

test('the worker: nested helper transcripts, saving the window, the language after a demo', async () => {
  await fsp.rm(root, { recursive: true, force: true })
  const ID = 'cccccccc-1111-4111-8111-111111111111'
  const NOW = Date.now()
  const line = (id: string, input: number, model = 'claude-opus-5-5') => JSON.stringify({ ...reply(0, id, input, model), timestamp: new Date(NOW - 60_000).toISOString() }) + '\n'
  const project = path.join(claudeHome, 'projects', 'p')
  const nested = path.join(project, ID, 'subagents', 'workflows', 'wf_1')
  await fsp.mkdir(nested, { recursive: true })
  await fsp.writeFile(path.join(project, `${ID}.jsonl`), line('m1', 1000))
  await fsp.writeFile(path.join(nested, 'agent-1.jsonl'), line('s1', 500))
  await fsp.writeFile(path.join(nested, 'journal.jsonl'), '{"type":"started"}\n')
  await fsp.mkdir(path.join(claudeHome, 'cache', 'model-catalog'), { recursive: true })
  await fsp.writeFile(path.join(claudeHome, 'cache', 'model-catalog', 'a-cc.json'), JSON.stringify([{ id: 'claude-opus-5-5', runtime: { max_input_tokens: 1_000_000 } }]))
  await fsp.mkdir(codexHome, { recursive: true })
  await fsp.writeFile(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-x', context_window: 272_000, max_context_window: 872_000 }] }))
  const host = mockHost({ results: { 'agents.list': () => ({ agents: [] }), 'agent.listSessions': () => ({ sessions: [], truncated: false }),
    'statusBar.update': () => null, 'settings.get': () => ({ settings: {} }), 'workspace.readContext': () => null } })
  const worker = await mountWorker(await import('../src/worker'), { host })
  const stats = async () => (await worker.request('stats.get')) as any
  try {
    const chat = (await stats()).chats.find((c: any) => c.sessionId === ID)
    assert.equal(chat.subagentTokens, 500)

    const both = await Promise.all([500_000, 300_000].map((value) => worker.request('window.set', { agent: 'claude', model: 'claude-opus-5-5', value })))
    assert.deepEqual(both, [{ ok: true }, { ok: true }])
    assert.equal(JSON.parse(await fsp.readFile(path.join(claudeHome, 'settings.json'), 'utf8')).modelSettings['claude-opus-5-5'].autoCompactWindow, 300_000)
    assert.equal((await stats()).chats[0].windowChoice.chosen, 300_000, 'the answer already carries the new choice')
    assert.deepEqual((await fsp.readdir(claudeHome)).filter((f) => f.endsWith('.tmp')), [])

    assert.deepEqual(await worker.request('window.set', { agent: 'codex', model: 'gpt-x', value: 500_000 }), { ok: true })
    assert.equal(await fsp.readFile(path.join(codexHome, 'config.toml'), 'utf8'), 'model_context_window = 500000\n', 'Codex without a config file gets one')

    // The chat is open now: a new choice is saved, but the chat goes on with the size it started with.
    await fsp.mkdir(path.join(claudeHome, 'sessions'), { recursive: true })
    await fsp.writeFile(path.join(claudeHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: ID, startedAt: Date.now() + 5 }))
    await fsp.writeFile(path.join(claudeHome, 'sessions', '999999999.json'), JSON.stringify({ pid: 999999999, sessionId: ID, startedAt: Date.now() + 1e6 }))
    await new Promise((r) => setTimeout(r, 30))
    await worker.request('window.set', { agent: 'claude', model: 'claude-opus-5-5', value: 600_000 })
    const open = (await stats()).chats[0]
    assert.deepEqual([open.context.window, open.context.compactAt, open.windowChoice.chosen, open.windowChoice.notHere], [300_000, 267_000, 600_000, true])
    // /autocompact inside the chat applies there too.
    await fsp.appendFile(path.join(project, `${ID}.jsonl`), JSON.stringify({ type: 'system', subtype: 'local_command', timestamp: new Date().toISOString(),
      content: '<local-command-stdout>Auto-compact window for Opus 5.5 set to 600k tokens</local-command-stdout>' }) + '\n')
    for (let i = 0; i < 40 && (await stats()).chats[0].context.window !== 600_000; i++) await new Promise((r) => setTimeout(r, 200))
    const now = (await stats()).chats[0]
    assert.deepEqual([now.context.window, now.windowChoice.notHere], [600_000, undefined])

    const text = () => (host.callsOf('statusBar.update').at(-1) as { text: string }).text
    await worker.request('lang.set', 'ru')
    await worker.request('demo.set', 'en')
    assert.match(text(), /5h ≈6\.5%/)
    await worker.request('demo.set', 'ru')
    assert.match(text(), /5ч ≈6,5%/)
    await worker.request('demo.set', 'en')
    await worker.request('demo.set', false)
    assert.match(text(), /контекст/, 'back to the language the person uses')
  } finally {
    await worker.deactivate()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
