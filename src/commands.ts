// Claude reads files with Read and searches with Grep. GPT does both through shell
// commands, often several in one call. To split context the same way for every agent,
// look at what each command does and share the result size between the parts.

export type ToolPart = 'files' | 'commands' | 'search' | 'other'
export type Mix = Partial<Record<ToolPart, number>>

const GIT = String.raw`git(?:\s+-[cC]\s+\S+)*\s+`
const FILES = new RegExp(String.raw`^(?:get-content|gc|cat|type|head|tail|nl|less|more|bat|show-lines\w*|format-hex|sed\s+-n|${GIT}show|apply_patch)\b`, 'i')
const SEARCH = new RegExp(String.raw`^(?:rg|grep|egrep|fgrep|ag|ack|findstr|select-string|sls|find|fd|where(?:\.exe)?|get-childitem|gci|ls|dir|tree|${GIT}(?:grep|ls-files))\b`, 'i')
// Lines that only set up the next command: they don't add a part of their own.
const NEUTRAL = /^(?:set-location|cd|pushd|popd|sl|function|param|try|catch|finally|else|elseif|#|\/\/|[{}()[\]]|\$OutputEncoding|\$ErrorActionPreference|\$ProgressPreference)(?:\b|\s|$)/i
// Each flag matches one way only (a dash run, then a word character), so a long line of
// flags can't make the match backtrack. It only ever sees the start of a line.
const SHELL = /^["']?[^"'\s]*?(?:powershell|pwsh|bash|sh|cmd)(?:\.exe)?["']?\s+(?:--?\w[\w-]*\s+)*?(?:-c(?:ommand)?|\/c|-lc)\s+/i
const stripShell = (line: string): string => {
  const m = line.slice(0, 400).match(SHELL)
  return m ? line.slice(m[0].length) : line
}

/** Parts touched by a shell command text (one or many lines). */
export function commandMix(text: string): Mix {
  const mix: Mix = {}
  for (const raw of text.split(/\r?\n|;|&&|\|\|/)) {
    const st = stripShell(raw.trim()).replace(/^['"`]+/, '').replace(/^\$[\w:]+\s*=\s*/, '').trim()
    if (!st || NEUTRAL.test(st)) continue
    const head = st.split('|')[0].trim()
    const part: ToolPart = FILES.test(head) ? 'files' : SEARCH.test(head) ? 'search' : 'commands'
    mix[part] = (mix[part] ?? 0) + 1
  }
  return Object.keys(mix).length ? mix : { commands: 1 }
}

/** Commands inside a Codex code mode script (template literals and cmd strings). */
export function scriptMix(script: string): Mix {
  const texts: string[] = []
  for (const m of script.matchAll(/`((?:\\[\s\S]|[^`\\])*)`/g)) texts.push(m[1])
  for (const m of script.matchAll(/\bcmd\s*:\s*"((?:\\.|[^"\\])*)"/g)) texts.push(m[1].replace(/\\n/g, '\n'))
  const mix: Mix = {}
  for (const t of texts) {
    // Helper functions the script stores for itself are code, not commands.
    if (t.includes('=>') || t.includes('tools.')) continue
    for (const [part, n] of Object.entries(commandMix(t)) as [ToolPart, number][]) mix[part] = (mix[part] ?? 0) + n
  }
  if (/\btools\.apply_patch\s*\(/.test(script)) mix.files = (mix.files ?? 0) + 1
  return Object.keys(mix).length ? mix : { commands: 1 }
}

/** The command text of a Bash, PowerShell, exec_command or shell call. */
export function callCommand(input: unknown): string | null {
  let v: any = input
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return null
    }
  }
  const c = v?.command ?? v?.cmd
  if (typeof c === 'string') return c
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) return c[c.length - 1]
  return null
}
