// The composer strip's Git: a chip with +/− (hidden when the folder has no Git), the next-step button
// (Commit / Push / Abrir PR / Ver PR, or why not) and the popover: folder, branch, next step, uncommitted changes,
// project actions and the PR. Refetched on window focus (>= 10 s apart), when a turn's restore point changes and
// after its own actions.
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { nextAction } from '../../shared/chat/gitaction.js'
import type { Key, Vars } from '../../shared/i18n/index.js'
import { ptBR } from '../../shared/i18n/pt-BR.js'
import type { ActionView, ConversationEntry, DiffFile, GitNext, GitView } from '../../shared/views.js'
import { Pop } from './App.js'
import { CommitDialog, PushDialog } from './CommitDialog.js'
import { PrDialog } from './PrDialog.js'
import { enc, getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { ChevronRightIcon, CopyIcon, FolderIcon, GitBranchIcon, GitForkIcon } from './icons.js'
import { openPullTab } from './panelStore.js'
import { errorKey } from './status.js'
import { runAction, toast, useEngineState, useConvMeta, useGitTick } from './store.js'
import { showAction } from './Terminal.js'
import './git.css'

// --- shared by the Git components -------------------------------------------------------------------------

type T = (k: Key, v?: Vars) => string
/** A Git route's refusal: <scope>.err.<code> when it says more, Git's own words for `other`, else error.<code>. */
export function errText(t: T, scope: 'commit' | 'push' | 'pr', code: string | null, text?: string): string {
  const c = code ?? 'offline'
  const k = `${scope}.err.${c}`
  if (k in ptBR) return t(k as Key)
  return c === 'other' && text ? t('git.err.other', { text }) : t(errorKey(c))
}
/** Why the next step cannot run: git.why.<reason> (short), else the reason's error.<code> text. */
const whyText = (t: T, reason: string, agent: string): string =>
  t((`git.why.${reason}` in ptBR ? `git.why.${reason}` : errorKey(reason)) as Key, { agent })
/** Opens a link outside the app (the desktop shell routes window.open to the system browser). */
export const external = (url: string): void => void (/^https:\/\//.test(url) && window.open(url, '_blank', 'noopener,noreferrer'))
/** "+3 −1" (nothing when both are 0). */
export const Nums = ({ added, removed }: { added: number | null; removed: number | null }) =>
  added || removed ? <span className="git-nums"><span className="git-add">+{added ?? 0}</span> <span className="git-del">−{removed ?? 0}</span></span> : null

/** The A/M/D/R/T badge of a changed file (commit dialog, Mudanças). */
export function Status({ s }: { s: DiffFile['status'] }) {
  const label = useT()(`commit.status.${s}`)
  return <span className={`git-st git-st-${s}`} title={label} aria-label={label}>{s}</span>
}


/** The conversation's Git view, refetched on the store's Git tick (checkpoint.changed, focus >= 10 s apart, bumpGit),
 *  when its turn starts or ends (agentBusy) and on demand. */
export function useGit(convId: string): { view: GitView | null; load(): Promise<void> } {
  const [view, setView] = useState<GitView | null>(null)
  const seq = useRef(0) // the chip stays mounted across conversations: only the latest request may land
  const load = useCallback(async () => {
    const n = ++seq.current
    const r = await getJson<GitView>(`/api/conversations/${enc(convId)}/git`)
    if (r.body && n === seq.current) setView(r.body)
  }, [convId])
  useEffect(() => () => void ++seq.current, [convId])
  useEffect(() => setView(null), [convId])
  const c = useConvMeta(convId)
  const sig = `${useGitTick(convId)}|${c?.turn?.id}|${c?.turn?.state}`
  const live = !!c?.loaded // a draft or a conversation still being created has no route yet
  useEffect(() => void (live && load()), [sig, load, live])
  return { view, load }
}

// --- the chip -------------------------------------------------------------------------------------------------

export type Work = 'commit' | 'push' | 'pr' | null
const LABEL: Record<NonNullable<GitNext['action']>, Key> = { commit: 'git.commit', push: 'git.push', pr: 'git.pr', view_pr: 'git.viewPr' }
const WORKING: Record<NonNullable<Work>, Key> = { commit: 'git.committing', push: 'git.pushing', pr: 'git.opening' }
/** The button's label when nothing can be done: the step the reason is about. */
const idleLabel = (n: GitNext): Key =>
  n.reason === 'not_github' || n.reason === 'gh_missing' || n.reason === 'gh_login' ? 'git.pr'
  : n.reason === 'lfs' || n.reason === 'diverged' || n.reason === 'behind' || n.reason === 'detached' ? 'git.push' : 'git.commit'

/** The chip's and the details card's shared Git state: the view, the running step, the dialogs and the step runner. */
export function useGitFlow(convId: string, entry: ConversationEntry) {
  const t = useT()
  const { view, load } = useGit(convId)
  const agent = useEngineState()?.agents.find((a) => a.id === entry.agentId)?.name ?? ''
  const [work, setWork] = useState<Work>(null)
  const [dialog, setDialog] = useState<'commit' | 'push' | 'pr' | null>(null)
  const fail = (scope: 'push' | 'pr', r: { code: string | null; text?: string }) =>
    toast({ text: errText(t, scope, r.code, r.text), error: [r.code, r.text].filter(Boolean).join(': ') || 'offline' })
  async function push(confirmDefault: boolean) {
    setDialog(null)
    setWork('push')
    const r = await postJson<{ upstream: string }>(`/api/conversations/${enc(convId)}/git/push`, { confirmDefault })
    setWork(null)
    if (r.body) toast({ text: t('push.done', { upstream: r.body.upstream }) })
    else if (r.code === 'confirm_default') setDialog('push')
    else fail('push', r)
    void load()
  }
  async function openPr() {
    setWork('pr')
    const r = await postJson<{ number: number; existed: boolean }>(`/api/conversations/${enc(convId)}/git/pr`)
    setWork(null)
    // ponytail: toasts have no action button yet; the next step turns into "Ver PR #n" and the popover lists the PR.
    if (r.body) toast({ text: t(r.body.existed ? 'pr.exists' : 'pr.done', { n: r.body.number }) })
    else fail('pr', r)
    void load()
  }
  const run = (a: GitNext['action']) => {
    if (work || !view) return
    if (a === 'commit') setDialog('commit')
    if (a === 'push') view.onDefault ? setDialog('push') : void push(false)
    if (a === 'pr') void openPr()
    if (a === 'view_pr' && view.pr && !openPullTab(convId, view.pr.url)) external(view.pr.url)
  }
  const dialogs = view && (
    <>
      {dialog === 'commit' && (
        <CommitDialog convId={convId} git={view} onClose={() => setDialog(null)} onDone={() => (setDialog(null), void load())} />
      )}
      {dialog === 'push' && (
        // The branch the push lands on is the default one (the engine asks the same way for a branch that tracks it).
        <PushDialog branch={view.defaultBranch ?? view.branch ?? ''} onCancel={() => setDialog(null)} onConfirm={() => void push(true)} />
      )}
      {dialog === 'pr' && <PrDialog convId={convId} onClose={() => setDialog(null)} onDone={() => void load()} />}
    </>
  )
  /** The popover's "Criar PR/MR…": the form, for GitHub and GitLab alike. */
  const newPr = () => !work && setDialog('pr')
  return { view, work, agent, run, dialogs, newPr }
}

export type GitFlow = ReturnType<typeof useGitFlow>
/** The Git popover chip and the next step. `compact` leaves the branch name to the branch picker beside it; `down` opens
 *  the popover downward (the header) instead of up. */
export function GitChip({ convId, entry, git, onOpenChanges, onOpenTerminal, compact, down }: { convId: string; entry: ConversationEntry; git: GitFlow
  onOpenChanges(scope: 'uncommitted'): void; onOpenTerminal?(name: string): void; compact?: boolean; down?: boolean }) {
  const t = useT()
  const { view, work, agent, run, dialogs, newPr } = git
  if (!view?.repo || view.shadow) return null
  const branch = view.branch ?? t('git.detached')
  const up = !!compact && !down
  return (
    <>
      <Pop className={compact ? 'cmp-pillbtn git-chip' : 'pill chip-btn git-chip'} testid="git-chip" label={t('git.chip', { branch })} title={branch} width={300} up={up} align={up ? 'left' : 'right'}
        button={<>{compact ? <GitForkIcon size={14} /> : <GitBranchIcon size={14} />}{!compact && <span className="git-branch">{branch}</span>}<Nums added={view.added} removed={view.removed} /></>}>
        {(close) => <Popover convId={convId} entry={entry} view={view} close={close} onOpenChanges={onOpenChanges} onOpenTerminal={onOpenTerminal} onNewPr={newPr}
          next={<NextButton view={view} work={work} agent={agent} onRun={run} inline />} />}
      </Pop>
      <span className="git-next-hdr"><NextButton view={view} work={work} agent={agent} onRun={run} testid="git-next" /></span>
      {dialogs}
    </>
  )
}

/** The next step. When it cannot run it still says why: on screen in the popover (inline), and as a toast when the
 *  header button is clicked; title and aria-describedby carry it too. */
export function NextButton({ view, work, agent, onRun, testid, inline }: { view: GitView; work: Work; agent: string; onRun(a: GitNext['action']): void
  testid?: string; inline?: boolean }) {
  const t = useT()
  const id = useId()
  const n = nextAction(view)
  const why = n.reason && !n.action ? whyText(t, n.reason, agent) : ''
  const off = !n.action || !!work
  const click = () => (!off ? onRun(n.action) : !work && why && !inline && toast({ text: why }))
  return (
    <>
      <button type="button" className="btn git-next" data-testid={testid} aria-disabled={off || undefined} title={why || undefined}
        aria-describedby={why ? id : undefined} aria-busy={!!work || undefined} onClick={click}>
        {work && <span className="git-spin" aria-hidden="true" />}
        {t(work ? WORKING[work] : n.action ? LABEL[n.action] : idleLabel(n), { n: view.pr?.number ?? '' })}
      </button>
      {why && <span id={id} className={inline ? 'git-why' : 'git-sr'} data-testid={inline ? 'git-why' : undefined}>{why}</span>}
    </>
  )
}

/** The popover's rows. `show` picks them (the details card hides what the person turned off); the chip shows all. */
export type GitParts = { environment: boolean; scripts: boolean; branch: boolean; gitActions: boolean; changes: boolean }
const ALL_PARTS: GitParts = { environment: true, scripts: true, branch: true, gitActions: true, changes: true }
export function Popover({ convId, entry, view, next, close, onOpenChanges, onOpenTerminal, onNewPr, show = ALL_PARTS }: { convId: string; entry: ConversationEntry; view: GitView | null
  next: React.ReactNode; close(): void; onOpenChanges(scope: 'uncommitted'): void; onOpenTerminal?(name: string): void; onNewPr?(): void; show?: GitParts }) {
  const t = useT()
  const [actions, setActions] = useState(false)
  const copy = (s: string, done: string) => void navigator.clipboard.writeText(s).then(() => toast({ text: done }), () => toast({ key: 'common.copyFailed' }))
  const folder = entry.worktree ? t('git.folderWorktree') : entry.projectId ? t('git.folderProject') : t('git.folder')
  const git = !!view && view.repo && !view.shadow
  const worktree = entry.worktree
  return (
    <div className="git-pop" role="group" data-testid="git-popover" aria-label={t('git.menu')}>
      {show.environment && (
        <div className="git-row">
          <FolderIcon size={14} />
          <span className="git-row-text"><span>{folder}</span><code className="git-path" title={entry.cwd}>{entry.cwd}</code>
            {worktree && show !== ALL_PARTS && <span className="git-muted">{t('td.fromBase', { base: worktree.base })}</span>}</span>
          <button type="button" className="icon-btn" aria-label={t('panel.copyPath')} title={t('panel.copyPath')} onClick={() => copy(entry.cwd, t('common.pathCopied'))}>
            <CopyIcon size={14} />
          </button>
        </div>
      )}
      {git && show.branch && (
        <div className="git-row">
          <GitBranchIcon size={14} />
          <span className="git-row-text"><code className="git-name" title={view.branch ?? ''}>{view.branch ?? t('git.detached')}</code></span>
          {view.branch && (
            <button type="button" className="icon-btn" aria-label={t('git.copyBranch')} title={t('git.copyBranch')} onClick={() => copy(view.branch!, t('git.branchCopied'))}>
              <CopyIcon size={14} />
            </button>
          )}
        </div>
      )}
      {git && show.gitActions && <div className="git-row git-row-next"><span className="git-row-text">{t('git.next')}</span>{next}</div>}
      {git && show.gitActions && onNewPr && view.branch && view.upstream && !view.onDefault && !view.pr && (
        <button type="button" className="git-row git-act" data-testid="pr-new" onClick={() => (onNewPr(), close())}>
          <span className="git-row-text">{t('pr.form.row')}</span><span className="git-chev" aria-hidden="true"><ChevronRightIcon size={14} /></span>
        </button>
      )}
      {git && show.changes && (
        <button type="button" className="git-row git-act" title={t('git.changesHint')} onClick={() => (onOpenChanges('uncommitted'), close())}>
          <span className="git-row-text">{t('git.changes')}</span><Nums added={view.added} removed={view.removed} />
        </button>
      )}
      {show.scripts && (
        <button type="button" className="git-row git-act" aria-expanded={actions} onClick={() => setActions(!actions)}>
          <span className="git-row-text">{t('pact.title')}</span><span className="git-chev" aria-hidden="true"><ChevronRightIcon size={14} /></span>
        </button>
      )}
      {show.scripts && actions && <Actions convId={convId} close={close} onOpenTerminal={onOpenTerminal} />}
      {git && show.branch && view.pr && (
        <button type="button" className="git-row git-act" data-testid="pr-open" onClick={() => (openPullTab(convId, view.pr!.url) || external(view.pr!.url), close())}>
          <span className="git-row-text">{t('pr.row', { n: view.pr.number })}</span>
          <span className="git-muted">{view.pr.state in { OPEN: 1, MERGED: 1, CLOSED: 1 } ? t(`pr.state.${view.pr.state}` as Key) : view.pr.state}</span>
        </button>
      )}
    </div>
  )
}

/** "Ações do projeto": package.json scripts + install; a click runs it and shows its Terminal tab. */
export function Actions({ convId, close, onOpenTerminal }: { convId: string; close(): void; onOpenTerminal?(name: string): void }) {
  const t = useT()
  const [list, setList] = useState<ActionView[] | null>(null)
  useEffect(() => void getJson<ActionView[]>(`/api/conversations/${enc(convId)}/actions`).then((r) => setList(r.body ?? [])), [convId])
  const show = (name: string) => (showAction(convId, name), onOpenTerminal?.(name), close())
  // One path for every "run" button (here, the Terminal tab, the worktree card): the store's, which toasts a refusal.
  const start = async (a: ActionView) => (a.state === 'running' || (await runAction(convId, a.name))) && show(a.name)
  if (!list) return <p className="git-muted git-pad">{t('pact.loading')}</p>
  if (!list.length) return <p className="git-muted git-pad">{t('pact.none')}</p>
  return (
    <ul className="git-actions" data-testid="actions-list">
      {list.map((a) => {
        const why = a.disabled ? t('pact.pm_missing', { pm: a.command.split(' ')[0]! }) : ''
        return (
          <li key={a.name}>
            <button type="button" className="git-action" aria-disabled={!!a.disabled || undefined} title={why || t('pact.run', { command: a.command })}
              onClick={() => !a.disabled && void start(a)}>
              {a.state === 'running' && <span className="git-dot" role="img" aria-label={t('pact.running')} />}
              <span className="git-action-name">{a.name}</span>
              <code className="git-action-cmd">{why || a.command}</code>
            </button>
          </li>
        )
      })}
    </ul>
  )
}
