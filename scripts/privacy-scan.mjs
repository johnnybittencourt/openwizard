#!/usr/bin/env node
// Before the repository goes public: scans the whole git history (every commit of every branch and tag, every line ever
// added, every author and committer, every subject) for what must not be public: secrets, e-mail addresses, personal
// paths (a user name inside them), internal host names and private addresses, plus any words you add (your company,
// clients, your own name). It only reads: rewriting history is the person's decision, never this script's.
//
//   node scripts/privacy-scan.mjs [--also "word,another"] [--all]
//
// --also (or PRIVACY_SCAN_WORDS) adds words to look for, case ignored. --all lists every occurrence, not only the first
// of each finding. Exits 1 when anything was found. Test fixtures' fake addresses (example.com, *.invalid, /home/ana...)
// are known and skipped.
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const at = argv.indexOf('--also')
const words = [...(at >= 0 ? argv[at + 1] ?? '' : '').split(','), ...(process.env.PRIVACY_SCAN_WORDS ?? '').split(',')]
  .map((w) => w.trim()).filter((w) => w.length >= 3)
const everyOne = argv.includes('--all')

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SECRET = [
  /\b(?:Bearer|Basic)\s+[\w.~+/=-]{20,}/,
  /\bsk-(?:ant-|proj-)?[\w-]{20,}/,
  /\b[rs]k_(?:live|test)_\w{16,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/,
  /\bglpat-[\w-]{20,}/,
  /\bxox[abprse]-[\w-]{10,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[\w-]{35}\b/,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|token|passw(?:or)?d|client[_-]?secret)\b["']?\s*[:=]\s*["'][^"'\s<>{}$]{16,}["']/i,
]
const EMAIL = /(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g
// Fake or public-by-design addresses the tests and docs use.
const FAKE_EMAIL = /@(?:(?:[\w-]+\.)*(?:example\.(?:com|org|net)|exemplo\.[a-z.]+|[\w-]+\.(?:invalid|test|example|localhost)|corp\.com\.br)|users\.noreply\.github\.com|github\.com|gitlab\.com|gitlab\.example\.com|b\.com|x\.test)$/i
const PATH = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}|\/home\/|\/Users\/)([\w.~-]+)/g
const FAKE_USER = /^(?:a|u|x|me|you|user|users|usuario|seu-usuario|name|ana|bob|jane|jane\.doe|JANE~1\.DOE|runner|runneradmin|linuxbrew|Public|Shared|<home>|\.\.\.)$/i
const HOST = /\b[\w-]+(?:\.[\w-]+)*\.(?:corp|internal|intranet|lan|local)\b/gi
const IP = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g
// Where fake hosts and addresses are the point (tests, fixtures, recordings); secrets, e-mails and paths are checked there too.
const FIXTURE = /(?:\.test\.[cm]?[jt]s|\/fixtures\/|\/recordings\/|\/testbin\/|^tests\/)/
const SKIP_FILE = /^(?:legal\/|package-lock\.json$)|\.(?:png|jpe?g|gif|ico|icns|woff2?|ttf|zip|gz)$/
const WORDS = words.length ? new RegExp(words.map(esc).join('|'), 'gi') : null

const found = new Map() // kind + match -> first place
let total = 0
function hit(kind, match, where) {
  total++
  const key = `${kind}\t${match}`
  if (!everyOne && found.has(key)) return
  found.set(everyOne ? `${key}\t${total}` : key, { kind, match, ...where })
}
function scan(text, where, fixture) {
  for (const re of SECRET) {
    const m = re.exec(text)
    if (m) hit('secret', m[0].slice(0, 24) + '…', where)
  }
  for (const m of text.matchAll(EMAIL)) if (!FAKE_EMAIL.test(m[0])) hit('e-mail', m[0], where)
  for (const m of text.matchAll(PATH)) if (!FAKE_USER.test(m[1])) hit('personal path', m[0], where)
  if (!fixture) {
    for (const m of text.matchAll(HOST)) if (!/(?:^|\.)(?:acme|example|exemplo)\./i.test(m[0])) hit('internal host', m[0], where)
    for (const m of text.matchAll(IP)) hit('private address', m[0], where)
  }
  if (WORDS) for (const m of text.matchAll(WORDS)) hit('word', m[0], where)
}

const git = spawn('git', ['log', '--all', '-p', '--no-color', '--no-ext-diff', '--unified=0', '--format=commit\t%H\t%an <%ae>\t%cn <%ce>\t%s'],
  { stdio: ['ignore', 'pipe', 'inherit'] })
git.on('error', (e) => {
  console.error(`privacy-scan: git: ${e.message}`)
  process.exit(2)
})
let commit = ''
let file = ''
for await (const line of readline.createInterface({ input: git.stdout, crlfDelay: Infinity })) {
  if (line.startsWith('commit\t')) {
    const [, sha, author, committer, subject] = line.split('\t')
    commit = sha.slice(0, 10)
    file = ''
    scan(`${author} ${committer}`, { commit, file: '(author/committer)' }, false)
    scan(subject ?? '', { commit, file: '(subject)' }, false)
  } else if (line.startsWith('+++ ')) {
    file = line === '+++ /dev/null' ? '' : line.slice(4).replace(/^b\//, '')
  } else if (line.startsWith('+') && file && !SKIP_FILE.test(file)) {
    scan(line.slice(1), { commit, file }, FIXTURE.test(file))
  }
}
const code = await new Promise((resolve) => (git.exitCode !== null ? resolve(git.exitCode) : git.on('close', resolve)))
if (code !== 0) {
  console.error(`privacy-scan: git log ended with ${code}`)
  process.exit(2)
}

const list = [...found.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.match.localeCompare(b.match))
if (!list.length) {
  console.log('privacy-scan: nothing found in the whole history.')
  process.exit(0)
}
console.log(`privacy-scan: ${list.length} finding(s) (${total} occurrence(s)); first commit that added each:\n`)
for (const f of list) console.log(`${f.kind.padEnd(16)} ${f.match.padEnd(40)} ${f.commit}  ${f.file}`)
console.log('\nHistory is never rewritten by this script. Decide per finding: harmless (a fake in a test), rotate the secret, or rewrite history yourself.')
process.exit(1)
