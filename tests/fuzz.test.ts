// Random history lines with wrong types everywhere: nothing may throw, numbers stay finite,
// and the panel and status bar render every result.
import { assert, test } from 'orca/testing'
import { addClaudeLine, addCodexLine, buildChats, newSession } from '../src/stats'
import { renderPanel } from '../src/view'
import { statusFor } from '../src/worker'
import { codePlanArgs, textPlan } from '../src/plan'
import { commandMix, scriptMix } from '../src/commands'

let seed = 12345
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]
const NOW = Date.UTC(2026, 11, 18, 12)
const weird = (): unknown => pick<() => unknown>([
  () => null, () => undefined, () => NaN, () => -1, () => 0, () => 1e308, () => Infinity, () => 3.7,
  () => '', () => 'x'.repeat(Math.floor(rnd() * 3000)), () => '<img src=x onerror=alert(1)>', () => '🚀\u0000\u202E',
  () => [], () => [null, 1, 'a'], () => ({}), () => ({ type: 'text', text: 5 }), () => true,
  () => new Date(NOW - rnd() * 1e9).toISOString(), () => 'not-a-date', () => NOW, () => ({ toString: 1 })
])()
const maybe = (good: () => unknown) => (rnd() < 0.6 ? good() : weird())
const ts = () => maybe(() => new Date(NOW - Math.floor(rnd() * 3 * 86400_000)).toISOString())

function claudeLine(): Record<string, unknown> {
  return pick([
    () => ({ type: 'user', timestamp: ts(), isMeta: maybe(() => false), isSidechain: maybe(() => false), cwd: maybe(() => 'C:\\x'),
      message: maybe(() => ({ content: maybe(() => pick(['hi', [{ type: 'tool_result', tool_use_id: maybe(() => 't' + Math.floor(rnd() * 5)), content: weird() }], [{ type: 'image' }]])) })),
      toolUseResult: maybe(() => ({ newTodos: maybe(() => [{ content: maybe(() => 'a'), status: maybe(() => 'in_progress') }]) })) }),
    () => ({ type: 'assistant', timestamp: ts(), isSidechain: maybe(() => false), message: maybe(() => ({ id: maybe(() => 'm' + Math.floor(rnd() * 9)),
      model: maybe(() => pick(['claude-opus-5-5', 'claude-sonnet-5-5[1m]'])), stop_reason: maybe(() => 'end_turn'),
      usage: maybe(() => ({ input_tokens: weird(), cache_read_input_tokens: maybe(() => 5000), cache_creation_input_tokens: weird(), output_tokens: maybe(() => 300) })),
      content: maybe(() => [{ type: 'tool_use', id: maybe(() => 't' + Math.floor(rnd() * 5)), name: maybe(() => pick(['Bash', 'Read', 'TodoWrite', 'Grep', 'PowerShell'])),
        input: maybe(() => ({ command: maybe(() => pick(['cat a', 'rg x', 'git status\nGet-Content y'])), todos: maybe(() => [{ content: 'b', status: 'pending' }]) })) }, { type: 'text', text: weird() }]) })) }),
    () => ({ type: 'system', subtype: maybe(() => pick(['compact_boundary', 'stop_hook_summary'])), timestamp: ts() }),
    () => ({ type: weird(), timestamp: weird(), message: weird() })
  ])()
}

function codexLine(): Record<string, unknown> {
  const payloads = [
    () => ({ type: 'token_count', info: maybe(() => ({ model_context_window: maybe(() => 258400), last_token_usage: maybe(() => ({ total_tokens: weird(), input_tokens: maybe(() => 1000) })),
      total_token_usage: maybe(() => ({ input_tokens: maybe(() => 5000), cached_input_tokens: weird(), output_tokens: maybe(() => 100) })) })),
      rate_limits: maybe(() => ({ primary: maybe(() => ({ used_percent: weird(), window_minutes: maybe(() => 300), resets_at: maybe(() => NOW / 1000 + 3600) })), secondary: weird() })) }),
    () => ({ type: pick(['task_started', 'task_complete', 'turn_aborted', 'user_message', 'plan_update']), model_context_window: weird(), message: weird(), plan: maybe(() => [{ step: 'x', status: 'in_progress' }]) }),
    () => ({ type: 'custom_tool_call', name: maybe(() => pick(['exec', 'update_plan', 'functions.update_plan'])), call_id: maybe(() => 'c' + Math.floor(rnd() * 5)),
      input: maybe(() => pick(['await tools.update_plan({plan:[{step:"a",status:"in_progress"}]})', 'await tools.exec_command({cmd:`rg x\nGet-Content y`})', '{"plan":[]}'])) }),
    () => ({ type: 'function_call', name: maybe(() => 'exec_command'), call_id: maybe(() => 'c' + Math.floor(rnd() * 5)), arguments: maybe(() => pick(['{"cmd":"cat x"}', '{bad', '{"command":["bash","-lc","rg y"]}'])) }),
    () => ({ type: pick(['custom_tool_call_output', 'function_call_output']), call_id: maybe(() => 'c' + Math.floor(rnd() * 5)), output: weird() }),
    () => ({ type: 'message', role: maybe(() => pick(['user', 'assistant'])), phase: maybe(() => pick(['commentary', 'final_answer'])),
      content: maybe(() => [{ type: 'output_text', text: maybe(() => pick(['- ✅ A\n- 🔄 B\n- ⬜ C', 'plain'])) }, { type: 'input_image' }]) }),
    () => weird()
  ]
  return pick([
    () => ({ type: 'session_meta', timestamp: ts(), payload: maybe(() => ({ id: maybe(() => 'g1'), cwd: weird(), thread_source: weird(), source: weird(), session_id: weird() })) }),
    () => ({ type: 'turn_context', timestamp: ts(), payload: maybe(() => ({ model: maybe(() => 'gpt-6.3-astra'), cwd: weird() })) }),
    () => ({ type: 'compacted', timestamp: ts(), payload: maybe(() => ({ replacement_history: maybe(() => [weird(), { type: 'message', role: 'user', content: weird() }]) })) }),
    () => ({ type: 'token_usage_record', timestamp: ts(), payload: maybe(() => ({ model: weird(), usage: weird() })) }),
    () => ({ type: pick(['event_msg', 'response_item']), timestamp: ts(), payload: pick(payloads)() })
  ])()
}

test('fuzz: 40,000 random history lines never throw and always render', () => {
  const thrown: string[] = []
  const sessions = []
  for (let k = 0; k < 40; k++) {
    const agent = k % 2 ? 'claude' : 'codex'
    const s = newSession(agent, `s${k}`, 'p', k % 7 === 0 ? 's0' : undefined)
    sessions.push(s)
    for (let i = 0; i < 1000; i++) {
      const line = agent === 'claude' ? claudeLine() : codexLine()
      try {
        if (agent === 'claude') addClaudeLine(s, line)
        else addCodexLine(s, line, [])
      } catch (e) {
        if (thrown.length < 8) thrown.push(`${agent}: ${(e as Error).message} <- ${JSON.stringify(line).slice(0, 220)}`)
      }
    }
  }
  console.log('FUZZ THROWS: ' + thrown.length + '\n' + thrown.join('\n'))
  const chats = buildChats({ sessions, readings: [], titles: new Map(), now: NOW, claudeWindow: 0, recentHours: 24 * 8 })
  for (const c of chats) {
    const nums = JSON.stringify(c).match(/:(-?\d[\d.e+-]*|null)/g) ?? []
    assert.ok(!JSON.stringify(c).includes('NaN'), 'no NaN')
    if (c.context) assert.ok(Number.isFinite(c.context.percent) && c.context.percent >= 0 && c.context.percent <= 100, `context % ${c.context.percent}`)
    void nums
    for (const lang of ['ru', 'en'] as const) {
      const status = statusFor(c, lang)
      assert.ok(!/NaN|undefined|Infinity/.test(status.text + status.tooltip), 'status: ' + status.text + ' | ' + status.tooltip)
    }
    const html = renderPanel({ chats: [c], loading: false, updatedAt: NOW }, [c.sessionId], NOW)
    assert.ok(!/NaN|undefined|Infinity|<img src=x/.test(html), 'panel html clean: ' + (html.match(/[\s\S]{0,120}(NaN|undefined|Infinity|<img src=x)[\s\S]{0,80}/)?.[0] ?? '') + ' CHAT=' + JSON.stringify(c).slice(0, 1500))
  }
  assert.equal(thrown.length, 0)
})

test('fuzz: plan and command parsers on random text', () => {
  const alphabet = ['`', '"', "'", '{', '}', '[', ']', '(', ')', ':', ',', '\\', '\n', 'update_plan(', 'tools.', 'plan', 'step', ' ', 'a', '$', '{x}', '- ', '✅', '🔄', '⬜', '[x]', '//', '/*', '*/', '|', ';', '&&', 'bash -c ', '--a ']
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: Math.floor(rnd() * 80) }, () => pick(alphabet)).join('')
    const started = Date.now()
    textPlan(text)
    codePlanArgs(text)
    commandMix(text)
    scriptMix(text)
    assert.ok(Date.now() - started < 50, 'slow input: ' + JSON.stringify(text))
  }
})
