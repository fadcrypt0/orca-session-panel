// Demo mode: made up data only, for repository screenshots. Reads nothing from disk.
// Turn on with: orca plugin dev request . demo.set --data '"en"' (or true, or false to turn off)
import type { Lang } from './i18n'
import type { ChatView, LimitView, ResourcesView, Snapshot } from './protocol'

const MIN = 60_000

const limit = (now: number, percent: number, chat: number, local: number, resetMin: number, agoMin: number, total: number): LimitView => ({
  chatPercent: total,
  partial: false,
  current: {
    percent,
    resetsAt: now + resetMin * MIN,
    at: now - agoMin * MIN,
    chatPercent: chat,
    localPercent: local,
    outsidePercent: Math.max(0, percent - chat - local)
  }
})

export function demoSnapshot(now: number, lang: Lang): Snapshot {
  const en = lang === 'en'
  const base = {
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
    subagentTokens: 0,
    speed: { recent: null, session: null },
    prompts: 6,
    requests: 48,
    project: 'demo-project'
  }
  const main: ChatView = {
    ...base,
    key: 'claude:demo-1',
    agent: 'claude',
    sessionId: 'demo-1',
    title: en ? 'Add a dark theme to the website' : 'Добавить тёмную тему на сайт',
    model: 'claude-model',
    firstAt: now - 42 * MIN,
    lastAt: now - 1 * MIN,
    context: {
      used: 184_000,
      window: 1_000_000,
      compactAt: 967_000,
      percent: 18.4,
      parts: { system: 31_000, user: 9_000, model: 38_000, files: 64_000, commands: 27_000, search: 15_000, images: 0, other: 0 }
    },
    limits: { fiveHour: limit(now, 41, 6.5, 28, 192, 7, 6.5), week: limit(now, 23, 1.8, 17, 3 * 1440 + 300, 7, 1.8) },
    plan: {
      at: now - 2 * MIN,
      tasks: en
        ? [
            { content: 'Find the colour settings', status: 'completed' },
            { content: 'Add the dark palette', status: 'completed' },
            { content: 'Add a theme switch', status: 'in_progress', activeForm: 'Adding a theme switch' },
            { content: 'Check every page', status: 'pending' }
          ]
        : [
            { content: 'Найти настройки цветов', status: 'completed' },
            { content: 'Добавить тёмную палитру', status: 'completed' },
            { content: 'Сделать переключатель темы', status: 'in_progress', activeForm: 'Делаю переключатель темы' },
            { content: 'Проверить все страницы', status: 'pending' }
          ]
    }
  }
  const other: ChatView = {
    ...base,
    key: 'codex:demo-2',
    agent: 'codex',
    sessionId: 'demo-2',
    title: en ? 'Write tests for the parser' : 'Написать тесты для парсера',
    model: 'gpt-model',
    firstAt: now - 95 * MIN,
    lastAt: now - 20 * MIN,
    context: {
      used: 61_000,
      window: 400_000,
      compactAt: 378_947,
      percent: 15.3,
      parts: { system: 14_000, user: 4_000, model: 16_000, files: 18_000, commands: 9_000, search: 0, images: 0, other: 0 }
    },
    limits: { fiveHour: limit(now, 12, 4, 8, 150, 3, 4), week: limit(now, 9, 1.2, 7.8, 2 * 1440, 3, 1.2) },
    plan: null
  }
  return { updatedAt: now, chats: [main, other], loading: false, demo: true, lang }
}

export function demoResources(now: number, lang: Lang): ResourcesView {
  const en = lang === 'en'
  const MB = 1024 ** 2
  const GB = 1024 ** 3
  return {
    collectedAt: now,
    host: { total: 16 * GB, used: 7.2 * GB, percent: 45 },
    orca: { cpu: 6, memory: 1.1 * GB },
    agents: { cpu: 2, memory: 620 * MB },
    other: { memory: 180 * MB },
    total: 1.1 * GB + 800 * MB,
    workspaces: [
      {
        name: 'demo-website',
        agent: null,
        cpu: 1.5,
        memory: 450 * MB,
        items: [
          { name: en ? 'Add a dark theme to the website' : 'Добавить тёмную тему на сайт', agent: 'claude', cpu: 1.2, memory: 380 * MB },
          { name: en ? 'Terminal' : 'Терминал', agent: null, cpu: 0.3, memory: 70 * MB }
        ]
      },
      {
        name: 'demo-parser',
        agent: null,
        cpu: 0.5,
        memory: 350 * MB,
        items: [{ name: en ? 'Write tests for the parser' : 'Написать тесты для парсера', agent: 'codex', cpu: 0.5, memory: 240 * MB }]
      }
    ]
  }
}
