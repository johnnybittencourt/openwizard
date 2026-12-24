// Approvals that need a deliberate hold: destructive commands, or anything touching a path outside the conversation folder.
import type { AttentionView } from '../views.js'
import { toolInput, toolVerb } from './tools.js'

export type RiskLevel = 'low' | 'medium' | 'high'

const RISKY = [/\brm\s+(?:-\S+\s+)*-[a-z]*r/i, /\brm\s+.*--recursive/i, /\brd\s+.*\/s\b/i, /\bdel\s+.*\/s\b/i, /\brmdir\b/i,
  /\bRemove-Item\b/i, /(?:^|[;&|(])\s*format\s/i, /\bmkfs/i, /\bgit\s+push\b/i, /--force\b/, /\breset\s+--hard\b/,
  /\bgit\s+clean\s+(?:-\S+\s+)*-[a-z]*f/i, /\bdrop\s+table\b/i, /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i,
  /\bsudo\b/, /\bchmod\s+(?:-\S+\s+)*-[a-z]*R/, /\bnpm\s+publish\b/i]

/** Extra high-risk patterns for the risk pill (plain deletes, PowerShell download-and-exec, force push -f). */
const HIGH_CMD = [/\brm\s+\S/i, /\bdel\s+\S/i, /\bgit\s+push\b.*(?:-f\b|--force)/i,
  /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(?:iex|Invoke-Expression)\b/i,
  // Git throwing work away: a branch, a tag, a stash, a worktree, or changes not committed yet.
  /\bgit\s+(?:-C\s+\S+\s+)?(?:(?:branch|tag)\b[^;&|\n]*\s(?:-[a-z]*d[a-z]*|--del[a-z]*)(?=\s|$)|stash\s+(?:drop|clear)\b|worktree\s+remove\b|restore\s+(?!--staged\b)|(?:checkout|switch)\b[^;&|\n]*\s(?:--|\.|-f|--discard-changes)(?=\s|$))/i]

/** Commands that only inspect state when used without output redirection. */
const READONLY_BIN = new Set(['echo', 'printf', 'cat', 'ls', 'dir', 'pwd', 'head', 'tail', 'wc', 'grep', 'rg', 'egrep',
  'fgrep', 'find', 'which', 'where', 'whoami', 'id', 'env', 'printenv', 'uname', 'date', 'stat', 'file', 'tree', 'type',
  'ps', 'df', 'du', 'less', 'more', 'sort', 'uniq', 'cut', 'tr', 'diff', 'true', 'false', 'test',
  'get-content', 'get-childitem', 'get-location', 'select-string'])
const READONLY_GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'describe', 'ls-files', 'remote', 'tag', 'blame', 'shortlog'])

const norm = (path: string, cwd: string) => {
  const out: string[] = []
  const p = /^[a-z]:/i.test(cwd) ? path.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : path // Git Bash writes C:\x as /c/x
  for (const s of (/^(?:[a-z]:)?[\\/]/i.test(p) ? p : `${cwd}/${p}`).toLowerCase().split(/[\\/]+/))
    s === '..' ? out.pop() : s && s !== '.' && out.push(s)
  return out.join('/')
}
export const samePath = (p: string, cwd: string) => norm(p, cwd) === norm(cwd, cwd)
export const outside = (p: string, cwd: string) => {
  if (p.startsWith('~')) return true
  const a = norm(p, cwd), b = norm(cwd, cwd)
  return a !== b && !a.startsWith(b + '/')
}
const URL_START = /^[a-z][\w+.-]*:\/\//i
const looksLikePath = (t: string) => !URL_START.test(t) && !/^\/dev\/null$|^nul$|^\/[a-z?]{1,2}$/i.test(t)
  && (/^(?:~|\/|\\\\\w|[a-z]:[\\/])/i.test(t) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(t))

/** A word and what it joins: PowerShell reads `a,..\\b` as two files, cmd reads `a=..\\b` so, and `--prefix=/x` names a folder. */
const pieces = (t: string) => [...new Set([t, ...t.split(URL_START.test(t) ? /,/ : /[,=]/)])]

export function isRisky(a: Pick<AttentionView, 'summary' | 'detail'>, cwd: string): boolean {
  const { cmd, files: paths, dir } = toolInput(a.detail?.input)
  if (RISKY.some((r) => r.test(cmd ?? a.summary))) return true
  if (!cwd) return false
  if (dir) paths.push(dir) // the folder the command runs in; its relative paths start there
  const at = (t: string) => (dir && !/^(?:~|[a-z]:)?[\\/]/i.test(t) ? `${dir}/${t}` : t)
  if (cmd) paths.push(...cmd.split(/\s+|(?<=>)/).flatMap(pieces).map((t) => t.replace(/^\d?>+|^["']|["';]+$/g, '')).filter(looksLikePath).map(at))
  return paths.some((p) => outside(p, cwd))
}

function isReadOnlySegment(seg: string): boolean {
  const s = seg.trim()
  if (!s) return true
  if (/(?:^|[^<])>/.test(s)) return false // output redirection writes files
  const parts = s.split(/\s+/)
  let i = 0
  while (i < parts.length && /^[A-Za-z_]\w*=/.test(parts[i]!)) i++ // leading VAR=val
  const bin = (parts[i] ?? '').replace(/^["']|["']$/g, '').toLowerCase()
  const arg1 = (parts[i + 1] ?? '').toLowerCase()
  if (!bin) return true
  if (bin === 'env' && parts.length > i + 1) return false // it runs what follows
  if (bin === 'find' && parts.some((p) => /^-(?:exec|ok|delete|fprint|fls)/i.test(p))) return false
  if (READONLY_BIN.has(bin)) return true
  if (bin === 'sed') return !parts.slice(i + 1).some((p) => /^-[a-z]*i/i.test(p) || p === '--in-place')
  if (bin === 'git') {
    if (arg1 === '--version' || arg1 === '-v') return true
    if (arg1 === 'branch') return !parts.slice(i + 2).some((p) => /^-[dDmM]$|^--delete$|^--move$/.test(p))
    return READONLY_GIT.has(arg1)
  }
  if ((bin === 'node' || bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'python' || bin === 'python3')
    && (arg1 === '-v' || arg1 === '--version' || arg1 === 'ls' || arg1 === 'list')) return true
  return false
}

const READERS = new Set(['cat', 'type', 'ls', 'dir', 'pwd', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'tree', 'stat', 'cut', 'tr', 'diff',
  'sleep', 'true', 'get-content', 'get-childitem', 'get-location', 'test-path', 'out-string', 'select-string', 'select-object', 'sort-object', 'measure-object', 'format-table', 'format-list'])
const GIT_READERS = new Set(['status', 'log', 'diff', 'show', 'ls-files', 'rev-parse', 'blame', 'shortlog'])
/** One command of a line: its words, which of them were wholly quoted, and what comes after it. */
export type Simple = { words: string[]; quoted: boolean[]; loose?: true /* cmd, which knows no single quote, may cut these words at their spaces */; then: '' | ';' | '|' | '&&' | '||' }
/** The words of each command in a line; null when a shell could read it another way than this does. The line may go to bash, to
 *  PowerShell or to cmd: no variable, substitution, block, escape, redirection or typographic character that one of them obeys. */
export function simpleCommands(line: string): Simple[] | null {
  const s = line.trim().replace(/\s*2>\s*(?:&1|\/dev\/null|\$null)(?=\s|$|[;|&])/g, '')
  if (/[\n\r`<>{}()@#^!\u00a0\u2000-\u206f]|\$[\w?$^]|%\w|\\["']|""|''/.test(s)) return null
  const out: Simple[] = [{ words: [], quoted: [], then: '' }]
  let word: string | null = null
  let from = 0
  let loose = false, odd = false /* a " inside single quotes: cmd pairs the others differently */, joined = false
  const end = (at: number) => {
    if (word !== null) {
      out.at(-1)!.words.push(word)
      out.at(-1)!.quoted.push(s.slice(from, at) === `"${word}"` || s.slice(from, at) === `'${word}'`)
    }
    word = null
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (word === null) from = i
    if (c === '$' && /['"[*]/.test(s[i + 1] ?? '')) return null // bash: $'\x2f' and the like
    if (c === '"' || c === "'") {
      const j = s.indexOf(c, i + 1)
      const quoted = s.slice(i + 1, j)
      if (j < 0 || (c === "'" && /[&|;]/.test(quoted))) return null // cmd does not know single quotes
      if (c === "'") loose = true
      if (c === "'" && quoted.includes('"')) odd = true
      if (c === '"' && /[&|]/.test(quoted)) joined = true
      word = (word ?? '') + quoted
      i = j
    } else if (/\s/.test(c)) end(i)
    else if (c === ';' || c === '|' || c === '&') {
      end(i)
      const twice = s[i + 1] === c
      if (c === '&' && !twice) return null
      out.at(-1)!.then = (twice && c !== ';' ? c + c : c) as Simple['then']
      if (twice) i++
      out.push({ words: [], quoted: [], then: '' })
    } else word = (word ?? '') + c
  }
  end(s.length)
  if (odd && joined) return null
  if (loose) for (const w of out) w.loose = true
  return out.every((w) => w.words.length > 0) ? out : null
}
/** Only looks at the project, or waits. The access menu says reading is never asked, but some AIs ask about each `cat`. Strict on
 *  purpose: what it does not know, a flag that writes or runs something, and any way out of the folder still ask. */
export function onlyReads(a: Pick<AttentionView, 'summary' | 'detail'>, cwd: string): boolean {
  const { cmd } = toolInput(a.detail?.input)
  if (!cmd || !cwd || isRisky(a, cwd)) return false
  const leaves = (x: string) => looksLikePath(x) && outside(x, cwd)
  const plain = (x: string) => !/(?:^|[\\/])\.[^\\/]*[?*[]/.test(x) /* `.?` may be `..` */ && !leaves(x) && !leaves(x.replace(/\\/g, '')) /* bash drops them */ && !/^\\/.test(x)
    && !/^(?:[a-z]{2,}:|[a-z]:(?![\\/]))/i.test(x) /* Env:, HKCU:, another drive */
    && !(x.startsWith('-') && (x === '-' || /[\\/~:]|\.\./.test(x) || /^(?:-o|--out|--pre|--hostname-bin|--ext|--textc)/i.test(x)))
  return !!simpleCommands(cmd)?.every(({ words: [bin, ...args], loose }) => {
    const b = bin!.toLowerCase()
    const search = /^(?:[ef]?grep|rg|git|select-string)$/.test(b)
    if (!search && args.some((x) => x.includes('::'))) return false // PowerShell: Provider::path
    if (b === 'wc' && args.some((x) => x.startsWith('--f'))) return false // reads the files a file names
    const cut = loose ? args.flatMap((x) => x.split(/\s+/)).filter((x) => x && x !== '-') : []
    return [...args, ...cut].flatMap(pieces).every(plain) && !(b === 'tree' && args.some((x) => /^-\w*o/.test(x))) /* writes a file */ && (b === 'git' ? GIT_READERS.has(args[0] ?? '') : b === 'cd' || b === 'set-location' ? args.length === 1 : READERS.has(b))
  })
}

function isReadOnlyCommand(cmd: string): boolean {
  const trimmed = cmd.trim()
  if (!trimmed) return false
  return trimmed.split(/&&|\|\||[;|]/).every(isReadOnlySegment)
}

/** Risk level for the approval card pill: low (read-only), medium (writes/installs/other), high (destructive/sudo/outside cwd). */
export function riskLevel(a: Pick<AttentionView, 'summary' | 'detail'>, cwd: string): RiskLevel {
  if (isRisky(a, cwd)) return 'high'
  const tool = a.detail?.tool ?? ''
  const { cmd } = toolInput(a.detail?.input)
  const verb = toolVerb(tool, cmd ? 'command' : 'other')
  if (verb === 'command' || cmd) {
    const line = cmd ?? a.summary
    if (HIGH_CMD.some((r) => r.test(line))) return 'high'
    return isReadOnlyCommand(line) ? 'low' : 'medium'
  }
  if (verb === 'read' || verb === 'search' || verb === 'web') return 'low'
  return 'medium'
}
