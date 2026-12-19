// Restart: a fresh worker must restore per-chat usage from storage, even when Orca's old
// readings are gone, and must ignore garbage someone left in the store.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), `sp restart ${process.pid}`)
process.env.CLAUDE_CONFIG_DIR = path.join(root, '.claude')
process.env.CODEX_HOME = path.join(root, '.codex')
process.env.ORCA_USER_DATA_PATH = path.join(root, 'orca')
const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const sec = (ms: number) => Math.floor(ms / 1000)
const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-1111-4111-8111-111111111111'
const RESET5 = NOW + 2 * 3600_000
const file = (id: string) => path.join(root, '.claude', 'projects', 'p', `${id}.jsonl`)
const readingsFile = path.join(root, 'orca', 'orca-usage-readings.json')
const assistant = (ms: number, id: string) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: {
  id, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [], usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 100 } } })
const agentRow = (sessionId: string, state: 'working' | 'done' = 'working', at = Date.now()) =>
  ({ terminalId: null, title: null, agent: 'claude', state, stateStartedAt: at, sessionId, task: null })
const sessionRow = (sessionId: string, title: string, running: boolean) =>
  ({ sessionId, agent: 'claude', title, workspaceId: null, hostId: 'local', branch: null, createdAt: null, updatedAt: Date.now(), messageCount: 1, totalTokens: 0, running })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const store = new Map<string, unknown>()
// S12: garbage left in the store under keys the plugin may read.
for (const v of ['text', 42, null, [], { fiveHour: 'x', week: [null, { at: 'y' }, { at: 1, resetsAt: 0, percent: 900 }] }]) {
  store.set(`usage-garbage-${String(store.size)}`, v)
}
const results = {
  'agents.list': () => ({ agents: [agentRow(A, 'working', NOW)] }),
  'agent.listSessions': () => ({ sessions: [], truncated: false }),
  'statusBar.update': () => null,
  'settings.get': () => ({ settings: {} }),
  'storage.get': (p: any) => ({ value: store.get(p?.key) ?? null }),
  'storage.set': (p: any) => { store.set(p?.key, p?.value); return { ok: true } }
}

const copies: string[] = []
async function run(phase: number, check: (snap: any) => boolean): Promise<any> {
  const host = mockHost({ results })
  // A fresh module instance, as after Orca restarts the plugin: a copy of the sources.
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  const src = path.join(here, '..', 'src')
  const copy = path.join(here, `__restart${phase}`)
  await fsp.rm(copy, { recursive: true, force: true })
  await fsp.mkdir(copy, { recursive: true })
  for (const f of await fsp.readdir(src)) {
    if (f.endsWith('.ts') && !f.includes('.test.') && !f.includes('.check.')) await fsp.copyFile(path.join(src, f), path.join(copy, f))
  }
  copies.push(copy)
  const mod = await import(new URL(`./__restart${phase}/worker.ts`, import.meta.url).href)
  const worker = await mountWorker(mod, { host })
  try {
    const end = Date.now() + 40_000
    while (Date.now() < end) {
      const snap: any = await worker.request('stats.get')
      if (check(snap)) return snap
      await sleep(300)
    }
    throw new Error(`phase ${phase} timeout: ` + JSON.stringify(await worker.request('stats.get')).slice(0, 800))
  } finally {
    await worker.deactivate()
  }
}

test('usage survives a restart after Orca rotated its readings, garbage in the store is ignored', async () => {
  try {
  await fsp.rm(root, { recursive: true, force: true })
  await fsp.mkdir(path.dirname(file(A)), { recursive: true })
  await fsp.mkdir(path.dirname(readingsFile), { recursive: true })
  // A worked between 10% and 30%, B between 30% and 40%.
  await fsp.writeFile(file(A), assistant(NOW - 900_000, 'a1') + '\n')
  await fsp.writeFile(file(B), assistant(NOW - 500_000, 'b1') + '\n')
  const points = (list: [number, number][]) => JSON.stringify({ series: { 'local|claude|x|session': { points: list.map(([t, p]) => [sec(t), p, sec(RESET5)]) } } })
  await fsp.writeFile(readingsFile, points([[NOW - 1_000_000, 10], [NOW - 800_000, 30], [NOW - 400_000, 40]]))
  const first = await run(1, (s) => s.chats.length === 2 && s.chats.every((c: any) => c.limits.fiveHour.current))
  const share = (s: any, id: string) => s.chats.find((c: any) => c.sessionId === id)?.limits.fiveHour.current?.chatPercent
  assert.equal(share(first, A), 20)
  assert.equal(share(first, B), 10)
  assert.ok([...store.keys()].some((k) => k.startsWith('usage-') && !k.startsWith('usage-garbage')), 'history saved')

  // Orca dropped the early readings; A then worked 5% more.
  await fsp.appendFile(file(A), assistant(NOW - 100_000, 'a2') + '\n')
  await fsp.writeFile(readingsFile, points([[NOW - 400_000, 40], [NOW - 50_000, 45]]))
  const second = await run(2, (s) => s.chats.length === 2 && share(s, A) !== undefined && share(s, A) > 20)
  assert.equal(share(second, A), 25, 'A keeps 20% and gains 5%')
  assert.equal(share(second, B), 10, 'B keeps its 10%')
  assert.equal(second.storageError, false)
  } finally {
    // Copies live in tests/: never leave them behind.
    await fsp.rm(root, { recursive: true, force: true })
    for (const c of copies) await fsp.rm(c, { recursive: true, force: true })
  }
  void hostError
})
