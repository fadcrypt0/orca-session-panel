import { assert, test } from 'orca/testing'
import { addClaudeLine, addCodexLine, buildChats, newSession, parseOrcaReadings, type Reading } from '../src/stats'

const T0 = Date.parse('2026-12-13T10:00:00.000Z')
const iso = (sec: number): string => new Date(T0 + sec * 1000).toISOString()

test('Claude: context, tokens, speed and limit share', () => {
  const a = newSession('claude', 'aaa', 'proj')
  addClaudeLine(a, { type: 'user', timestamp: iso(0), message: { content: 'Сделай панель' } })
  // One model reply spans several lines with the same id.
  const usage = { input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 10_000, output_tokens: 500 }
  addClaudeLine(a, { type: 'assistant', timestamp: iso(5), message: { id: 'm1', model: 'claude-opus-5-5', usage: { ...usage, output_tokens: 100 } } })
  addClaudeLine(a, { type: 'assistant', timestamp: iso(10), message: { id: 'm1', model: 'claude-opus-5-5', usage } })
  assert.equal(a.requests, 1)
  assert.equal(a.prompts, 1)
  assert.equal(a.tokens.output, 500)
  assert.equal(a.context, 100_010)

  // A second chat of the same agent at the same time: half the weight.
  const b = newSession('claude', 'bbb', 'proj2')
  addClaudeLine(b, { type: 'user', timestamp: iso(20), message: { content: 'Другой чат' } })
  addClaudeLine(b, { type: 'assistant', timestamp: iso(30), message: { id: 'm2', model: 'claude-opus-5-5', usage } })

  const readings: Reading[] = [
    { agent: 'claude', kind: 'fiveHour', at: T0 + 60_000, percent: 20, resetsAt: T0 + 3600_000 }
  ]
  const chats = buildChats({ sessions: [a, b], readings, titles: new Map(), now: T0 + 120_000, claudeWindow: 0, recentHours: 48 })
  const chat = chats.find((c) => c.sessionId === 'aaa')!
  assert.equal(chat.context?.window, 1_000_000)
  assert.equal(chat.speed.session, 50) // 500 tokens in 10 seconds
  assert.equal(chat.limits.fiveHour.chatPercent, 10)
  assert.equal(chat.limits.fiveHour.current?.percent, 20)
  assert.equal(chat.title, 'Сделай панель')
  const parts = chat.context!.parts
  assert.equal(Object.values(parts).reduce((n, x) => n + x, 0), 100_010)
  assert.ok(parts.system > 99_000, JSON.stringify(parts))
})

test('Codex: context window, limits from the file and speed from token_usage_record', () => {
  const s = newSession('codex', 'x', '')
  const readings: Reading[] = []
  addCodexLine(s, { type: 'session_meta', timestamp: iso(0), payload: { id: 'cx', cwd: 'C:\\Dev\\app' } }, readings)
  addCodexLine(s, { type: 'turn_context', timestamp: iso(0), payload: { model: 'gpt-6.1-sol' } }, readings)
  addCodexLine(s, { type: 'response_item', timestamp: iso(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>' }] } }, readings)
  addCodexLine(s, { type: 'response_item', timestamp: iso(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Привет' }] } }, readings)
  addCodexLine(s, { type: 'event_msg', timestamp: iso(1), payload: { type: 'user_message', message: 'Привет' } }, readings)
  addCodexLine(s, { type: 'token_usage_record', timestamp: iso(21), payload: { usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 400 } } }, readings)
  addCodexLine(
    s,
    {
      type: 'event_msg',
      timestamp: iso(22),
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 400 },
          last_token_usage: { total_tokens: 1400 },
          model_context_window: 200_000
        },
        rate_limits: {
          primary: { used_percent: 30, window_minutes: 300, resets_at: (T0 + 3600_000) / 1000 },
          secondary: { used_percent: 5, window_minutes: 10080, resets_at: (T0 + 86_400_000) / 1000 }
        }
      }
    },
    readings
  )
  assert.equal(readings.length, 2)
  const [chat] = buildChats({ sessions: [s], readings, titles: new Map(), now: T0 + 60_000, claudeWindow: 0, recentHours: 48 })
  assert.equal(chat.model, 'gpt-6.1-sol')
  assert.equal(chat.prompts, 1)
  assert.equal(chat.title, 'Привет')
  assert.equal(chat.limits.fiveHour.current?.chatPercent, 30)
  assert.equal(chat.context?.percent, 0.7)
  assert.equal(chat.speed.session, 20)
  assert.equal(chat.limits.fiveHour.chatPercent, 30)
  assert.equal(chat.limits.week.chatPercent, 5)
})

test('limit readings from the Orca file', () => {
  const r = parseOrcaReadings({
    version: 1,
    series: { 'local|claude|default|session': { windowMinutes: 300, points: [[100, 3, 200]] }, 'ssh:x|claude|default|weekly': { points: [[1, 2, 3]] } }
  })
  assert.deepEqual(r, [{ agent: 'claude', kind: 'fiveHour', at: 100_000, percent: 3, resetsAt: 200_000 }])
})

test('Codex: a subagent adds to the main chat instead of showing on its own', () => {
  const readings: Reading[] = []
  const main = newSession('codex', 'file-main', '')
  addCodexLine(main, { type: 'session_meta', timestamp: iso(0), payload: { id: 'main', session_id: 'main', thread_source: 'user' } }, readings)
  addCodexLine(main, { type: 'event_msg', timestamp: iso(1), payload: { type: 'user_message', message: 'Задача' } }, readings)
  addCodexLine(main, { type: 'token_usage_record', timestamp: iso(5), payload: { usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } }, readings)
  const sub = newSession('codex', 'file-sub', '')
  addCodexLine(sub, { type: 'session_meta', timestamp: iso(2), payload: { id: 'sub', session_id: 'main', thread_source: 'subagent' } }, readings)
  // A subagent file can later repeat the main chat's record: skip it.
  addCodexLine(sub, { type: 'session_meta', timestamp: iso(2), payload: { id: 'main', session_id: 'main', thread_source: 'user' } }, readings)
  addCodexLine(sub, { type: 'token_usage_record', timestamp: iso(6), payload: { usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 0 } } }, readings)
  assert.equal(sub.parentId, 'main')
  readings.push({ agent: 'codex', kind: 'fiveHour', at: T0 + 60_000, percent: 50, resetsAt: T0 + 3600_000 })
  const chats = buildChats({ sessions: [main, sub], readings, titles: new Map(), now: T0 + 120_000, claudeWindow: 0, recentHours: 48 })
  assert.equal(chats.length, 1)
  assert.equal(chats[0].sessionId, 'main')
  assert.equal(chats[0].limits.fiveHour.current?.chatPercent, 50)
})

test('a chat copied to another folder is not counted twice', () => {
  const make = (project: string) => {
    const x = newSession('claude', 'same', project)
    addClaudeLine(x, { type: 'user', timestamp: iso(0), message: { content: 'Привет' } })
    addClaudeLine(x, { type: 'assistant', timestamp: iso(5), message: { id: 'm', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 100 } } })
    return x
  }
  const other = newSession('claude', 'other', 'p')
  addClaudeLine(other, { type: 'user', timestamp: iso(0), message: { content: 'Другой' } })
  addClaudeLine(other, { type: 'assistant', timestamp: iso(5), message: { id: 'o', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 100 } } })
  const readings: Reading[] = [{ agent: 'claude', kind: 'fiveHour', at: T0 + 60_000, percent: 20, resetsAt: T0 + 3600_000 }]
  const chats = buildChats({ sessions: [make('a'), make('b'), other], readings, titles: new Map(), now: T0 + 60_000, claudeWindow: 0, recentHours: 48 })
  assert.equal(chats.length, 2)
  for (const c of chats) assert.equal(c.limits.fiveHour.current?.chatPercent, 10)
})

test('plan: TodoWrite in Claude and update_plan in Codex', () => {
  const c = newSession('claude', 'p', 'proj')
  addClaudeLine(c, { type: 'assistant', timestamp: iso(1), message: { id: 'a', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'Шаг 1', status: 'completed', activeForm: 'Делаю 1' }, { content: 'Шаг 2', status: 'in_progress', activeForm: 'Делаю 2' }] } }] } })
  assert.deepEqual(c.plan?.tasks.map((t) => t.status), ['completed', 'in_progress'])
  const x = newSession('codex', 'q', '')
  addCodexLine(x, { type: 'response_item', timestamp: iso(2), payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'Проверить', status: 'pending' }] }) } }, [])
  assert.deepEqual(x.plan?.tasks, [{ content: 'Проверить', status: 'pending' }])
})

test('limit: growth while nothing ran locally counts as elsewhere', () => {
  const a = newSession('claude', 'only', 'p')
  addClaudeLine(a, { type: 'user', timestamp: iso(0), message: { content: 'Привет' } })
  addClaudeLine(a, { type: 'assistant', timestamp: iso(30), message: { id: 'm', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 100 } } })
  const R = (min: number, percent: number): Reading => ({ agent: 'claude', kind: 'fiveHour', at: T0 + min * 60_000, percent, resetsAt: T0 + 4 * 3600_000 })
  // 0→10% while the chat ran; 10→25% an hour later with nothing local running (phone, web).
  const chats = buildChats({ sessions: [a], readings: [R(10, 10), R(70, 25)], titles: new Map(), now: T0 + 80 * 60_000, claudeWindow: 0, recentHours: 48 })
  const cur = chats[0].limits.fiveHour.current!
  assert.equal(cur.percent, 25)
  assert.equal(cur.chatPercent, 10)
  assert.equal(cur.outsidePercent, 15)
  assert.equal(cur.localPercent, 0)
})

test('context: results split into files, commands, search and images', () => {
  const c = newSession('claude', 'k', 'p')
  addClaudeLine(c, { type: 'user', timestamp: iso(0), message: { content: 'x' } })
  addClaudeLine(c, { type: 'assistant', timestamp: iso(1), message: { id: 'a1', model: 'claude-opus-5-5', usage: { input_tokens: 1000 }, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }, { type: 'tool_use', id: 't2', name: 'Bash', input: {} }, { type: 'tool_use', id: 't3', name: 'mcp__chrome__take_screenshot', input: {} }] } })
  addClaudeLine(c, { type: 'user', timestamp: iso(2), message: { content: [
    { type: 'tool_result', tool_use_id: 't1', content: 'a'.repeat(3000) },
    { type: 'tool_result', tool_use_id: 't2', content: 'b'.repeat(2000) },
    { type: 'tool_result', tool_use_id: 't3', content: [{ type: 'image', source: {} }] }
  ] } })
  assert.equal(c.chars.files, 3000)
  assert.equal(c.chars.commands, 2000)
  assert.equal(c.chars.images, 6000)
})


test('Orca data folder on Windows, macOS and Linux', async () => {
  const { orcaDataDir } = await import('../src/worker')
  assert.ok(orcaDataDir('win32', { APPDATA: 'X:/roam' }, '/h').replace(/\\/g, '/').endsWith('X:/roam/orca'))
  assert.ok(orcaDataDir('darwin', {}, '/h').replace(/\\/g, '/').endsWith('/h/Library/Application Support/orca'))
  assert.ok(orcaDataDir('linux', {}, '/h').replace(/\\/g, '/').endsWith('/h/.config/orca'))
  assert.equal(orcaDataDir('linux', { ORCA_USER_DATA_PATH: '/custom' }, '/h'), '/custom')
})

test('status bar in both languages', async () => {
  const { statusFor } = await import('../src/worker')
  assert.equal(statusFor(undefined, 'ru').text, 'нет активного чата')
  assert.equal(statusFor(undefined, 'en').text, 'no active chat')
})
