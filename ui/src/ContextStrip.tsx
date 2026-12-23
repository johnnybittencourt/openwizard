// The composer's context strip, under the field: where this conversation runs (the environment, when it is not this
// computer), its workspace (the project folder or a worktree) and its branch. A new draft always shows it; a started
// conversation shows it when Configurações → Aparência → "Manter o contexto do compositor" is on. In a draft the workspace
// is chosen and the branch is the one a new worktree starts from; in a started conversation the workspace is fixed and the
// branch can be switched (not while the agent works).
import { useEffect, useState } from 'react'
import type { ConversationEntry } from '../../shared/views.js'
import { Pop } from './App.js'
import { enc, getJson, postJson } from './engine.js'
import { GitChip, useGitFlow } from './GitChip.js'
import { useT } from './i18n.js'
import { CheckIcon, ChevronDownIcon, DevicesIcon, FolderIcon, GitBranchIcon, LockIcon, PlusIcon, PullRequestIcon, SearchIcon } from './icons.js'
import { parsePullUrl } from '../../shared/pulls.js'
import { openChanges } from './store.js'
import { Switch } from './Settings.js'
import { errorKey } from './status.js'
import { bumpGit, toast } from './store.js'
import './strip.css'

export type ProjectGit = { repo: boolean; branch: string | null; head7: string | null; unborn: boolean }
type Branch = { name: string; remote: boolean; current: boolean; elsewhere: boolean }
const NAME = /^[\w./@+-]+$/
/** "#12", "12" or a pull request or merge request link typed in the search: the number to check out, and the repository a link names. */
export function prRef(q: string): { number: number; repo?: string } | null {
  const t = q.trim()
  const m = /^#?(\d{1,7})$/.exec(t)
  if (m) return { number: Number(m[1]) }
  const u = parsePullUrl(t)
  return u && u.number < 10_000_000 ? { number: u.number, repo: u.repo } : null
}

/** The environment this window talks to, when it is not this computer (desktop only). */
function useRemoteEnv(): string | null {
  const [name, setName] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void window.desktop?.envs?.list().then((l) => live && l && setName(l.current === 'local' ? null : (l.items.find((e) => e.id === l.current)?.name ?? null))).catch(() => {})
    return () => void (live = false)
  }, [])
  return name
}

type Draft = { git: ProjectGit | null; projectId: string; where: 'project' | 'worktree'; folder: string; base: string | undefined; fromOrigin: boolean | undefined
  onWhere(w: 'project' | 'worktree'): void; onBase(b: string | undefined): void; onFromOrigin(v: boolean): void; onChanged(): void }

export function ContextStrip(p: { convId: string | null; entry?: ConversationEntry; busy: boolean; draft?: Draft; chip: boolean; keep?: boolean; focus(): void; onTerminal?(): void }) {
  const t = useT()
  const env = useRemoteEnv()
  const d = p.draft
  // A started conversation's branch and Git step live in the header (HeaderGit): the strip under its box only carries the
  // environment and the place, when the person keeps it.
  if (p.convId ? !(p.keep && (env || p.chip)) : !d?.git && !env) return null
  return (
    <div className="strip" data-testid="context-strip" role="group" aria-label={t('strip.label')}>
      {env && (!p.convId || p.keep) && <span className="cmp-pillbtn cmp-locked" data-testid="strip-env" title={t('strip.env', { name: env })}><DevicesIcon size={14} /><span className="cmp-pill-label">{env}</span></span>}
      {p.chip && <WhereChip convId={p.convId} entry={p.entry} draft={d} focus={p.focus} />}
      <span className="cmp-gap" />
      {!p.convId && d?.git && (
        <BranchPicker scope={{ projectId: d.projectId }} base={d.where === 'worktree' ? { value: d.base ?? d.git.branch ?? 'HEAD', fromOrigin: d.fromOrigin, onFromOrigin: d.onFromOrigin, onPick: d.onBase } : undefined}
          current={d.git.branch} onChanged={d.onChanged} busy={false} />
      )}
    </div>
  )
}

/** Git of a started conversation, in its header: the branch (switch it, not while the agent works), the details popover
 *  and the next step (Commit / Push / Abrir PR / Ver PR). Nothing outside a Git folder. */
export function HeaderGit({ convId, entry, busy, onTerminal }: { convId: string; entry: ConversationEntry; busy: boolean; onTerminal?: (() => void) | undefined }) {
  const git = useGitFlow(convId, entry)
  const { view } = git
  if (!view?.repo || view.shadow) return null
  return (
    <span className="hdr-git" data-testid="header-git">
      <BranchPicker scope={{ convId }} busy={busy} current={view.branch} down />
      <GitChip convId={convId} entry={entry} git={git} compact down onOpenChanges={() => openChanges(convId, { scope: { kind: 'uncommitted' } })} onOpenTerminal={onTerminal} />
    </span>
  )
}

/** The workspace: a draft picks the project folder or a new worktree; a started conversation shows where it got to, locked. */
export function WhereChip({ convId, entry, draft, focus }: { convId: string | null; entry?: ConversationEntry; draft?: Draft; focus(): void }) {
  const t = useT()
  if (convId) {
    return (
      <span className="cmp-pillbtn cmp-locked" data-testid="where-chip" title={t('where.locked')}>
        <LockIcon size={12} />
        <span className="cmp-pill-label">{entry?.worktree ? t('where.lockedWorktree', { branch: entry.worktree.branch }) : t('where.project')}</span>
      </span>
    )
  }
  if (!draft?.git) return null
  const { git, where, folder } = draft
  const placeLabel = where === 'worktree' ? t('where.worktree') : t('where.project')
  return (
    <Pop className="cmp-pillbtn" testid="where-chip" label={`${t('where.title')}: ${placeLabel}`} align="left" width={300}
      button={<>{where === 'worktree' ? <GitBranchIcon size={14} /> : <FolderIcon size={14} />}<span className="cmp-pill-label">{placeLabel}</span><ChevronDownIcon size={12} /></>}>
      {(close) => (
        <div className="menu cmp-where" role="menu" aria-label={t('where.title')}>
          <p className="cmp-where-title">{t('where.title')}</p>
          <button type="button" className="menu-item cmp-where-item" role="menuitemradio" aria-checked={where === 'project'}
            onClick={() => (draft.onWhere('project'), close(), focus())}>
            <FolderIcon size={14} />
            <span className="cmp-where-text">
              <span>{t('where.project')}</span>
              <span className="cmp-where-path" title={folder}>{folder}</span>
            </span>
            {where === 'project' && <CheckIcon size={14} />}
          </button>
          <button type="button" className="menu-item cmp-where-item" role="menuitemradio" data-testid="where-worktree" aria-checked={where === 'worktree'}
            aria-disabled={git.unborn} onClick={() => !git.unborn && (draft.onWhere('worktree'), close(), focus())}>
            <GitBranchIcon size={14} />
            <span className="cmp-where-text">
              <span>{t('where.worktree')}</span>
              <span className="cmp-where-desc">{git.unborn ? t('where.unborn') : t('where.worktreeDesc', { branch: draft.base ?? git.branch ?? 'HEAD' })}</span>
            </span>
            {where === 'worktree' && <CheckIcon size={14} />}
          </button>
        </div>
      )}
    </Pop>
  )
}

type Scope = { convId: string } | { projectId: string }
const root = (s: Scope) => ('convId' in s ? `/api/conversations/${enc(s.convId)}` : `/api/projects/${enc(s.projectId)}`)

export function BranchPicker({ scope, busy, base, current, onChanged, down }: { scope: Scope; busy: boolean; current: string | null; onChanged?(): void
  base?: { value: string; fromOrigin: boolean | undefined; onFromOrigin(v: boolean): void; onPick(b: string | undefined): void }; down?: boolean }) {
  const t = useT()
  const label = base ? base.value : (current ?? t('git.detached'))
  return (
    <Pop className="cmp-pillbtn strip-branch" testid="strip-branch" label={t(base ? 'strip.branchBase' : 'strip.branch', { branch: label })} title={t(base ? 'strip.branchBase' : 'strip.branch', { branch: label })}
      width={320} up={!down} align="right" button={<><GitBranchIcon size={14} /><span className="cmp-pill-label strip-name">{label}</span><ChevronDownIcon size={12} /></>}>
      {(close) => <BranchList scope={scope} busy={busy} base={base} close={close} onChanged={onChanged} />}
    </Pop>
  )
}

function BranchList({ scope, busy, base, close, onChanged }: { scope: Scope; busy: boolean; close(): void; onChanged?: (() => void) | undefined
  base?: { value: string; fromOrigin: boolean | undefined; onFromOrigin(v: boolean): void; onPick(b: string | undefined): void } | undefined }) {
  const t = useT()
  const [q, setQ] = useState('')
  const [list, setList] = useState<{ q: string; current: string | null; branches: Branch[] } | null>(null)
  const [working, setWorking] = useState(false)
  const url = root(scope)
  useEffect(() => {
    let live = true
    const id = setTimeout(() => void getJson<{ current: string | null; branches: Branch[] }>(`${url}/branches?q=${enc(q)}`).then((r) => live && r.body && setList({ q, ...r.body })), q ? 150 : 0)
    return () => (live = false, clearTimeout(id), undefined)
  }, [url, q])
  const exact = list?.branches.some((b) => b.name === q.trim()) ?? false
  const pr = !base && 'convId' in scope && !busy ? prRef(q) : null // a started conversation: gh checks the pull request out in its folder
  const can = !base && !busy && !pr && NAME.test(q.trim()) && !q.trim().startsWith('-') && !exact
  async function go(branch: string, create: boolean) {
    if (base) return base.onPick(branch === list?.current ? undefined : branch), close()
    if (busy || working) return
    setWorking(true)
    const r = await postJson<{ branch: string }>(`${url}/git/checkout`, { branch, ...(create && { create: true }) })
    setWorking(false)
    if (r.body) {
      toast({ text: t('strip.switched', { branch: r.body.branch }) })
      if ('convId' in scope) bumpGit(scope.convId)
      onChanged?.()
      close()
    } else toast({ text: r.code === 'other' && r.text ? t('git.err.other', { text: r.text }) : t(errorKey(r.code ?? 'offline')), error: [r.code, r.text].filter(Boolean).join(': ') || 'offline' })
  }
  async function checkoutPr(ref: { number: number; repo?: string }) {
    if (busy || working) return
    setWorking(true)
    const r = await postJson<{ branch: string }>(`${url}/git/checkout-pr`, ref)
    setWorking(false)
    if (r.body) {
      toast({ text: t('strip.prSwitched', { n: ref.number, branch: r.body.branch }) })
      if ('convId' in scope) bumpGit(scope.convId)
      onChanged?.()
      close()
    } else toast({ text: r.code === 'other' && r.text ? t('git.err.other', { text: r.text }) : t(errorKey(r.code ?? 'offline')), error: [r.code, r.text].filter(Boolean).join(': ') || 'offline' })
  }
  return (
    <div className="strip-pop" role="group" aria-label={t(base ? 'strip.branchBase' : 'strip.branch', { branch: '' }).trim()}>
      <label className="strip-search">
        <SearchIcon size={14} />
        <input autoFocus value={q} placeholder={t('strip.search')} aria-label={t('strip.search')} data-testid="strip-search" onChange={(e) => setQ(e.target.value)} />
      </label>
      {busy && !base && <p className="git-muted strip-note">{t('strip.busy')}</p>}
      <ul className="strip-list" data-testid="strip-branches">
        {list?.branches.map((b) => {
          const off = !base && (busy || b.elsewhere)
          const picked = base ? b.name === base.value : b.current
          return (
            <li key={b.name}>
              <button type="button" className="git-row git-act" aria-disabled={off || undefined} aria-current={picked || undefined} title={b.elsewhere && !base ? t('strip.elsewhere') : undefined}
                onClick={() => !off && void go(b.name, false)}>
                <GitBranchIcon size={14} />
                <span className="git-row-text"><code className="git-name">{b.name}</code></span>
                {b.remote && <span className="git-muted">{t('strip.remote')}</span>}
                {picked && <CheckIcon size={14} />}
              </button>
            </li>
          )
        })}
        {pr && (
          <li>
            <button type="button" className="git-row git-act" data-testid="strip-checkout-pr" onClick={() => void checkoutPr(pr)}>
              <PullRequestIcon size={14} /><span className="git-row-text">{t('strip.checkoutPr', { n: pr.number })}</span>
            </button>
          </li>
        )}
        {can && (
          <li>
            <button type="button" className="git-row git-act" data-testid="strip-create" onClick={() => void go(q.trim(), true)}>
              <PlusIcon size={14} /><span className="git-row-text">{t('strip.create', { name: q.trim() })}</span>
            </button>
          </li>
        )}
      </ul>
      {list && !list.branches.length && !can && !pr && <p className="git-muted strip-note">{t('strip.none')}</p>}
      {base && (
        <div className="git-row strip-origin">
          <span className="git-row-text"><span>{t('strip.fromOrigin')}</span><span className="git-muted">{t('strip.fromOriginDesc')}</span></span>
          <Switch testid="strip-from-origin" label={t('strip.fromOrigin')} on={base.fromOrigin ?? false} onChange={base.onFromOrigin} />
        </div>
      )}
    </div>
  )
}
