// Panel languages: Russian and English. The panel picks one (from Orca's locale, then the small
// EN/RU button) and tells the worker, which uses it for the status bar.

export type Lang = 'ru' | 'en'

/** Russian if Orca or the system uses Russian (or a close language), else English. */
export function detectLang(...locales: (string | undefined | null)[]): Lang {
  return locales.some((l) => /^(ru|uk|be|kk)\b/i.test(l ?? '')) ? 'ru' : 'en'
}

export const asLang = (v: unknown): Lang | null => (v === 'ru' || v === 'en' ? v : null)

const ru = {
  tabSession: 'Контекст и лимиты',
  tabResources: 'Ресурсы',
  langButton: 'EN',
  langTitle: 'Switch to English',
  plan: 'План',
  currentTask: 'Текущая задача',
  of: 'из',
  context: 'Контекст',
  noReply: 'Модель ещё не отвечала в этом чате.',
  used: 'Использовано',
  autocompactAt: 'Автосжатие при',
  autoWindow: 'Автоматически',
  compactsNow: 'сжатие начнётся сразу',
  setByProject: 'Размер задан в настройках проекта, этот выбор не действует.',
  setByEnv: 'Размер задан переменной CLAUDE_CODE_AUTO_COMPACT_WINDOW, этот выбор не действует.',
  newChatsOnly: 'Для новых чатов GPT.',
  openChatCommand: 'Этот чат открыт раньше, выбранный размер в нём не действует. Чтобы сменить и в нём, отправьте в него (сработает, когда агент закончит ответ):',
  saveFailed: 'Не удалось сохранить настройку.',
  system: 'Системное',
  yourMessages: 'Ваши сообщения',
  modelReplies: 'Ответы модели',
  files: 'Файлы',
  commands: 'Команды',
  search: 'Поиск, веб и MCP',
  images: 'Изображения',
  otherTools: 'Прочие инструменты',
  free: 'Свободно',
  compactReserve: 'Запас до сжатия',
  thisChat: 'Этот чат',
  otherLocal: 'Другие чаты на этом ПК',
  outside: 'Вне этого ПК',
  left: 'Осталось',
  leftLower: 'осталось',
  reset: 'сброс',
  noReadings: 'нет показаний',
  updated: 'Обновлено',
  chatAllTime: 'Этот чат за всё время',
  limits: 'Лимиты',
  fiveHours: '5 часов',
  week: 'Неделя',
  limitWord: 'лимита',
  now: 'сейчас',
  justNow: 'только что',
  readingHistory: 'Читаю историю чатов…',
  noChats: 'Нет недавних чатов.',
  partial: 'Есть запросы без замеров. Оценка неполная.',
  storageError: 'Orca не сохранила расход. Повторю при обновлении.',
  collecting: 'Собираю данные о ресурсах…',
  noResources: 'Orca не отдала данные о ресурсах.',
  memory: 'Память',
  agents: 'Агенты',
  otherTerminals: 'Другие терминалы',
  wholePc: 'Весь компьютер: занято',
  name: 'Название',
  cpu: 'ЦП',
  memoryCol: 'Память',
  demo: 'Демо: выдуманные данные',
  // status bar
  noActiveChat: 'нет активного чата',
  noActiveTip: 'Сессия: за последние 10 минут агенты не работали',
  ctxShort: 'контекст',
  fiveShort: '5ч',
  weekShort: 'нед.',
  noData: 'нет данных',
  chat: 'Чат',
  terminal: 'Терминал',
  untitled: 'Без названия'
}

const en: typeof ru = {
  tabSession: 'Context & limits',
  tabResources: 'Resources',
  langButton: 'RU',
  langTitle: 'Переключить на русский',
  plan: 'Plan',
  currentTask: 'Current task',
  of: 'of',
  context: 'Context',
  noReply: 'The model has not replied in this chat yet.',
  used: 'Used',
  autocompactAt: 'Autocompact at',
  autoWindow: 'Automatic',
  compactsNow: 'compacts right away',
  setByProject: 'Project settings set the size; this choice has no effect.',
  setByEnv: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW sets the size; this choice has no effect.',
  newChatsOnly: 'For new GPT chats.',
  openChatCommand: 'This chat was opened earlier and does not use the chosen size. To change it too, send it this (it works once the agent finishes its reply):',
  saveFailed: 'Could not save the setting.',
  system: 'System',
  yourMessages: 'Your messages',
  modelReplies: 'Model replies',
  files: 'Files',
  commands: 'Commands',
  search: 'Search, web and MCP',
  images: 'Images',
  otherTools: 'Other tools',
  free: 'Free',
  compactReserve: 'Autocompact buffer',
  thisChat: 'This chat',
  otherLocal: 'Other chats on this computer',
  outside: 'Outside this computer',
  left: 'Left',
  leftLower: 'left',
  reset: 'resets',
  noReadings: 'no readings',
  updated: 'Updated',
  chatAllTime: 'This chat, all time',
  limits: 'limits',
  fiveHours: '5 hours',
  week: 'Week',
  limitWord: 'limits',
  now: 'now',
  justNow: 'just now',
  readingHistory: 'Reading chat history…',
  noChats: 'No recent chats.',
  partial: 'Some requests have no readings. The estimate is incomplete.',
  storageError: 'Orca could not save usage. Retrying on refresh.',
  collecting: 'Collecting resource data…',
  noResources: 'Orca returned no resource data.',
  memory: 'Memory',
  agents: 'Agents',
  otherTerminals: 'Other terminals',
  wholePc: 'Whole computer: in use',
  name: 'Name',
  cpu: 'CPU',
  memoryCol: 'Memory',
  demo: 'Demo: made-up data',
  noActiveChat: 'no active chat',
  noActiveTip: 'Session: no agent worked in the last 10 minutes',
  ctxShort: 'context',
  fiveShort: '5h',
  weekShort: 'week',
  noData: 'no data',
  chat: 'Chat',
  terminal: 'Terminal',
  untitled: 'Untitled'
}

export type Strings = typeof ru
export const strings: Record<Lang, Strings> = { ru, en }

/** Decimal comma in Russian, point in English. */
export const dec = (lang: Lang, s: string): string => (lang === 'ru' ? s.replace('.', ',') : s)

export function fmtTokensIn(lang: Lang, n: number, digits1 = true): string {
  // What would round to "1000K" is a million.
  if (n < 1_000_000 && n >= (digits1 ? 999_950 : 999_500)) n = 1_000_000
  if (n >= 1_000_000) {
    const v = (n / 1_000_000).toFixed(digits1 ? (n % 1_000_000 === 0 ? 0 : 2) : 1)
    return lang === 'ru' ? `${dec(lang, v)} млн` : `${v}M`
  }
  if (n >= 1000) {
    const v = digits1 ? (n / 1000).toFixed(1) : String(Math.round(n / 1000))
    return lang === 'ru' ? `${dec(lang, v)} тыс.` : `${v}K`
  }
  return String(Math.round(n))
}

/** Reset countdown, e.g. "in 3 h 12 min". */
export function fmtInLang(lang: Lang, ms: number): string {
  if (ms <= 0) return strings[lang].now
  const min = Math.max(1, Math.round(ms / 60_000))
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60
  if (lang === 'en') {
    if (d > 0) return `in ${d} d${h ? ` ${h} h` : ''}`
    if (h > 0) return `in ${h} h${m ? ` ${m} min` : ''}`
    return `in ${m} min`
  }
  if (d > 0) return `через ${d} дн.${h ? ` ${h} ч` : ''}`
  if (h > 0) return `через ${h} ч${m ? ` ${m} мин` : ''}`
  return `через ${m} мин`
}

/** e.g. "12 min ago". */
export function fmtAgoLang(lang: Lang, ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000))
  if (min < 1) return strings[lang].justNow
  if (lang === 'en') return min < 120 ? `${min} min ago` : `${Math.round(min / 60)} h ago`
  return min < 120 ? `${min} мин назад` : `${Math.round(min / 60)} ч назад`
}

export function fmtBytesLang(lang: Lang, b: number): string {
  if (b >= 1023.5 * 1024 ** 2) return `${dec(lang, (b / 1024 ** 3).toFixed(1))} ${lang === 'ru' ? 'ГБ' : 'GB'}`
  return `${Math.round(b / 1024 ** 2)} ${lang === 'ru' ? 'МБ' : 'MB'}`
}
