// What the text of a "read only" command cannot show (shared/chat/risky.ts reads only the text): a link that leads out of the
// folder, and a repository whose own Git settings run a program on `git status`. Those still ask the person.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { type Simple, simpleCommands } from '../shared/chat/risky.js'
import { toolInput } from '../shared/chat/tools.js'
import { within } from './rows.js'

const MAX_ENTRIES = 2_000 // ponytail: looked at one by one while the engine waits; past it the command asks
const real = (p: string): string | null => { try { return fs.realpathSync.native(p) } catch { return null } }
const isLink = (p: string): boolean | null => { try { return fs.lstatSync(p).isSymbolicLink() } catch { return null } }
const list = (dir: string): fs.Dirent[] => { try { return fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] } }

/** Settings that make a reading Git command run a program. NET_RUNS ones only on the network, which a reading command uses when a missing object is fetched. */
const RUNS = /^(?:core\.(?:pager|alternaterefscommand)|pager\..+|diff\.(?:external|.+\.(?:textconv|command))|filter\..+\.(?:clean|smudge|process)|hook\..+\.command|lfs\.extension\..+|gpg\.(?:.+\.)?program)$/
// http: a proxy that reads the login, a cookie file written anywhere. alias: Git looks a helper it does not have up among them.
const NET_RUNS = /^(?:core\.(?:sshcommand|askpass|gitproxy|alternaterefscommand)|credential\..+|protocol\..+|remote\..+\.(?:uploadpack|vcs|proxy\w*)|alias\.(?:remote|credential)-.+|lfs\.(?:customtransfer\..+|standalonetransferagent|.+\.standalonetransferagent)|http\.(?:.+\.)?(?:ssl\w+|schannel\w+|allowntlmauth|emptyauth|delegation|proxy\w*|cookiefile|savecookies))$/s
const NAMED_HELPER = /^(?:|manager|manager-core|gcm|store|cache(?: --timeout[ =]\d+)?|wincred|osxkeychain|libsecret|!gh auth git-credential)$/
// Letters as they are: ssh's -I loads a library, -F another config. No `\` before a closing quote or a space: the shell would go on past it.
const SSH_KEY = /^ssh(?: -i (?:(?![\\/]{2})[\w.~:/\\-]*[\w.~:/-]|"(?![\\/]{2})[\w.~:/\\ -]*[\w.~:/ -]"|'(?![\\/]{2})[\w.~:/\\ -]+')| -o ?(?:IdentitiesOnly|BatchMode)=(?:yes|no)| -F ?\/dev\/null)*$/
/** A network setting people do keep in one repository: another SSH key or user, a login keeper that comes with Git, certificates of this computer. */
const plainNet = (k: string, v: string): boolean => k === 'protocol.version' || /^http\.(?:.*\.)?(?:sslverify|sslversion|sslbackend|schannelcheckrevoke|schannelusesslcainfo|sslcertpasswordprotected)$/s.test(k) ? true
  : /^http\.(?:.*\.)?ssl(?:cainfo|capath|cert|key)$/s.test(k) ? /^(?:[a-z]:[\\/]|\/(?![\\/?])|[\w.~])[^?*]*$/i.test(v) /* a file of this computer, never a share */
  : k === 'core.sshcommand' ? SSH_KEY.test(v) : k.endsWith('.uploadpack') ? v === 'git-upload-pack'
  : /^credential\..*helper$/s.test(k) ? NAMED_HELPER.test(v) : /^credential\.(?:.*\.)?(?:username|usehttppath|provider|interactive)$/s.test(k)
/** A server, or a folder named in full on this computer. A folder beside this one can have come with it, and its settings run too; a share gets the Windows login. */
const FAR = /^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/[^\\/]|^(?!file:)(?:[\w.+-]+@[\w.-]+|[\w.-]{2,}):(?!:|[\\/]{2})/i
/** The start of a server's address, which url.<this>.insteadOf puts before the rest. */
const FAR_START = /^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/(?![\\/])|^(?!file:)(?:[\w.+-]+@[\w.-]+|[\w.-]{2,}):(?![:\\/])/i
const isLocal = (v: string): boolean => process.platform === 'win32' ? /^(?:file:\/\/\/)?[a-z]:[\\/](?![\\/])/i.test(v)
  : /^(?:file:\/\/)?\/(?!\/)/.test(v) && !/^\/(?:proc|dev)(?:\/|$)/.test(path.posix.normalize(v.replace(/^file:\/\//i, '')))
/** Whether going to the network with the repository's own settings (lower-case key, value) could run a program that came with it. */
export function ownNet(own: readonly (readonly [string, string, string])[]): boolean {
  return own.some(([k, v]) => {
    if (NET_RUNS.test(k) && !plainNet(k, v)) return true
    if (/^(?:lfs\.url|remote\..+\.(?:url|lfsurl)|submodule\..+\.url)$/s.test(k) && !FAR.test(v) && !isLocal(v)) return true
    const instead = /^url\.(.*)\.insteadof$/s.exec(k)?.[1]
    return instead !== undefined && !FAR_START.test(instead)
  })
}
/** Whether every folder the repository fetches from is one ownNet saw: no address left out, none in Git's older files. */
export function plainFolders(own: readonly (readonly [string, string, string])[], gitDirs: string[]): boolean {
  const remotes = (what: RegExp) => own.flatMap(([,, name]) => what.exec(name)?.[1] ?? []) // as written: "up" and "UP" are two remotes
  const placed = new Set(remotes(/^remote\.(.+)\.url$/is))
  return remotes(/^remote\.(.+)\.[^.]+$/is).every((r) => placed.has(r)) && own.every(([k, v]) => k !== 'extensions.partialclone' || placed.has(v))
    && !gitDirs.some((d) => ['remotes', 'branches'].some((x) => list(path.join(d, x)).length))
}
const PARTIAL = /^(?:extensions\.partialclone|remote\..+\.(?:promisor|partialclonefilter))$/
export const LFS = /^git-lfs (?:clean|smudge|filter-process)(?: --skip)?(?: -- %f)?$/

/** Asked to Git itself, so the repository and the settings are the ones the command will use. Neither question runs a program. */
function gitOnlyReads(at: string, root: string, sub: string): boolean {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), LC_ALL: 'C' }
  // -C and not cwd: Windows looks for git.exe in the cwd first, and this folder is not trusted.
  const git = (...args: string[]) => spawnSync('git', ['-C', at, ...args], { cwd: path.dirname(process.execPath), env, encoding: 'utf8', windowsHide: true, timeout: 5_000 })
  const where = git('rev-parse', '--absolute-git-dir', '--git-common-dir', '--git-path', 'hooks', '--show-toplevel')
  if (where.status !== 0) return /not a git repository/i.test(where.stderr ?? '') && sub !== 'diff' // outside one, diff compares any two files
  const [dir, common, hooks, top] = where.stdout.trim().split(/\r?\n/).map((p) => real(path.resolve(at, p)) ?? path.resolve(at, p))
  if (!dir || !common || !hooks || !top) return false
  // Its files are this folder's, or this folder is part of a bigger repository; never one kept in here that names files elsewhere.
  if (!within(top, root) && (!within(root, top) || within(dir, root) || within(common, root))) return false
  if (fs.existsSync(path.join(hooks, 'post-index-change'))) return false // the one hook status and diff run
  // ponytail: status goes into each submodule, which has settings of its own: those repositories ask
  if (fs.existsSync(path.join(common, 'modules')) || fs.existsSync(path.join(top, '.gitmodules'))) return false
  const conf = git('config', '--list', '-z', '--show-scope', '--includes')
  if (conf.status !== 0) return false
  const f = conf.stdout.split('\0')
  const own: [string, string, string][] = []
  for (let i = 0; i + 1 < f.length; i += 2) {
    const [key, ...value] = f[i + 1]!.split('\n')
    if (f[i] !== 'system' && f[i] !== 'global') own.push([key!.toLowerCase(), value.join('\n'), key!])
  }
  const partial = own.some(([k]) => PARTIAL.test(k))
  return !own.some(([k, v]) => (RUNS.test(k) && !LFS.test(v)) || (k === 'core.fsmonitor' && !/^(?:true|false|)$/i.test(v))) && !(partial && (ownNet(own) || own.some(([k]) => k.startsWith('url.')) || !plainFolders(own, [common, dir])))
}

const globbed = (s: string) => /[*?[]/.test(s)
/** A shell pattern for one name; what it cannot say exactly matches everything. */
function matcher(part: string): (name: string) => boolean {
  if (part.includes('[')) return () => true
  // Back only to the last star: a RegExp goes back over all of them, and a hostile name then holds the engine for hours.
  const fit = (want: string[], has: string[]) => {
    let w = 0, star = -1, from = 0
    for (let h = 0; h < has.length;) {
      if (want[w] === '*') {
        star = w++
        from = h
      } else if (w < want.length && (want[w] === '?' || want[w] === has[h])) {
        w++
        h++
      } else if (star >= 0) {
        w = star + 1
        h = ++from
      } else return false
    }
    while (want[w] === '*') w++
    return w === want.length
  }
  const wantUnits = part.split('').map((c) => c.toUpperCase())
  const wantCodes = [...part].map((c) => c.toUpperCase())
  // Match by UTF-16 code units (PowerShell) and Unicode code points (bash/zsh), so ? covers surrogate-pair names in either shell.
  return (name) => fit(wantUnits, name.split('').map((c) => c.toUpperCase())) || fit(wantCodes, [...name].map((c) => c.toUpperCase()))
}
/** Every file a word may name is inside root once links are followed. What does not exist cannot be read. */
function inside(root: string, cwd: string, at: string, word: string, left: { n: number }): boolean {
  let w = process.platform === 'win32' ? word.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : word // Git Bash writes C:\x as /c/x
  let from = [at]
  if (path.isAbsolute(w)) {
    const abs = w
    w = path.relative(cwd, w)
    if (path.isAbsolute(w) || /^\.\.(?:[\\/]|$)/.test(w)) return !globbed(abs) && isLink(abs) === null
    from = [cwd]
  }
  const parts = w.split(/[\\/]+/).filter((x) => x && x !== '.')
  if (parts.includes('..')) return false // after a link, a shell and we would not agree on where it leads
  for (const part of parts) {
    const next: string[] = []
    if (part.includes('**')) return from.every((dir) => noLinkOut(root, dir, left)) // some shells go all the way down
    const fits = globbed(part) ? matcher(part) : null
    for (const dir of from) {
      const found = fits ? list(dir) : null
      if ((left.n -= found?.length ?? 1) < 0) return false
      for (const p of found ? found.filter((e) => fits!(e.name)).map((e) => path.join(dir, e.name)) : [path.join(dir, part)]) {
        const link = isLink(p)
        if (link === null) continue
        if (link) { const to = real(p); if (to && !within(to, root)) return false }
        next.push(p)
      }
    }
    from = next
  }
  return true
}
/** No link below a folder leads out, for the commands that follow the ones they meet. */
function noLinkOut(root: string, dir: string, left: { n: number }, seen = new Set<string>()): boolean {
  for (const e of list(dir)) {
    if (--left.n < 0) return false
    const p = path.join(dir, e.name)
    if (e.isSymbolicLink()) {
      const to = real(p)
      if (!to || seen.has(to)) continue
      seen.add(to)
      if (!within(to, root) || !noLinkOut(root, to, left, seen)) return false
    } else if (e.isDirectory() && !noLinkOut(root, p, left, seen)) return false
  }
  return true
}

const CD = new Set(['cd', 'set-location'])
const LISTS = new Set(['get-childitem', 'ls', 'dir'])
/** It opens what it finds below a folder, links included. */
const follows = (b: string, args: string[], before: Simple[]): boolean => ((b === 'grep' || b === 'egrep' || b === 'fgrep') && args.some((x) => /^-\w*R|^--d/.test(x)))
  || (b === 'tree' && args.some((x) => /^-\w*l/.test(x))) || (b === 'ls' && args.some((x) => /^-\w*L|^--d/.test(x))) || (LISTS.has(b) && (before.at(-1)?.then === '|' || args.some((x) => /^-fo?l/i.test(x))))
  || (b === 'rg' && args.some((x) => /^-\w*L|^--fo/.test(x))) || (b === 'diff' && args.some((x) => /^-\w*r|^--r/.test(x)))
  || ((b === 'get-content' || b === 'select-string' || b === 'cat' || b === 'type') && before.at(-1)?.then === '|' && before.some((s) => LISTS.has(s.words[0]!.toLowerCase())))

/** A command that by its text only reads the project really stays in it and runs nothing else. */
export function staysHere(input: unknown, cwd: string): boolean {
  const { cmd, dir } = toolInput(input)
  const root = real(cwd)
  const line = cmd ? simpleCommands(cmd) : null
  if (!root || !line) return false
  const left = { n: MAX_ENTRIES }
  // bash drops a backslash, Windows shells follow it: both readings count.
  const fine = (at: string, w: string) => [...new Set([w, ...w.split(/[,=]/)].flatMap((x) => [x, x.replace(/\\/g, '')]))].every((x) => !x || inside(root, cwd, at, x, left))
  const go = (from: string, to: string): string | null => {
    const next = path.resolve(from, process.platform === 'win32' ? to.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : to)
    try { return fs.statSync(next).isDirectory() && within(real(next)!, root) ? next : null } catch { return null }
  }
  const first = dir ? go(cwd, dir) : cwd
  if (!first) return false
  let ats = [first] // where the shell may be: a cd written with a backslash works in Windows shells and fails in bash
  return line.every(({ words: [bin, ...args], quoted, loose, then }, i) => {
    const b = bin!.toLowerCase()
    if (CD.has(b)) { // only at the start, where it surely runs, and never in a pipe, where it moves nothing
      if (then.startsWith('|') || !line.slice(0, i).every((s) => CD.has(s.words[0]!.toLowerCase()))) return false
      const to = args[0]!, bare = to.replace(/\\/g, '')
      const next = ats.map((at) => go(at, to))
      if (next.includes(null)) return false
      if (bare !== to && ats.some((at) => isLink(path.resolve(at, bare)) !== null)) return false
      ats = [...new Set([...next.filter((p) => p !== null), ...(bare !== to ? ats : [])])]
      return true
    }
    const git = b === 'git'
    if (git && args.some((x) => /^--(?:no-i|con)/.test(x))) return false // --no-index and --contents read any file
    // grep's first word is what to look for, never a file, unless a flag says otherwise.
    const text = /^(?:[ef]?grep|rg)$/.test(b) && !args.some((x) => /^(?:-\w*[ef]|--(?:reg|fil))/.test(x)) ? args.findIndex((x) => !x.startsWith('-')) : -1
    const skip = !loose && quoted[text + 1] && !args[text - 1]?.startsWith('--') ? text : -1
    const words = loose ? [...args, ...args.flatMap((w) => w.split(/\s+/))] : args
    if (!words.every((w, j) => j === skip || ats.every((at) => fine(at, w)))) return false
    if (git) return ats.every((at) => gitOnlyReads(at, root, args[0] ?? ''))
    if (!follows(b, args, line.slice(0, i))) return true
    // The folders it names, or that the listing before it names. A pattern, a list of names, or a flag whose value may be one
    // of the names stands for the whole folder.
    const piped = line[i - 1]?.then === '|' ? line.slice(0, i).filter((s) => LISTS.has(s.words[0]!.toLowerCase())) : []
    const from = piped.length ? piped.flatMap((s) => s.words.slice(1)) : args.filter((_, j) => j !== text)
    const named = from.filter((w) => !w.startsWith('-'))
    const whole = named.some((w) => globbed(w) || /[,=]/.test(w)) || from.some((w) => w.startsWith('-') && !/^-(?:[nirRlLHhcowqsvFEuaN]+|recurse|file|force|path|name|directory)$/i.test(w))
    return ats.every((at) => {
      const dirs = whole ? [] : named.map((w) => go(at, w)).filter((p) => p !== null)
      return (dirs.length ? dirs : [at]).every((p) => noLinkOut(root, p, left))
    })
  })
}
