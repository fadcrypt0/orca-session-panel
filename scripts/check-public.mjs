#!/usr/bin/env node
// Blocks personal data from reaching this public repository.
//
//   node scripts/check-public.mjs            check files and commits not yet on origin
//   node scripts/check-public.mjs <range>... check these git ranges (used by a pre-push hook)
//
// Checks file contents, every commit in range, commit authors, dates and time zones, and image
// metadata. Extra private words (names, hosts, accounts) go one per line into
// .git/info/private-words, which git never commits or pushes.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
const gitBuf = (...args) => execFileSync('git', args, { maxBuffer: 256 * 1024 * 1024 })

const PATTERNS = [
  ['home folder path', /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}(?!<|\$|%|you\b|name\b|USERNAME\b)[^\\/\s'"`]+/i],
  ['home folder path', /\/(?:home|Users)\/(?!<|\$|you\b|me\b|runner\b|name\b)[A-Za-z0-9._-]{2,}/],
  ['email address', /[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.(?:com|org)|anthropic\.com)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY/],
  ['token', /\b(?:ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,})/],
  ['crypto secret', /(?:^|[^0-9a-fA-F])0x[0-9a-fA-F]{64}(?:[^0-9a-fA-F]|$)/],
  ['local IP address', /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/]
]
const OK_EMAIL = /@users\.noreply\.github\.com$|^noreply@github\.com$/i
const IMAGE = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?)$/i
const PNG_META = ['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']

function privateWords() {
  const file = path.join(git('rev-parse', '--git-common-dir').trim(), 'info', 'private-words')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((w) => w.trim())
    .filter((w) => w && !w.startsWith('#'))
}

const words = privateWords()
const problems = []

function scanText(where, text) {
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    for (const [what, re] of PATTERNS) if (re.test(line)) problems.push(`${where}:${i + 1}: ${what}`)
    const low = line.toLowerCase()
    for (const w of words) if (low.includes(w.toLowerCase())) problems.push(`${where}:${i + 1}: private word #${words.indexOf(w) + 1}`)
  })
}

function scanImage(where, buf) {
  if (!/\.png$/i.test(where)) {
    problems.push(`${where}: use PNG only (other formats can carry EXIF data)`)
    return
  }
  for (let at = 8; at + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(at)
    const type = buf.toString('latin1', at + 4, at + 8)
    if (PNG_META.includes(type)) problems.push(`${where}: PNG metadata chunk ${type} (strip it)`)
    at += 12 + len
  }
}

function scanTree(ref) {
  const files = ref
    ? git('ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean)
    : git('ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter(Boolean)
  for (const f of files) {
    scanText(`${f} (name)`, f)
    let buf
    try {
      buf = ref ? gitBuf('show', `${ref}:${f}`) : readFileSync(f)
    } catch {
      continue
    }
    if (IMAGE.test(f)) scanImage(f, buf)
    else if (!buf.includes(0)) scanText(f, buf.toString('utf8'))
  }
}

function scanCommits(range) {
  const shas = git('rev-list', ...range.split(' ').filter(Boolean)).split('\n').filter(Boolean)
  for (const sha of shas) {
    const short = sha.slice(0, 8)
    const [an, ae, ad, cn, ce, cd] = git('show', '-s', '--format=%an%n%ae%n%ai%n%cn%n%ce%n%ci', sha).split('\n')
    for (const e of [ae, ce]) if (!OK_EMAIL.test(e)) problems.push(`commit ${short}: email is not a GitHub noreply address`)
    for (const d of [ad, cd]) if (!/\+0000$/.test(d.trim())) problems.push(`commit ${short}: date has a local time zone (commit with TZ=UTC)`)
    scanText(`commit ${short} message`, git('show', '-s', '--format=%B', sha))
    scanText(`commit ${short} author`, `${an}\n${cn}`)
    const patch = git('show', '--format=', '--no-color', '--unified=0', sha)
    scanText(`commit ${short} diff`, patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n'))
  }
}

const ranges = process.argv.slice(2)
if (ranges.length === 0) {
  scanTree(null)
  let upstream = ''
  try {
    upstream = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}').trim()
  } catch {
    upstream = ''
  }
  scanCommits(upstream ? `${upstream}..HEAD` : 'HEAD --not --remotes')
} else {
  for (const r of ranges) {
    scanCommits(r)
    const tip = r.split(' ')[0].split('..').pop()
    if (tip) scanTree(tip)
  }
}

const unique = [...new Set(problems)]
if (unique.length) {
  console.error(`Personal data check failed (${unique.length}):`)
  for (const p of unique.slice(0, 50)) console.error(`  ${p}`)
  process.exit(1)
}
console.log(`Personal data check passed (${words.length} private words).`)
