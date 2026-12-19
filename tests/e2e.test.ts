// End-to-end stability run: the real worker on a mock Orca and a throwaway home folder.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), `sp тест ${process.pid}`, 'Домашняя папка')
const claudeHome = path.join(root, '.claude')
const codexHome = path.join(root, '.codex')
const orcaHome = path.join(root, 'orca data')
process.env.CLAUDE_CONFIG_DIR = claudeHome
process.env.CODEX_HOME = codexHome
process.env.ORCA_USER_DATA_PATH = orcaHome

const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const sec = (ms: number) => Math.floor(ms / 1000)
const day = (d: Date) => [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')]
const CLAUDE_ID = '11111111-1111-4111-8111-111111111111'
const CODEX_ID = '22222222-2222-4222-8222-222222222222'
const claudeFile = path.join(claudeHome, 'projects', 'C--проект с пробелом', `${CLAUDE_ID}.jsonl`)
const codexFile = path.join(codexHome, 'sessions', ...day(new Date()), `rollout-x-${CODEX_ID}.jsonl`)
const readingsFile = path.join(orcaHome, 'orca-usage-readings.json')
const RESET5 = NOW + 2 * 3600_000
const RESETW = NOW + 3 * 86400_000

const claudeUser = (ms: number, text: string) => JSON.stringify({ type: 'user', timestamp: iso(ms), cwd: 'C:\\проект', message: { role: 'user', content: text } })
const claudeAssistant = (ms: number, id: string, out = 500) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: {
  id, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
  usage: { input_tokens: 100, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 1000, output_tokens: out } } })
const codexLines = (ms: number) => [
  { type: 'session_meta', timestamp: iso(ms), payload: { id: CODEX_ID, cwd: 'C:\\gpt проект' } },
  { type: 'turn_context', timestamp: iso(ms), payload: { model: 'gpt-6.3-astra' } },
  { type: 'event_msg', timestamp: iso(ms + 1), payload: { type: 'task_started', model_context_window: 828_400 } },
  { type: 'event_msg', timestamp: iso(ms + 2), payload: { type: 'user_message', message: 'Сделай <b>это</b> 🚀' } },
  { type: 'event_msg', timestamp: iso(ms + 60_000), payload: { type: 'token_count',
    info: { model_context_window: 828_400, last_token_usage: { total_tokens: 207_100, input_tokens: 206_000, output_tokens: 1100 },
      total_token_usage: { input_tokens: 206_000, cached_input_tokens: 150_000, output_tokens: 1100 } },
    rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: sec(RESET5) },
      secondary: { used_percent: 4, window_minutes: 10080, resets_at: sec(RESETW) } } } }
].map((x) => JSON.stringify(x))

async function write(file: string, lines: string[], append = false): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const body = lines.map((l) => l + '\n').join('')
  if (append) await fsp.appendFile(file, body)
  else await fsp.writeFile(file, body)
}
const agentRow = (sessionId: string, state: 'working' | 'done' = 'working', at = Date.now()) =>
  ({ terminalId: null, title: null, agent: 'claude', state, stateStartedAt: at, sessionId, task: null })
const sessionRow = (sessionId: string, title: string, running: boolean) =>
  ({ sessionId, agent: 'claude', title, workspaceId: null, hostId: 'local', branch: null, createdAt: null, updatedAt: Date.now(), messageCount: 1, totalTokens: 0, running })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Snap = { chats: any[]; loading: boolean; storageError?: boolean; demo?: boolean }
let openIds = [CLAUDE_ID]
let hostDown = false
let storageDown = false
const store = new Map<string, unknown>()
const saves: unknown[] = []
const getLog: string[] = []
const down = () => { if (hostDown) throw hostError('runtime_unavailable', 'down') }
const results: Record<string, unknown> = {
  'agents.list': () => { down(); return { agents: openIds.map((id) => agentRow(id, 'working', NOW)) } },
  'agent.listSessions': () => { down(); return { sessions: [sessionRow(CLAUDE_ID, 'Чат <script>alert(1)</script>', true)], truncated: false } },
  'statusBar.update': () => { down(); return null },
  'settings.get': () => { down(); return { settings: {} } },
  'storage.get': (p: any) => { getLog.push(`${storageDown ? 'DOWN' : 'up'} ${String(p?.key).slice(6, 14)} has=${store.has(p?.key)}`); if (storageDown) throw hostError('storage_unavailable', 'disk'); return { value: store.get(p?.key) ?? null } },
  'storage.set': (p: any) => { if (storageDown) throw hostError('storage_unavailable', 'disk'); saves.push(p); store.set(p?.key, p?.value); return { ok: true } }
}

test('the worker survives a hostile world and keeps exact numbers', async () => {
  await fsp.rm(path.dirname(root), { recursive: true, force: true })
  // S2: nothing exists yet.
  const host = mockHost({ results })
  const worker = await mountWorker(await import('../src/worker'), { host })
  const posts = () => worker.posts.filter((p) => p.event === 'stats.changed').map((p) => p.payload as Snap)
  const latest = async (pred: (s: Snap) => boolean, what: string, ms = 30_000): Promise<Snap> => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const s = (await worker.request('stats.get')) as Snap
      if (pred(s)) return s
      await sleep(250)
    }
    const last = (await worker.request('stats.get')) as Snap
    throw new Error(`timeout: ${what}; last=${JSON.stringify(last).slice(0, 1500)}`)
  }
  // Force a new discovery pass: the worker rescans when Orca's open sessions change.
  let seq = 0
  const rescan = () => { openIds = [CLAUDE_ID, CODEX_ID, `x${++seq}`] }
  const report: string[] = []
  try {
  const t0 = Date.now()
  const empty = await latest((s) => !s.loading, 'first snapshot with no folders')
  assert.equal(empty.chats.length, 0, 'S2 no chats without folders')
  report.push(`S2 empty ok in ${Date.now() - t0} ms`)

  // S1 + S3 + S4 + S17: real chats in Cyrillic paths, an empty file, broken lines of every kind.
  await write(path.join(claudeHome, 'projects', 'пусто', '33333333-3333-4333-8333-333333333333.jsonl'), [])
  await fsp.writeFile(path.join(claudeHome, 'projects', 'пусто', '33333333-3333-4333-8333-333333333333.jsonl'), '')
  const bad = ['null', '42', '"text"', '[]', '{"type":"assistant"}', '{"type":"assistant","timestamp":"not a date","message":{"usage":"x"}}',
    '{"type":"user","timestamp":"' + iso(NOW) + '","message":{"content":[null,1,{"type":"tool_result"}]}}', '{broken', '\u0000\u0001garbage']
  await write(claudeFile, [claudeUser(NOW - 600_000, 'Первый запрос'), ...bad, claudeAssistant(NOW - 590_000, 'm1'),
    ...bad, claudeAssistant(NOW - 580_000, 'm2'), claudeUser(NOW - 570_000, 'Второй'), claudeAssistant(NOW - 560_000, 'm3')])
  await write(codexFile, [...codexLines(NOW - 300_000).slice(0, 2), ...bad, ...codexLines(NOW - 300_000).slice(2)])
  await write(readingsFile, [JSON.stringify({ series: {
    'local|claude|acct|session': { points: [[sec(NOW - 700_000), 30, sec(RESET5)], [sec(NOW - 500_000), 36, sec(RESET5)]] },
    'local|claude|acct|weekly': { points: [[sec(NOW - 700_000), 50, sec(RESETW)], [sec(NOW - 500_000), 51, sec(RESETW)]] }
  } })])
  rescan()
  const s1 = await latest((s) => s.chats.length === 2 && s.chats.every((c) => c.context), 'two chats with context')
  const claude = s1.chats.find((c) => c.agent === 'claude')
  const codex = s1.chats.find((c) => c.agent === 'codex')
  assert.equal(claude.requests, 3, 'S4 three valid Claude requests, broken lines skipped, nothing after them lost')
  assert.equal(claude.prompts, 2, 'S4 two prompts')
  assert.equal(codex.context.window, 828_400, 'GPT window from Codex')
  assert.equal(codex.context.percent, 25, 'GPT context percent')
  assert.equal(codex.limits.fiveHour.current?.percent, 12, 'GPT 5h reading')
  assert.equal(claude.limits.fiveHour.current?.percent, 36, 'Claude 5h reading')
  assert.equal(claude.limits.fiveHour.current?.chatPercent, 6, 'Claude chat share of growth 30 to 36')
  assert.ok(!s1.chats.some((c) => c.sessionId.startsWith('3333')), 'S3 empty file is not a chat')
  report.push(`S1/S3/S4/S17 ok: claude req=${claude.requests} codex ctx=${codex.context.percent}%`)

  // S1 status bar.
  const sb = host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
  assert.ok(sb && /\d+%/.test(sb.text), 'status bar has numbers: ' + JSON.stringify(sb))
  report.push(`status bar: ${sb.text}`)

  // S5: a line written in two parts is counted once, after it completes.
  const half = claudeAssistant(NOW - 100_000, 'm4')
  await fsp.appendFile(claudeFile, half.slice(0, 40))
  await sleep(3500)
  let mid = (await worker.request('stats.get')) as Snap
  assert.equal(mid.chats.find((c) => c.agent === 'claude').requests, 3, 'S5 half line not counted yet')
  await fsp.appendFile(claudeFile, half.slice(40) + '\n')
  mid = await latest((s) => s.chats.find((c) => c.agent === 'claude')?.requests === 4, 'completed line counted')
  report.push('S5 partial line ok')

  // S6: the transcript is rewritten shorter: numbers restart, nothing doubles.
  await write(claudeFile, [claudeUser(NOW - 50_000, 'Новый'), claudeAssistant(NOW - 40_000, 'n1')])
  await latest((s) => s.chats.find((c) => c.agent === 'claude')?.requests === 1, 'rewritten file re-read')
  report.push('S6 rewrite ok')

  // S8: broken and absurd Orca readings must not break the panel.
  for (const body of ['{not json', 'null', '[]', JSON.stringify({ series: { 'local|claude|a|session': { points: [['x', 'y', 'z'], [1, NaN, 2], [sec(NOW), 900, sec(NOW) - 5], null] } } })]) {
    await fsp.writeFile(readingsFile, body)
    await fsp.utimes(readingsFile, new Date(), new Date(Date.now() + Math.random() * 1e6))
    await sleep(3500)
    const s = (await worker.request('stats.get')) as Snap
    assert.equal(s.chats.length, 2, 'S8 chats survive readings: ' + body.slice(0, 30))
  }
  report.push('S8 bad readings ok')

  // S9: every Orca call fails for a while.
  hostDown = true
  await fsp.appendFile(claudeFile, claudeAssistant(NOW - 30_000, 'n2') + '\n')
  await latest((s) => s.chats.find((c) => c.agent === 'claude')?.requests === 2, 'updates continue while Orca calls fail')
  hostDown = false
  report.push('S9 host failures ok')

  // S10: storage breaks, then recovers.
  storageDown = true
  await fsp.appendFile(claudeFile, claudeAssistant(NOW - 20_000, 'n3') + '\n')
  const readings = (p: number) => JSON.stringify({ series: {
    'local|claude|acct|session': { points: [[sec(NOW - 700_000), 30, sec(RESET5)], [sec(NOW - 10_000), p, sec(RESET5)]] } } })
  await fsp.writeFile(readingsFile, readings(40))
  await latest((s) => s.storageError === true, 'storage error is reported')
  storageDown = false
  saves.length = 0
  await fsp.appendFile(claudeFile, claudeAssistant(NOW - 5_000, 'n4') + '\n')
  await fsp.writeFile(readingsFile, readings(44))
  await latest((s) => s.storageError === false, 'storage error clears after recovery')
  assert.ok(saves.length > 0, 'S10 history written after recovery')
  assert.ok(!JSON.stringify(saves).includes(CLAUDE_ID) && !JSON.stringify(saves).includes('проект'), 'S10 no ids or paths stored')
  report.push(`S10 storage fail+recover ok, saves=${saves.length}`)

  // S13: many simultaneous requests return the same snapshot.
  const many = (await Promise.all(Array.from({ length: 25 }, () => worker.request('stats.get')))) as Snap[]
  assert.ok(many.every((m) => JSON.stringify(m.chats) === JSON.stringify(many[0].chats)), 'S13 consistent snapshots')
  report.push('S13 parallel ok')

  // S14: demo mode never leaks real numbers, and turns off cleanly.
  await worker.request('demo.set', 'en')
  const demo = (await worker.request('stats.get')) as Snap
  assert.ok(demo.demo, 'S14 demo flag')
  assert.ok(!JSON.stringify(demo).includes(CLAUDE_ID), 'S14 demo has no real ids')
  await worker.request('lang.set', 'ru')
  await worker.request('demo.set', false)
  const back = (await worker.request('stats.get')) as Snap
  assert.ok(!back.demo && back.chats.some((c) => c.sessionId === CLAUDE_ID), 'S14 real data back')
  report.push('S14 demo ok')

  } catch (e) {
    console.log('E2E FAIL: ' + (e instanceof Error ? e.message : String(e)))
    console.log('E2E CALLS: ' + JSON.stringify(host.calls.slice(-40).map((c) => c.method + ':' + String(JSON.stringify(c.params)).slice(0, 80))))
    console.log('E2E GETS: ' + JSON.stringify(getLog.slice(-12)) + ' logs=' + JSON.stringify(worker.logs.slice(-5)))
    console.log('E2E REFUSALS: ' + JSON.stringify(host.refusals.slice(-10)))
    await worker.deactivate()
    await fsp.rm(path.dirname(root), { recursive: true, force: true })
    throw e
  }
  // S20: deactivate stops the timer.
  const callsBefore = host.calls.length
  await worker.deactivate()
  await sleep(4000)
  assert.equal(host.calls.length, callsBefore, 'S20 no calls after deactivate')
  report.push('S20 deactivate ok')
  console.log('E2E REPORT\n' + report.join('\n') + `\nposts=${posts().length}`)
  await fsp.rm(path.dirname(root), { recursive: true, force: true })
})
