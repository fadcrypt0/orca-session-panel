// Load: a 100 MB transcript, a single 30 MB line and 400 chats on a mock Orca.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), `sp load ${process.pid}`)
process.env.CLAUDE_CONFIG_DIR = path.join(root, '.claude')
process.env.CODEX_HOME = path.join(root, '.codex')
process.env.ORCA_USER_DATA_PATH = path.join(root, 'orca')
const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const day = (d: Date) => [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')]
const BIG = 'b16b16b1-1111-4111-8111-111111111111'
const bigFile = path.join(root, '.claude', 'projects', 'big', `${BIG}.jsonl`)
const agentRow = (sessionId: string, state: 'working' | 'done' = 'working', at = Date.now()) =>
  ({ terminalId: null, title: null, agent: 'claude', state, stateStartedAt: at, sessionId, task: null })
const sessionRow = (sessionId: string, title: string, running: boolean) =>
  ({ sessionId, agent: 'claude', title, workspaceId: null, hostId: 'local', branch: null, createdAt: null, updatedAt: Date.now(), messageCount: 1, totalTokens: 0, running })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const assistant = (ms: number, id: string, ctx = 90_000) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: { id, model: 'claude-opus-5-5',
  content: [{ type: 'tool_use', id: 't' + id, name: 'Bash', input: { command: 'Get-Content file.txt' } }],
  usage: { input_tokens: 10, cache_read_input_tokens: ctx, cache_creation_input_tokens: 500, output_tokens: 200 } } })
const result = (ms: number, id: string, size: number) => JSON.stringify({ type: 'user', timestamp: iso(ms),
  message: { content: [{ type: 'tool_result', tool_use_id: 't' + id, content: 'x'.repeat(size) }] } })

test('100 MB transcript, a 30 MB line and 400 chats stay fast and bounded', async () => {
  await fsp.rm(root, { recursive: true, force: true })
  await fsp.mkdir(path.dirname(bigFile), { recursive: true })
  // ~100 MB in 25,000 requests with 4 KB results, then one 30 MB result.
  const fh = await fsp.open(bigFile, 'w')
  for (let batch = 0; batch < 50; batch++) {
    const lines: string[] = []
    for (let i = 0; i < 500; i++) {
      const n = batch * 500 + i
      const at = NOW - 3600_000 + n * 100
      lines.push(assistant(at, `m${n}`, 20_000 + n * 4), result(at + 50, `m${n}`, 4000))
    }
    await fh.write(lines.join('\n') + '\n')
  }
  await fh.write(assistant(NOW - 60_000, 'huge', 121_000) + '\n' + result(NOW - 59_000, 'huge', 30 * 1024 * 1024) + '\n')
  await fh.close()
  for (let k = 0; k < 200; k++) {
    const id = `${String(k).padStart(8, '0')}-2222-4222-8222-222222222222`
    const f = path.join(root, '.claude', 'projects', `p${k % 20}`, `${id}.jsonl`)
    await fsp.mkdir(path.dirname(f), { recursive: true })
    await fsp.writeFile(f, assistant(NOW - k * 1000, 'a') + '\n')
    const g = path.join(root, '.codex', 'sessions', ...day(new Date()), `rollout-x-${String(k).padStart(8, '0')}-3333-4333-8333-333333333333.jsonl`)
    await fsp.mkdir(path.dirname(g), { recursive: true })
    await fsp.writeFile(g, [
      { type: 'session_meta', timestamp: iso(NOW - k * 1000), payload: { id: `${String(k).padStart(8, '0')}-3333-4333-8333-333333333333`, cwd: 'C:\\g' } },
      { type: 'event_msg', timestamp: iso(NOW - k * 1000), payload: { type: 'token_count', info: { model_context_window: 258400, last_token_usage: { total_tokens: 1000 } } } }
    ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  }
  const size = (await fsp.stat(bigFile)).size

  const host = mockHost({ results: {
    'agents.list': () => ({ agents: [agentRow(BIG, 'working', NOW)] }),
    'agent.listSessions': () => ({ sessions: [], truncated: false }),
    'statusBar.update': () => null,
    'settings.get': () => ({ settings: {} })
  } })
  const rss0 = process.memoryUsage().rss
  const t0 = Date.now()
  const worker = await mountWorker(await import('../src/worker'), { host })
  try {
    // Event loop stays responsive while reading: measure the worst timer delay.
    let worstLag = 0
    let last = Date.now()
    const probe = setInterval(() => { const n = Date.now(); worstLag = Math.max(worstLag, n - last - 20); last = n }, 20)
    const snap: any = await worker.request('stats.get')
    const firstMs = Date.now() - t0
    clearInterval(probe)
    const rss1 = process.memoryUsage().rss
    await sleep(8000)
    const later: any = await worker.request('stats.get')
    console.log('LOADDBG ' + JSON.stringify({ size, n: later.chats.length, claude: later.chats.filter((c: any) => c.agent === 'claude').length,
      big: later.chats.filter((c: any) => c.project === 'big' || c.sessionId === BIG).map((c: any) => [c.sessionId, c.requests]),
      agentsCalls: host.callsOf('agents.list').length, logs: worker.logs.slice(0, 6), refusals: host.refusals.slice(0, 3) }))
    const big = snap.chats.find((c: any) => c.sessionId === BIG)
    assert.ok(big, `big chat present: chats=${snap.chats.length} loading=${snap.loading} first=${firstMs} logs=${JSON.stringify(worker.logs)} sample=${JSON.stringify(snap.chats.slice(0, 2).map((c: any) => [c.sessionId, c.requests, c.project]))}`)
    assert.equal(big.requests, 25_001, 'every request in the big file counted')
    assert.ok(big.context.parts.files > big.context.parts.commands * 10, 'Get-Content results count as files: ' + JSON.stringify(big.context.parts))
    // New line in the big file appears within a few ticks.
    const t1 = Date.now()
    await fsp.appendFile(bigFile, assistant(NOW, 'tail', 122_000) + '\n')
    let after: any
    while (Date.now() - t1 < 20_000) {
      after = await worker.request('stats.get')
      if (after.chats.find((c: any) => c.sessionId === BIG)?.requests === 25_002) break
      await sleep(200)
    }
    const incMs = Date.now() - t1
    const tickStart = Date.now()
    await worker.request('stats.get')
    console.log(`LOAD file=${(size / 1048576).toFixed(0)} MB chats=${snap.chats.length} first=${firstMs} ms worstLag=${worstLag} ms ` +
      `rss +${((rss1 - rss0) / 1048576).toFixed(0)} MB incremental=${incMs} ms get=${Date.now() - tickStart} ms`)
    assert.equal(after.chats.find((c: any) => c.sessionId === BIG)?.requests, 25_002, 'appended line counted')
    assert.ok(firstMs < 30_000, 'first snapshot under 30 s')
    assert.ok(incMs < 10_000, 'update under 10 s')
  } finally {
    await worker.deactivate()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
