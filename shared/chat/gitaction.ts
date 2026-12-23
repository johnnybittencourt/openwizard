// The Git chip's next step and the default commit text. Pure: the UI and the tests call these with a GitView.
import type { Lang } from '../i18n/index.js'
import { en, pt } from '../i18n/e3/git.js'
import type { GitNext, GitReason, GitView } from '../views.js'

const no = (reason: GitReason): GitNext => ({ action: null, reason })

/** First matching row wins. aheadDefault null (unknown) counts as "has commits the default branch lacks". */
export function nextAction(v: GitView): GitNext {
  if (!v.repo || v.shadow) return no('not_repo')
  if (v.busy) return no('git_busy')
  if (v.agentBusy) return no('busy_agent')
  if (v.op) return no('in_progress')
  if (v.detached) return no('detached')
  if (v.files > 0) return { action: 'commit' }
  if (!v.upstream) return !v.remote ? no('no_remote') : v.aheadDefault === 0 ? no('up_to_date') : v.lfs ? no('lfs') : { action: 'push' }
  if (v.ahead > 0 && v.behind > 0) return no('diverged')
  if (v.behind > 0) return no('behind')
  if (v.ahead > 0) return v.lfs ? no('lfs') : { action: 'push' }
  if (!v.onDefault && !v.pr && v.aheadDefault !== 0)
    return !v.github ? no('not_github') : v.gh === 'missing' ? no('gh_missing') : v.gh === 'no_login' ? no('gh_login') : { action: 'pr' }
  if (v.pr?.state === 'OPEN') return { action: 'view_pr' }
  return no('up_to_date')
}

/** Deterministic, editable commit text from the chosen files (names only): "Atualiza a.txt, b.ts e mais 2"; "Cria"
 *  when every one is new, "Apaga" when every one is deleted. */
export function commitMessage(files: { path: string; status: string }[], lang: Lang): string {
  const t = lang === 'en' ? en : pt
  const [a, b, c] = files.map((f) => f.path.split('/').filter(Boolean).at(-1) ?? f.path)
  const s = files.length === 0 ? '' : files.length === 1 ? t['commit.auto1'] : files.length === 2 ? t['commit.auto2']
    : files.length === 3 ? t['commit.auto3'] : t['commit.autoMore']
  const all = (st: string) => files.every((f) => f.status === st)
  const verb = all('A') ? t['commit.verbAdd'] : all('D') ? t['commit.verbDelete'] : t['commit.verbUpdate']
  const v: Record<string, string> = { v: verb, a: a ?? '', b: b ?? '', c: c ?? '', n: String(files.length - 2) }
  return s.replace(/\{(\w+)\}/g, (_, k: string) => v[k] ?? '')
}
