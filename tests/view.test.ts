import { assert, test } from 'orca/testing'
import type { ChatView, Snapshot } from '../src/protocol'
import { fmtIn, fmtTokens, fmtTotal, limitSegments, renderPanel } from '../src/view'

const NOW = Date.parse('2026-12-13T12:00:00Z')
const limit = { chatPercent: 2.5, partial: false, current: { percent: 34, resetsAt: NOW + 3 * 3600_000 + 12 * 60_000, chatPercent: 1.2, localPercent: 30, outsidePercent: 2.8, at: NOW - 20 * 60_000 } }
const chat = (over: Partial<ChatView>): ChatView => ({
  key: 'claude:a',
  agent: 'claude',
  sessionId: 'a',
  title: 'Панель <сессии>',
  project: 'orca',
  model: 'claude-opus-5-5',
  firstAt: NOW - 600_000,
  lastAt: NOW,
  prompts: 4,
  requests: 40,
  context: { used: 120_000, window: 1_000_000, compactAt: 1_000_000, percent: 12, parts: { system: 30_000, user: 20_000, model: 40_000, files: 20_000, commands: 10_000, search: 0, images: 0, other: 0 } },
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
  subagentTokens: 0,
  speed: { recent: 48, session: 41 },
  limits: { fiveHour: limit, week: { ...limit, chatPercent: 0.4 } },
  plan: null,
  ...over
})
const snap: Snapshot = {
  updatedAt: NOW,
  loading: false,
  chats: [chat({}), chat({ key: 'codex:b', agent: 'codex', sessionId: 'b', title: 'Документы', model: 'gpt-6.1-sol' })]
}

test('shows the open workspace chat: context and limits only', () => {
  const html = renderPanel(snap, ['b'], NOW)
  assert.ok(html.includes('Лимиты GPT'), html)
  assert.ok(html.includes('Использовано: 12 %'))
  assert.ok(html.includes('Файлы') && html.includes('Команды'))
  assert.ok(!html.includes('Изображения'), 'empty categories are hidden')
  assert.ok(html.includes('осталось 66 %'), 'header matches Orca')
  assert.ok(html.includes('Вне этого ПК'))
  assert.ok(html.includes('сброс через 3 ч 12 мин'))
  assert.ok(html.includes('Этот чат за всё время'))
  assert.ok(html.includes('Обновлено 20 мин назад'))
  for (const gone of ['ток/с', 'Токены', 'Скорость', 'Сообщений от вас']) assert.ok(!html.includes(gone), gone)
})

test('chat titles are escaped', () => {
  const html = renderPanel(snap, ['a'], NOW)
  assert.ok(html.includes('Панель &lt;сессии&gt;'))
  assert.ok(!html.includes('<сессии>'))
})

test('formats', () => {
  assert.equal(fmtTokens(106_900), '106,9 тыс.')
  assert.equal(fmtTokens(1_000_000), '1 млн')
  assert.equal(fmtTotal(155.9), '≈ 156 % (1,6 лимита)')
  assert.equal(fmtIn(4 * 86_400_000 + 5 * 3600_000), 'через 4 дн. 5 ч')
  const seg = limitSegments(limit)
  assert.deepEqual(seg.map((x) => Math.round(x.percent * 10) / 10), [1.2, 30, 2.8, 66])
})

test('Resources tab: Orca data is converted and drawn', async () => {
  const { toResources } = await import('../src/worker')
  const { renderResources, renderPanel } = await import('../src/view')
  const res = toResources({
    ok: true,
    result: {
      app: { cpu: 26, memory: 1.3 * 1024 ** 3 },
      agentProcesses: { cpu: 1, memory: 568 * 1024 ** 2 },
      totalMemory: 1.9 * 1024 ** 3,
      host: { totalMemory: 16 * 1024 ** 3, usedMemory: 8 * 1024 ** 3, memoryUsagePercent: 50 },
      collectedAt: NOW,
      worktrees: [
        { worktreeName: '1', cpu: 1, memory: 568 * 1024 ** 2, sessions: [], chats: [{ agentSessionId: 'x', agent: 'claude', name: 'Привет <чат>', cpu: 0.4, memory: 568 * 1024 ** 2 }] }
      ]
    }
  })!
  assert.equal(res.workspaces[0].items[0].name, 'Привет <чат>')
  assert.ok(res.other.memory > 0)
  const html = renderResources(res)
  assert.ok(html.includes('Память: 1,9 ГБ'), html)
  assert.ok(html.includes('из 16,0 ГБ'))
  assert.ok(html.includes('568 МБ'))
  assert.ok(html.includes('&lt;1 %'))
  assert.ok(html.includes('Привет &lt;чат&gt;'))
  assert.ok(renderPanel(null, [], NOW, 'resources', undefined).includes('Собираю данные'))
  assert.equal(toResources({ ok: false }), null)
  const odd = toResources({ result: { host: {}, worktrees: [{ worktreeName: 'w', chats: [{ agent: '"><img src=x onerror=alert(1)>', name: 'c' }] }] } })!
  assert.equal(odd.workspaces[0].items[0].agent, null)
  assert.ok(!renderResources(odd).includes('<img'))
})

test('plan shows expanded above context', () => {
  const withPlan = { ...snap, chats: [chat({ plan: { at: NOW, tasks: [{ content: 'Готово', status: 'completed' }, { content: 'Ресурсы', status: 'in_progress', activeForm: 'Делаю ресурсы' }, { content: 'План <в чате>', status: 'pending' }] } })] }
  const html = renderPanel(withPlan, [], NOW)
  assert.ok(html.includes('1 из 3'))
  assert.ok(html.includes('Делаю ресурсы'))
  assert.ok(html.includes('План &lt;в чате&gt;'))
  assert.ok(html.indexOf('План</b>') < html.indexOf('<h2>Контекст'))
})

test('English: panel, formats and switch button', async () => {
  const { setLang } = await import('../src/view')
  setLang('en')
  try {
    const html = renderPanel(snap, ['a'], NOW)
    assert.ok(html.includes('Claude limits'), html)
    assert.ok(html.includes('Used: 12 %'))
    assert.ok(html.includes('5 hours: left 66 %'))
    assert.ok(html.includes('resets in 3 h 12 min'))
    assert.ok(html.includes('Updated 20 min ago'))
    assert.ok(html.includes('Outside this computer'))
    assert.ok(html.includes('id="lang"') && html.includes('>RU</button>'))
    assert.equal(fmtTokens(106_900), '106.9K')
    assert.equal(fmtTotal(155.9), '≈ 156 % (1.6 limits)')
    assert.ok(!/[А-Яа-яЁё]/.test(html.replace(/Панель &lt;сессии&gt;|Документы|Переключить на русский/g, '')), 'no Russian words')
  } finally {
    setLang('ru')
  }
  assert.ok(renderPanel(snap, [], NOW).includes('>EN</button>'))
})

test('default language follows the system', async () => {
  const { detectLang } = await import('../src/i18n')
  assert.equal(detectLang('ru-RU'), 'ru')
  assert.equal(detectLang('en-US', 'uk-UA'), 'ru')
  assert.equal(detectLang('en-GB'), 'en')
  assert.equal(detectLang(undefined, 'de'), 'en')
})

test('demo mode: made up data only, labelled', async () => {
  const { demoSnapshot, demoResources } = await import('../src/demo')
  const demo = demoSnapshot(NOW, 'ru')
  const html = renderPanel(demo, [], NOW)
  assert.ok(html.includes('Демо: выдуманные данные'))
  assert.ok(html.includes('Добавить тёмную тему'))
  const all = JSON.stringify([demoSnapshot(NOW, 'en'), demoResources(NOW, 'en'), demo, demoResources(NOW, 'ru')])
  for (const bad of ['Users', 'home/', '@', 'claude-opus', 'gpt-5', 'AppData']) assert.ok(!all.includes(bad), bad)
})
