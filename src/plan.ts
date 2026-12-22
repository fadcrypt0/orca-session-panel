import type { PlanTask } from './protocol'

const completed = /^(?:\[x\]|✅|☑|✓|✔|готово|сделано|выполнено|завершено|done|completed)/iu
const active = /^(?:\[(?:~|>|-)\]|🔄|▶|●|🟡|в работе|в процессе|сейчас|in progress|working on|now)/iu
const pending = /^(?:\[ \]|⬜|☐|○|⚪|⏳|дальше|далее|затем|потом|ожидает|в очереди|next|pending|to do)/iu

/** In Codex code mode the model calls nested tools from a JavaScript cell, so the rollout
 * only has the script: `await tools.update_plan({ plan: [{ step: '…', status: 'completed' }] })`.
 * Read the last such call's argument when it is a plain literal. Never evaluate the script:
 * anything computed (variables, template interpolation, calls) means no plan. */
export function codePlanArgs(script: string): unknown {
  const at = script.lastIndexOf('update_plan(')
  if (at < 0) return null
  let i = at + 'update_plan('.length
  while (/\s/.test(script[i] ?? '')) i++
  if (script[i] !== '{') return null
  let json = ''
  let depth = 0
  const quote = (s: string) => JSON.stringify(s)
  while (i < script.length) {
    const c = script[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === '/' && script[i + 1] === '/') { i = script.indexOf('\n', i); if (i < 0) return null; continue }
    if (c === '/' && script[i + 1] === '*') { i = script.indexOf('*/', i); if (i < 0) return null; i += 2; continue }
    if (c === '"' || c === "'" || c === '`') {
      let out = ''
      let j = i + 1
      for (; j < script.length && script[j] !== c; j++) {
        if (c === '`' && script[j] === '$' && script[j + 1] === '{') return null
        if (script[j] === '\\') {
          const e = script[++j]
          const map: Record<string, string> = { n: '\n', t: '\t', r: '', '0': '' }
          const code = /^(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/i.exec(script.slice(j, j + 9))
          const point = code ? parseInt(code[1] ?? code[2] ?? code[3], 16) : NaN
          if (code && point <= 0x10ffff) { out += String.fromCodePoint(point); j += code[0].length - 1 }
          else out += map[e] ?? e
        } else out += script[j]
      }
      if (j >= script.length) return null
      json += quote(out)
      i = j + 1
      continue
    }
    if (c === '{' || c === '[') { depth++; json += c; i++; continue }
    if (c === '}' || c === ']') {
      json = json.replace(/,$/, '') + c
      i++
      if (--depth === 0) break
      continue
    }
    if (c === ',' || c === ':') { json += c; i++; continue }
    const word = script.slice(i).match(/^[A-Za-z_$][\w$]*/)?.[0]
    if (word) {
      i += word.length
      let k = i
      while (/\s/.test(script[k] ?? '')) k++
      if (script[k] === ':') json += quote(word)
      else if (word === 'true' || word === 'false' || word === 'null') json += word
      else return null
      continue
    }
    const n = script.slice(i).match(/^-?\d+(?:\.\d+)?/)?.[0]
    if (!n) return null
    json += n
    i += n.length
  }
  if (depth !== 0) return null
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

/** Recognize explicit progress lists in assistant commentary only. A plain list of
 * recommendations, a user's checklist or a snippet in a code block isn't a plan. */
export function textPlan(text: string): PlanTask[] | null {
  const lines = text.replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/g, '').split(/\r?\n/)
  let tasks: PlanTask[] = []
  let marked = 0
  let heading = false
  const ready = () => tasks.length >= 2 && (heading || marked >= 2 || tasks.some((t) => t.status === 'in_progress'))
  for (const line of lines) {
    const clean = line.replace(/\*\*/g, '').trim()
    if (!clean) continue
    const row = clean.match(/^(?:[-*+•]|\d+[.)])\s+(.+)$/u)
    if (!row && !/^(?:[✅☑✓✔●○☐▶]|\[[x ~>-]\])/iu.test(clean)) {
      if (ready()) break
      tasks = []
      marked = 0
      heading = /^(?:план(?: работы| действий)?|plan|work plan)\s*:?$/iu.test(clean)
      continue
    }
    let content = (row?.[1] ?? clean).trim()
    let status: PlanTask['status'] = 'pending'
    for (const [pattern, state] of [[completed, 'completed'], [active, 'in_progress'], [pending, 'pending']] as const) {
      const label = content.match(pattern)?.[0]
      if (!label) continue
      const rest = content.slice(label.length)
      if (/^\p{L}/u.test(label) && !/^[\s:·.()–—-]/u.test(rest)) continue
      status = state
      content = rest.replace(/^[\uFE0F\s:·.()–—-]+/u, '').trim()
      marked++
      break
    }
    if (content) tasks.push({ content: content.slice(0, 300), status })
    if (tasks.length > 20) return null
  }
  return ready() ? tasks : null
}
