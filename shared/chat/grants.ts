// "Allow in this chat" (ADR-058): what one yes covers from then on. Pure: the card says it with this and the engine decides with it.
import type { AttentionView, GrantView } from '../views.js'
import { isRisky, outside, riskLevel, samePath } from './risky.js'
import { relative, toolInput, toolVerb } from './tools.js'

type Ask = Pick<AttentionView, 'summary' | 'detail'>

/** Talks to another computer: sends, publishes or fetches. Each one is asked, whatever was allowed before. */
const REACHES_OUT = /\b(?:gh|glab|ssh|scp|sftp|rsync|curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|send-mailmessage|vercel|netlify|railway|flyctl|heroku|wrangler|firebase|aws|gcloud|az|kubectl|terraform)(?:\.exe|\.cmd)?(?=\s|$)|\b(?:publish|deploy|push)\b/i
/** One command and nothing more: only such a line may be longer than what was allowed. */
const ONE = /^[^;&|<>`$(){}\n\r]+$/
/** The only commands whose yes may cover longer ones: tests, checks, builds and saving to git. What follows any other start can be another
 *  action altogether (`git branch -D`, `git config core.hooksPath`, `uv run python x.py`), so those are allowed word for word. */
const MAY_GROW = /^(?:(?:npm|pnpm|yarn|bun) (?:test|run \w[\w:.-]*)|npx (?:tsc|vitest|jest|eslint|prettier)|cargo (?:test|build|check|clippy|fmt)|go (?:test|build|vet)|dotnet (?:test|build)|git (?:add|commit))(?= |$)/
/** Flags that make even those run another program, work in another folder or undo a commit. */
const TURNS = /\s(?:--(?:am|prefi|script-s|config|dir|cwd|manifest)|-C\b|--?(?:exec|toolexec|vettool)\b)/
const grows = (line: string) => (ONE.test(line) && !TURNS.test(line) && MAY_GROW.exec(line)?.[0]) || ''
/** Files no yes for the folder covers: what starts with a dot belongs to git, to the editor or to the AIs (hooks, permissions, keys), and a
 *  name Windows reads as another one (`GIT~1`, `.git::$DATA`, `.git.`) could be one of those. */
const settings = (p: string, cwd: string) => relative(p, cwd).split(/[\\/]+/).some((s) => /^\.(?!$)|~\d|:|.[. ]$|^opencode\.jsonc?$/i.test(s))

/** Every path a change names is in the chat's folder and none is a settings file; false when it names none. */
export const staysIn = (files: readonly string[], cwd: string) => files.length > 0 && !files.some((f) => outside(f, cwd) || settings(f, cwd))

/** The command without what changes nothing in it: going to the chat's own folder first, `2>&1` and a `| tail -20` last; PowerShell's words for them too. */
function bare(cmd: string, cwd: string): string {
  const m = /^\s*(?:cd|Set-Location(?:\s+-(?:Literal)?Path)?)\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))\s*(?:&&|;)\s*([\s\S]+)$/i.exec(cmd)
  return (m && samePath(m[1] ?? m[2] ?? m[3]!, cwd) ? m[4]! : cmd)
    .replace(/\s*\|\s*(?:(?:tail|head)(?:\s+-n)?\s+-?\d+|Out-String|Select-Object\s+-(?:First|Last)\s+\d+)\s*$/i, '').replace(/\s*2>&1\s*$/, '').trim()
}

/** The command as it is remembered: in a folder inside the chat's, it says so, because the same words there may be another program. */
const lineOf = (cmd: string, dir: string | null, cwd: string) => (dir && !samePath(dir, cwd) ? `cd "${relative(dir, cwd)}" && ` : '') + bare(cmd, cwd)

/** What "allow in this chat" on this card covers; null when it must be asked every time: a risky action, one that reaches another
 *  computer, a browser action (it has its own "allow this site"), a connector or one of the app's tools. */
export function grantFor(a: Ask, cwd: string): GrantView | null {
  const tool = a.detail?.tool ?? '', input = a.detail?.input
  if (!cwd || !tool || /^(?:browser|connector)_/.test(tool) || isRisky(a, cwd) || riskLevel(a, cwd) === 'high') return null
  const { cmd, files, url, dir } = toolInput(input)
  const verb = toolVerb(tool, 'other')
  if (cmd && verb === 'command') {
    if (REACHES_OUT.test(cmd)) return null
    const line = lineOf(cmd, dir, cwd), start = grows(line), starts = a.detail.starts?.trim()
    return start && starts && begins(line, starts) ? { kind: 'command', text: start, more: true } : { kind: 'command', text: line }
  }
  if ((verb === 'edit' || verb === 'create') && !deletes(input) && staysIn(files, cwd)) return { kind: 'edits' }
  if (verb === 'web') return url ? (URL.canParse(url) ? { kind: 'site', text: new URL(url).host } : null) : { kind: 'search' }
  return null
}
const deletes = (input: unknown) => ((input as { changes?: { kind?: { type?: unknown } }[] } | null)?.changes ?? []).some?.((c) => c?.kind?.type === 'delete')
const begins = (line: string, start: string) => line === start || line.startsWith(`${start} `)

/** Whether an earlier "allow in this chat" already answers this question. */
export function covered(grants: readonly GrantView[], a: Ask, cwd: string): boolean {
  const g = grantFor(a, cwd)
  if (!g) return false
  const { cmd, dir } = toolInput(a.detail.input)
  const line = g.kind === 'command' ? lineOf(cmd!, dir, cwd) : ''
  return grants.some((x) => x.kind === g.kind && (g.kind !== 'command' ? x.text === g.text
    : x.text === line || (!!x.more && grows(line) === x.text)))
}
