// Thread details: one card in the header with what this conversation is running on and where it stands. Environment and
// worktree, project actions, branch and PR, Git next step, changes, its automations, lineage and side chats, plan limits and
// the context window. Right-click the card (or its "Choose what to show" button when it is empty) to pick the items.
import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { FolderTrustRow } from './FolderTrust.js'
import { AUTO_COMPACT_PCT, DETAIL_ITEMS, isDefaultDetails, leftPercent, leftTone, paceOf, parseDetailChoices, resolveDetails, setDetail, type DetailId } from '../../shared/threadDetails.js'
import type { ConversationEntry, LimitWindow, RoutineView } from '../../shared/views.js'
import { Pop } from './App.js'
import { BranchPicker } from './ContextStrip.js'
import { command, enc, postJson } from './engine.js'
import { Actions, NextButton, Nums, Popover, useGitFlow, type GitFlow, type GitParts } from './GitChip.js'
import { useT } from './i18n.js'
import { openIn, OpenInList, ServerList, useEditors } from './LocalTools.js'
import { ChevronDownIcon, ChevronRightIcon, CopyIcon, FileDiffIcon, FolderIcon, GitBranchIcon, GitForkIcon, PlusIcon, RoutinesIcon, ServerIcon, SlidersIcon, TerminalIcon } from './icons.js'
import { openPullTab } from './panelStore.js'
import { Switch } from './Settings.js'
import { setExtra, useExtra, useSetting } from './settingsStore.js'
import { left, PROVIDER_NAMES, useTime, windowLabel } from './status.js'
import { bumpGit, toast, useEngineState, useConvMeta, useStore } from './store.js'
import './details.css'

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

/** The device's choices of items, and what they resolve to. */
function useDetails() {
  const usageOn = useSetting('threadDetailsUsageEnabled') === true
  const choices = useExtra('threadDetailsItems', parseDetailChoices)
  const visible = resolveDetails(choices, usageOn)
  const set = (id: DetailId, on: boolean) => setExtra('threadDetailsItems', setDetail(choices, id, on, usageOn), parseDetailChoices)
  const reset = () => setExtra('threadDetailsItems', {}, parseDetailChoices)
  return { visible, set, reset }
}

export function ThreadDetails({ convId, entry, git, onOpenChanges, onOpenTerminal }: { convId: string; entry: ConversationEntry; git: GitFlow
  onOpenChanges(scope: 'uncommitted'): void; onOpenTerminal?(name: string): void }) {
  const t = useT()
  return (
    <>
      <Pop className="icon-btn" testid="thread-details" label={t('td.title')} width={320} button={<SlidersIcon size={16} />}>
        {(close) => <Card convId={convId} entry={entry} git={git} close={close} onOpenChanges={onOpenChanges} onOpenTerminal={onOpenTerminal} />}
      </Pop>
      {git.dialogs}
    </>
  )
}

const folderName = (cwd: string) => cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || cwd

/** Production-parity floating thread panel card at the top-right of the chat. */
export function ThreadPanelCard({ convId, entry, busy, onClose, onOpenChanges, onOpenTerminal }: {
  convId: string
  entry: ConversationEntry
  busy: boolean
  onClose(): void
  onOpenChanges(scope: 'uncommitted'): void
  onOpenTerminal?(name: string): void
}) {
  const t = useT()
  const app = useEngineState()
  const git = useGitFlow(convId, entry)
  const editors = useEditors()
  const [scriptsOpen, setScriptsOpen] = useState(false)
  const [initBusy, setInitBusy] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('.pop:popover-open, dialog[open], [role="dialog"]')) return
      e.preventDefault()
      onClose()
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [onClose])
  const { view } = git
  const hasGit = !!view && view.repo && !view.shadow
  const primaryEditor = editors?.[0] ?? null
  const routines = (app?.routines ?? []).filter((r) => r.conversationId === convId)
  const forkNotice = useStore((x) => x.convs[convId]?.messages.find((m) => (m.meta as { code?: string }).code === 'forked'))
  const from = (forkNotice?.meta as { params?: { from?: string } } | undefined)?.params?.from ?? null
  const parent = from ? app?.conversations.find((x) => x.id === from && !x.deleted) : undefined
  const sides = (app?.conversations ?? []).filter((x) => {
    if (x.deleted || x.archived || !x.channel) return false
    try {
      const ch = JSON.parse(x.channel) as { of?: string; side?: string }
      return ch.of === convId || ch.side === convId
    } catch {
      return false
    }
  })
  const copy = (s: string, done: string) => void navigator.clipboard.writeText(s).then(() => toast({ text: done }), () => toast({ key: 'common.copyFailed' }))
  const initGit = async () => {
    if (initBusy) return
    setInitBusy(true)
    const r = await postJson(`/api/conversations/${enc(convId)}/git/init`, {})
    setInitBusy(false)
    if (r.body) bumpGit(convId)
    else toast({ code: r.code ?? 'offline', error: r.code ?? 'offline' })
  }
  return (
    <>
      <aside className="td-float" data-testid="thread-details-card" role="region" aria-label={t('td.title')}>
        <div className="td-group">
          <div className="td-row td-env-row">
            <ServerIcon size={14} />
            <span className="td-text" title={entry.cwd}>
              <span className="td-env-name">{folderName(entry.cwd)}</span>
            </span>
            <button type="button" className="icon-btn" aria-label={t('td.openFolder')} title={t('td.openFolder')} onClick={() => void openIn(convId, 'files', () => {})}>
              <FolderIcon size={14} />
            </button>
            <button type="button" className="icon-btn" aria-label={t('panel.copyPath')} title={t('panel.copyPath')} onClick={() => copy(entry.cwd, t('common.pathCopied'))}>
              <CopyIcon size={14} />
            </button>
          </div>
          <div className="td-split-row" data-testid="td-open-in">
            <button
              type="button"
              className="td-row td-open td-split-main"
              data-testid={primaryEditor ? `open-in-${primaryEditor.id}` : 'open-in-files'}
              onClick={() => void openIn(convId, primaryEditor ? primaryEditor.id : 'files', () => {})}
            >
              {primaryEditor ? <TerminalIcon size={14} /> : <FolderIcon size={14} />}
              <span className="td-text">{primaryEditor ? t('td.openInApp', { app: primaryEditor.label }) : t('td.openFolder')}</span>
            </button>
            <Pop className="icon-btn td-split-chev" label={t('td.openIn')} width={220} button={<ChevronDownIcon size={14} />}>
              {(close) => <div className="menu"><OpenInList convId={convId} row="menu-item" close={close} /></div>}
            </Pop>
          </div>
          <button type="button" className="td-row td-open" data-testid="td-scripts" aria-expanded={scriptsOpen} onClick={() => setScriptsOpen((v) => !v)}>
            <PlusIcon size={14} />
            <span className="td-text">{t('td.addScript')}</span>
          </button>
          <FolderTrustRow convId={convId} />
          {scriptsOpen && <Actions convId={convId} close={onClose} onOpenTerminal={onOpenTerminal} />}
        </div>
        <div className="td-divider" role="separator" />
        <div className="td-group" data-testid="git-popover">
          {hasGit ? (
            <>
              <div className="td-branch-wrap">
                <BranchPicker scope={{ convId }} busy={busy} current={view.branch} down />
              </div>
              <div className="td-row td-next-row">
                <NextButton view={view} work={git.work} agent={git.agent} onRun={git.run} testid="git-next" inline />
              </div>
              {view.branch && view.upstream && !view.onDefault && !view.pr && (
                <button type="button" className="td-row td-open" data-testid="pr-new" onClick={() => git.newPr()}>
                  <span className="td-text">{t('pr.form.row')}</span>
                  <ChevronRightIcon size={14} />
                </button>
              )}
              <button type="button" className="td-row td-open" title={t('git.changesHint')} onClick={() => onOpenChanges('uncommitted')}>
                <FileDiffIcon size={14} />
                <span className="td-text">{view.upstream ? t('td.changesVs', { upstream: view.upstream }) : t('git.changes')}</span>
                <Nums added={view.added} removed={view.removed} />
              </button>
              {view.pr && (
                <button type="button" className="td-row td-open" data-testid="pr-open" onClick={() => (openPullTab(convId, view.pr!.url) || window.open(view.pr!.url, '_blank', 'noopener,noreferrer'))}>
                  <span className="td-text">{t('pr.row', { n: view.pr.number })}</span>
                  <span className="git-muted">{view.pr.state}</span>
                </button>
              )}
            </>
          ) : (
            <button type="button" className="td-row td-open" data-testid="git-init" disabled={initBusy} onClick={() => void initGit()}>
              <GitBranchIcon size={14} />
              <span className="td-text">{t('td.initGit')}</span>
            </button>
          )}
        </div>
        {routines.length > 0 && (
          <Section title={t('td.automations')} testid="td-automations">
            {routines.map((r) => <RoutineRow key={r.id} r={r} />)}
          </Section>
        )}
        {parent && (
          <Section title={t('td.lineage')} testid="td-lineage">
            <a className="td-row" href={`#/c/${encodeURIComponent(parent.id)}`} onClick={onClose}>
              <GitForkIcon size={14} /><span className="td-text">{t('td.forkedFrom', { title: parent.title || t('chat.newTitle') })}</span>
            </a>
          </Section>
        )}
        {sides.length > 0 && (
          <Section title={t('td.sideChats')} testid="td-side-chats">
            {sides.map((x) => (
              <a key={x.id} className="td-row" href={`#/c/${encodeURIComponent(x.id)}`} onClick={onClose}>
                <span className="td-text">{x.title || t('chat.newTitle')}</span>
              </a>
            ))}
          </Section>
        )}
      </aside>
      {git.dialogs}
    </>
  )
}

function Card({ convId, entry, git, close, onOpenChanges, onOpenTerminal }: { convId: string; entry: ConversationEntry; git: GitFlow; close(): void
  onOpenChanges(scope: 'uncommitted'): void; onOpenTerminal?(name: string): void }) {
  const t = useT()
  const { visible, set, reset } = useDetails()
  const [choosing, setChoosing] = useState(false)
  const app = useEngineState()
  const sess = useConvMeta(convId)?.session
  const { view } = git
  const hasGit = !!view && view.repo && !view.shadow
  const agent = app?.agents.find((a) => a.id === entry.agentId)
  const routines = (app?.routines ?? []).filter((r) => r.conversationId === convId)
  const forkNotice = useStore((x) => x.convs[convId]?.messages.find((m) => (m.meta as { code?: string }).code === 'forked'))
  const from = (forkNotice?.meta as { params?: { from?: string } } | undefined)?.params?.from ?? null
  const parent = from ? app?.conversations.find((x) => x.id === from && !x.deleted) : undefined
  const sides = (app?.conversations ?? []).filter((x) => {
    if (x.deleted || x.archived || !x.channel) return false
    try {
      const ch = JSON.parse(x.channel) as { of?: string; side?: string }
      return ch.of === convId || ch.side === convId
    } catch {
      return false
    }
  })
  const limits = (agent?.accountId ? app?.accounts?.find((a) => a.id === agent.accountId)?.limits : app?.providers.find((p) => p.id === agent?.provider)?.limits) ?? []
  const parts: GitParts = { environment: visible.environment, scripts: visible.scripts, branch: visible.branch, gitActions: visible.gitActions, changes: visible.changes }
  const show = {
    git: parts.environment || parts.scripts || (hasGit && (parts.branch || parts.gitActions || parts.changes)),
    openIn: visible.openIn,
    servers: visible.servers,
    automations: visible.automations && routines.length > 0,
    lineage: visible.lineage && !!parent,
    sideChats: visible.sideChats && sides.length > 0,
    usage: visible.usage && limits.length > 0,
    context: visible.context && !!sess?.contextTokens && !!sess.contextWindow,
  }
  const empty = !Object.values(show).some(Boolean)
  const onContext = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target
    const sel = window.getSelection()
    if (!(target instanceof Element) || target.closest('input, textarea, [contenteditable], a[href]') || (sel && !sel.isCollapsed)) return
    e.preventDefault()
    setChoosing(true)
  }
  if (choosing) {
    return (
      <div className="td" data-testid="thread-details-choose" role="group" aria-label={t('td.show')}>
        <h3 className="td-head">{t('td.show')}</h3>
        {DETAIL_ITEMS.map((i) => (
          <label key={i.id} className="td-pick">
            <input type="checkbox" checked={visible[i.id]} data-testid={`td-pick-${i.id}`} onChange={(e) => set(i.id, e.target.checked)} />
            <span>{t(`td.item.${i.id}` as const)}</span>
          </label>
        ))}
        <div className="td-foot">
          <button type="button" className="btn" disabled={isDefaultDetails(visible)} onClick={reset}>{t('td.reset')}</button>
          <button type="button" className="btn" onClick={() => setChoosing(false)}>{t('td.done')}</button>
        </div>
      </div>
    )
  }
  return (
    <div className="td" data-testid="thread-details-card" onContextMenu={onContext}>
      {show.git && (
        <Popover convId={convId} entry={entry} view={view} close={close} onOpenChanges={onOpenChanges} onOpenTerminal={onOpenTerminal} show={parts}
          next={view && <NextButton view={view} work={git.work} agent={git.agent} onRun={git.run} inline />} />
      )}
      <FolderTrustRow convId={convId} close={close} />
      {show.openIn && <Section title={t('td.openIn')} testid="td-open-in"><OpenInList convId={convId} row="td-row" close={close} /></Section>}
      {show.servers && <Section title={t('td.servers')} testid="td-servers"><ServerList convId={convId} row="td-row" close={close} /></Section>}
      {show.automations && (
        <Section title={t('td.automations')} testid="td-automations">
          {routines.map((r) => <RoutineRow key={r.id} r={r} />)}
        </Section>
      )}
      {show.lineage && parent && (
        <Section title={t('td.lineage')} testid="td-lineage">
          <a className="td-row" href={`#/c/${encodeURIComponent(parent.id)}`} onClick={close}>
            <GitForkIcon size={14} /><span className="td-text">{t('td.forkedFrom', { title: parent.title || t('chat.newTitle') })}</span>
          </a>
        </Section>
      )}
      {show.sideChats && (
        <Section title={t('td.sideChats')} testid="td-side-chats">
          {sides.map((x) => (
            <a key={x.id} className="td-row" href={`#/c/${encodeURIComponent(x.id)}`} onClick={close}>
              <span className="td-text">{x.title || t('chat.newTitle')}</span>
            </a>
          ))}
        </Section>
      )}
      {show.usage && <Section title={t('td.usage')} testid="td-usage"><Limits provider={agent?.provider ? PROVIDER_NAMES[agent.provider] : ''} limits={limits} /></Section>}
      {show.context && sess?.contextTokens && sess.contextWindow && <Section title={t('td.context')} testid="td-context"><Context used={sess.contextTokens} total={sess.contextWindow} /></Section>}
      {empty && (
        <button type="button" className="git-row git-act" data-testid="td-choose" onClick={() => setChoosing(true)}>
          <SlidersIcon size={14} /><span className="git-row-text">{t('td.choose')}</span>
        </button>
      )}
    </div>
  )
}

function Section({ title, testid, children }: { title: string; testid: string; children: ReactNode }) {
  return (
    <section className="td-sec" data-testid={testid} aria-label={title}>
      <h3 className="td-head">{title}</h3>
      {children}
    </section>
  )
}

/** One automation of this conversation: its name and when it runs, Run now and an on/off switch. */
function RoutineRow({ r }: { r: RoutineView }) {
  const t = useT()
  const time = useTime()
  const next = r.enabled ? (r.nextAt ? t('rt.next', { time: time(r.nextAt) }) : t('rt.never')) : t('rt.paused')
  return (
    <div className="td-row td-routine" data-testid="td-routine">
      <RoutinesIcon size={14} />
      <span className="td-text"><span>{r.name}</span><span className="git-muted">{next}</span></span>
      <button type="button" className="btn" onClick={() => void command('routine.run', { routineId: r.id, runId: crypto.randomUUID() })}>{t('rt.runNow')}</button>
      <Switch testid="td-routine-enabled" label={t('rt.enabled')} on={r.enabled} onChange={(v) => void command('routine.update', { routineId: r.id, enabled: v })} />
      <a className="icon-btn" href="#/rotinas" aria-label={t('td.openAutomations')} title={t('td.openAutomations')}><ChevronRightIcon size={14} /></a>
    </div>
  )
}

/** The agent's plan windows, each reading as room left. */
function Limits({ provider, limits }: { provider: string; limits: LimitWindow[] }) {
  const t = useT()
  const time = useTime()
  const now = Date.now()
  const live = limits.filter((w) => w.resetsAt === null || w.resetsAt > now).sort((a, b) => a.mins - b.mins)
  if (!live.length) return <p className="git-muted td-note">{t('td.noLimits', { provider })}</p>
  return (
    <div className="td-bars">
      {live.map((w) => {
        const label = windowLabel(t, w)
        const pct = leftPercent(w.usedPercent)
        const pace = paceOf(w, now)
        const tip = [`${label}: ${t('td.left', { pct })}`,
          w.resetsAt !== null ? `${t('usage.resets', { left: left(w.resetsAt - now) })} · ${time(w.resetsAt)}` : '',
          pace ? t(`td.pace.${pace}` as const) : ''].filter(Boolean).join('\n')
        return <Bar key={`${w.mins}:${w.label ?? ''}`} label={label} fill={pct} tone={leftTone(pct)} value={`${pct}%`} tip={tip} aria={`${label}: ${t('td.left', { pct })}`} />
      })}
    </div>
  )
}

function Context({ used, total }: { used: number; total: number }) {
  const t = useT()
  const pct = Math.round(Math.max(0, Math.min(100, (100 * used) / total)))
  const tip = `${t('td.contextUsed', { pct })}\n${t('hdr.contextOf', { used: used.toLocaleString(), total: total.toLocaleString() })}\n${t('hdr.ctx.compactAt', { pct: AUTO_COMPACT_PCT })}`
  return (
    <div className="td-bars">
      <Bar label={t('td.context')} fill={pct} tone={pct >= 90 ? 'error' : pct >= 80 ? 'warning' : null} tick={AUTO_COMPACT_PCT} muted
        value={`${kTokens(used)} / ${kTokens(total)}`} tip={tip} aria={t('td.contextUsed', { pct })} />
    </div>
  )
}

function Bar({ label, fill, tone, tick, value, tip, aria, muted }: { label: string; fill: number; tone: 'error' | 'warning' | null; tick?: number
  value: string; tip: string; aria: string; muted?: boolean }) {
  return (
    <div className="td-bar" tabIndex={0} title={tip} aria-label={aria} data-tone={tone ?? undefined} data-muted={muted || undefined}>
      <span className="td-bar-label">{label}</span>
      <span className="td-track">
        {fill > 0 && <span className="td-fill" style={{ width: `max(${fill}%, 6px)` }} />}
        {tick !== undefined && <span className="td-tick" aria-hidden="true" style={{ left: `${tick}%` }} />}
      </span>
      <span className="td-value">{value}</span>
    </div>
  )
}
