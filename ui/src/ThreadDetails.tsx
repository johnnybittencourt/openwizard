// Thread details: floating panel card at the top-right of the chat with folder/editor actions, Git status,
// automations, lineage and side chats.
import { useEffect, useState, type ReactNode } from 'react'
import { FolderTrustRow } from './FolderTrust.js'
import type { ConversationEntry, RoutineView } from '../../shared/views.js'
import { Pop } from './App.js'
import { BranchPicker } from './ContextStrip.js'
import { command, enc, postJson } from './engine.js'
import { Actions, NextButton, Nums, useGitFlow } from './GitChip.js'
import { useT } from './i18n.js'
import { openIn, OpenInList, useEditors } from './LocalTools.js'
import { ChevronDownIcon, ChevronRightIcon, CopyIcon, FileDiffIcon, FolderIcon, GitBranchIcon, GitForkIcon, PlusIcon, RoutinesIcon, ServerIcon, TerminalIcon } from './icons.js'
import { openPullTab } from './panelStore.js'
import { Switch } from './Settings.js'
import { useTime } from './status.js'
import { bumpGit, runRoutine, toast, useEngineState, useStore } from './store.js'
import './details.css'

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
      <button type="button" className="btn" onClick={() => void runRoutine(r.id)}>{t('rt.runNow')}</button>
      <Switch testid="td-routine-enabled" label={t('rt.enabled')} on={r.enabled} onChange={(v) => void command('routine.update', { routineId: r.id, enabled: v })} />
      <a className="icon-btn" href="#/rotinas" aria-label={t('td.openAutomations')} title={t('td.openAutomations')}><ChevronRightIcon size={14} /></a>
    </div>
  )
}
