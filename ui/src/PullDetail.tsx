// One pull request: header with its one leading action and the sync status, then Resumo, Atividade, Código and Guia. Opens in a
// conversation's panel (a "pr" tab) and in the pull request page. Everything is read through `gh` by the engine, on this tab's
// own clicks and a one-minute refresh while it is on screen.
import { useEffect, useRef, useState } from 'react'
import { allowedMergeMethods, baseFreshness, checkCounts, checkoutCommand, classifyChecks, groupChecks, latestReviewOutcomes, primaryControl, pullKey, resolveMergeMethod, serviceOf, type MergeMethod,
  type PullAction, type PullCheck, type PullDetail as Detail, type PullThread } from '../../shared/pulls.js'
import type { Key } from '../../shared/i18n/index.js'
import { Pop } from './App.js'
import { EmptyState } from './EmptyState.js'
import { Markdown } from './Markdown.js'
import { getJson, postJson } from './engine.js'
import { AlertIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CommentIcon, CopyIcon, MoreIcon, PencilIcon, PlusIcon, RefreshIcon } from './icons.js'
import { Alert, errKey, LabelChip, openExternal, Person, PullDetailSkeleton, ReviewMark, ServiceProvider, Spinner, StateGlyph, useAgo, useConfirm, usePullT as useT } from './PullBits.js'
import { ReactionBar, StackMenu } from './PullExtras.js'
import { PullCode } from './PullCode.js'
import { PrWake } from './PrWake.js'
import { PullGuide, useGuide } from './PullGuide.js'
import { hasTyped, usePending, usePull, useTyped, write, type Failure, type Ref } from './pullsApi.js'
import { Switch } from './Settings.js'
import { copyText, toast, useEngineState } from './store.js'
import { useSetting } from './settingsStore.js'
import './pulls.css'

type Tab = 'summary' | 'timeline' | 'code' | 'guide'
const TABS: readonly Tab[] = ['summary', 'timeline', 'code', 'guide']
const METHOD_KEY = 'openwizard.pull.method'
const lastMethod = (): MergeMethod => { try { const v = localStorage.getItem(METHOD_KEY); return v === 'squash' || v === 'rebase' ? v : 'merge' } catch { return 'merge' } }
const rememberMethod = (m: MergeMethod): void => { try { localStorage.setItem(METHOD_KEY, m) } catch { /* the choice just is not kept */ } }

/** One pull request or merge request: its texts follow the service its repository is on. */
export function PullDetail(p: { repo: string; number: number; convId?: string | null }) {
  return <ServiceProvider value={serviceOf(p.repo)}><PullDetailBody {...p} /></ServiceProvider>
}

function PullDetailBody({ repo, number, convId = null }: { repo: string; number: number; convId?: string | null }) {
  const t = useT()
  const ref: Ref = { repo, number }
  const { data: d, error, busy, at, refresh } = usePull(ref)
  const [tab, setTab] = useState<Tab>('summary')
  const [file, setFile] = useState<string | null>(null)
  const guide = useGuide(ref, d?.title ?? null)
  const guides = useSetting('reviewGuidesEnabled') === true // Configurações → Código → Guias de revisão
  const pending = usePending(ref)
  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }) }, [tab])
  if (!d) {
    return (
      <div className="pull" data-testid="pull-detail">
        {error ? <PullError code={error.code} text={error.text} onRetry={() => void refresh()} /> : <PullDetailSkeleton label={t('common.loading')} />}
      </div>
    )
  }
  const openFile = (path: string) => (setFile(path), setTab('code'))
  return (
    <div className="pull" data-testid="pull-detail">
      <Header d={d} convId={convId} busy={busy} at={at} stale={error !== null} onRefresh={() => void refresh()} />
      <div className="pull-tabs">
        <div className="pull-seg" role="tablist" aria-label={t('pull.tabs')}>
          {TABS.filter((k) => k !== 'guide' || guides).map((k) => (
            <button key={k} type="button" role="tab" className="pull-seg-btn" aria-selected={tab === k} data-testid={`pull-tab-${k}`} onClick={() => setTab(k)}>
              {t(`pull.tab.${k}` as Key)}
              {k === 'code' && <>{' '}<span className="pull-tab-count">{d.changedFiles}{pending.length > 0 && ` · ${pending.length}`}</span></>}
              {k === 'timeline' && d.threads.some((x) => !x.resolved) && <span className="pull-tab-dot" aria-hidden="true" />}
              {k === 'guide' && guide.running && <span className="pull-tab-dot" data-live aria-hidden="true" />}
            </button>
          ))}
        </div>
      </div>
      <div className="pull-body" ref={scroller}>
        {tab === 'summary' && <Summary d={d} onChanged={() => void refresh()} onOpenCode={() => setTab('code')} />}
        {tab === 'timeline' && <Timeline d={d} onChanged={() => void refresh()} onOpenFile={openFile} />}
        {tab === 'code' && <PullCode d={d} file={file} onFile={setFile} onChanged={() => void refresh()} />}
        {tab === 'guide' && guides && <PullGuide d={d} guide={guide} onOpenFile={openFile} />}
      </div>
    </div>
  )
}

function PullError({ code, text, onRetry }: { code: string; text?: string | undefined; onRetry(): void }) {
  const t = useT()
  return (
    <div className="pull-error">
      <EmptyState
        icon={<AlertIcon size={20} />}
        title={t(errKey(code))}
        variant="error"
        testid="pull-error"
        onAction={onRetry}
      />
      {text && <details className="pull-error-details"><summary>{t('pull.details')}</summary><pre>{text}</pre></details>}
    </div>
  )
}

// --- header -------------------------------------------------------------------------------------------------

function Header({ d, convId, busy, at, stale, onRefresh }: { d: Detail; convId: string | null; busy: boolean; at: number; stale: boolean; onRefresh(): void }) {
  const t = useT()
  const ago = useAgo()
  const ref: Ref = { repo: d.repo, number: d.number }
  const [working, setWorking] = useState<string | null>(null)
  // "Método de merge padrão" (Código-fonte) leads; empty = what the person used last.
  const preferred = useSetting('pullRequestMergeMethod')
  const [method, setMethod] = useState<MergeMethod>(() => (preferred === 'merge' || preferred === 'squash' || preferred === 'rebase' ? preferred : lastMethod()))
  const confirm = useConfirm()
  const methods = allowedMergeMethods(d)
  const chosen = resolveMergeMethod(methods, method, lastMethod())
  const checks = classifyChecks(d.checks)
  const lead = primaryControl(d, checks)
  const failed = (f: Failure) => toast({ text: `${t(errKey(f.code))}`, ...(f.text ? { error: f.text } : {}) })
  const run = async (action: PullAction, extra: Record<string, unknown> = {}) => {
    setWorking(action)
    const f = await write('action', { ...ref, action, ...extra })
    setWorking(null)
    if (f) failed(f)
    else toast({ text: t(`pull.done.${action}` as Key) })
    onRefresh()
  }
  const edit = async (title: string) => {
    const f = await write('edit', { ...ref, title })
    if (f) failed(f)
    onRefresh()
  }
  const [editing, setEditing] = useState(false)
  const link = async (url: string, unlink: boolean) => {
    if (!convId) return
    const r = await postJson(`/api/conversations/${encodeURIComponent(convId)}/prs/${unlink ? 'unlink' : 'link'}`, { url })
    if (r.code) failed({ code: r.code, ...(r.text ? { text: r.text } : {}) })
    else toast({ text: t(unlink ? 'pull.unlinked' : 'pull.linked') })
  }
  const mine = useEngineState()?.conversations.find((c) => c.id === convId)
  const linked = !!mine?.prs.some((p) => p.number === d.number && p.repo.toLowerCase() === d.repo.toLowerCase())
  const can = (a: PullAction) => d.actions.includes(a)
  const lines = d.additions + d.deletions
  return (
    <header className="pull-head">
      <div className="pull-title-row">
        <StateGlyph state={d.state} draft={d.draft} />
        <button type="button" className="pull-num" title={t('pull.copyNumber')} onClick={() => copyText(`#${d.number}`, 'pull.copied')}>#{d.number}</button>
        {d.stack && <StackMenu stack={d.stack} repo={d.repo} />}
        {editing ? (
          <form className="pull-title-edit" onSubmit={(e) => { e.preventDefault(); const v = new FormData(e.currentTarget).get('title'); setEditing(false); if (typeof v === 'string' && v.trim() && v.trim() !== d.title) void edit(v) }}>
            <input name="title" defaultValue={d.title} autoFocus maxLength={1024} aria-label={t('pull.editTitle')} onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setEditing(false))} />
          </form>
        ) : (
          <h2 className="pull-title" data-testid="pull-title">{d.title}</h2>
        )}
        {d.canEdit && !editing && <button type="button" className="icon-btn pull-title-edit-btn" aria-label={t('pull.editTitle')} title={t('pull.editTitle')} onClick={() => setEditing(true)}><PencilIcon size={13} /></button>}
      </div>
      <div className="pull-meta">
        <Person actor={d.author} />
        <span className="muted">{t('pull.wants', { head: d.headBranch, base: d.baseBranch })}</span>
        <span className="muted pull-stat"><span className="add">+{d.additions}</span> <span className="del">−{d.deletions}</span>{lines > 0 && ` · ${t('pull.files', { n: d.changedFiles })}`}</span>
      </div>
      <div className="pull-actions">
        <span className="pull-sync-group">
          <span className="pull-sync" data-testid="pull-sync" aria-live="polite" title={t('pull.syncTip')}>
            {busy ? <><Spinner />{t('pull.syncing')}</> : stale ? t('pull.syncFailed') : at ? t('pull.synced', { when: ago(at) }) : ''}
          </span>
          <button type="button" className="icon-btn pull-sync-refresh" aria-label={t('pull.refresh')} title={t('pull.refresh')} disabled={busy} onClick={onRefresh}><RefreshIcon size={13} /></button>
        </span>
        <span className="pull-actions-right">
          <button type="button" className="btn pull-secondary" onClick={() => openExternal(d.url)}>{t('pull.openGithub')}</button>
          {lead === 'merge' && (
            <span className="pull-split">
              <button type="button" className="btn pull-primary pull-split-main" data-testid="pull-merge" disabled={working !== null} onClick={() => confirm.click('merge', () => void run('merge', { mergeMethod: chosen, headSha: d.headSha }))}>
                {working === 'merge' ? <Spinner /> : confirm.armed === 'merge' ? t('pull.confirm') : t(`pull.method.${chosen}` as Key)}
              </button>
              {methods.length > 1 && (
                <Pop className="btn pull-primary pull-split-more" label={t('pull.methodLabel')} width={220} align="right" button={<ChevronDownIcon size={13} />}>
                  {(close) => (
                    <div className="menu" role="menu">
                      {methods.map((m) => (
                        <button key={m} type="button" role="menuitemradio" aria-checked={m === chosen} className="menu-item" onClick={() => (setMethod(m), rememberMethod(m), close())}>
                          <span className="menu-label">{t(`pull.method.${m}` as Key)}</span>{m === chosen && <CheckIcon size={14} />}
                        </button>
                      ))}
                    </div>
                  )}
                </Pop>
              )}
            </span>
          )}
          {lead === 'ready' && <button type="button" className="btn pull-primary" data-testid="pull-ready" disabled={working !== null} onClick={() => void run('ready')}>{t('pull.act.ready')}</button>}
          {lead === 'enable-auto-merge' && <button type="button" className="btn pull-primary" disabled={working !== null} title={t('pull.autoTip')} onClick={() => void run('enable-auto-merge', { mergeMethod: chosen, headSha: d.headSha })}>{t('pull.act.autoOn')}</button>}
          {lead === 'auto-merge-armed' && <button type="button" className="btn pull-secondary" disabled={working !== null || !can('disable-auto-merge')} title={t('pull.autoOffTip')} onClick={() => void run('disable-auto-merge')}>{t('pull.act.autoArmed', { method: t(`pull.method.${d.autoMerge ?? 'merge'}` as Key) })}</button>}
          {lead === 'resolve' && <button type="button" className="btn pull-primary" onClick={() => openExternal(`${d.url}/conflicts`)}>{t('pull.act.resolve')}</button>}
          {(lead === 'merged' || lead === 'closed') && <span className="badge pull-final" data-state={lead}>{t(`pull.state.${lead}` as Key)}</span>}
          <Pop className="icon-btn" label={t('pull.more')} testid="pull-more" width={240} align="right" button={<MoreIcon size={15} />}>
          {(close) => {
            const item = (key: string, label: string, go: () => void, danger = false) => (
              <button key={key} type="button" role="menuitem" className="menu-item" data-danger={danger || undefined} onClick={() => { close(); go() }}><span className="menu-label">{label}</span></button>
            )
            return (
              <div className="menu" role="menu">
                {can('ready') && item('ready', t('pull.act.ready'), () => void run('ready'))}
                {can('draft') && item('draft', t('pull.act.draft'), () => void run('draft'))}
                {can('enable-auto-merge') && lead !== 'enable-auto-merge' && item('auto', t('pull.act.autoOn'), () => void run('enable-auto-merge', { mergeMethod: chosen, headSha: d.headSha }))}
                {can('disable-auto-merge') && lead !== 'auto-merge-armed' && item('autoOff', t('pull.act.autoOff'), () => void run('disable-auto-merge'))}
                {can('update-branch') && item('upd', t('pull.act.update'), () => void run('update-branch', { updateMethod: 'merge' }))}
                {can('update-branch') && item('updr', t('pull.act.updateRebase'), () => void run('update-branch', { updateMethod: 'rebase' }))}
                {can('close') && item('close', t('pull.act.close'), () => void run('close'), true)}
                {can('reopen') && item('reopen', t('pull.act.reopen'), () => void run('reopen'))}
                {can('delete-branch') && item('del', t('pull.act.deleteBranch', { branch: d.headBranch }), () => void run('delete-branch'), true)}
                {convId !== null && item('link', t(linked ? 'pull.unlink' : 'pull.link'), () => void link(d.url, linked))}
                {item('copy', t('pull.copyLink'), () => copyText(d.url, 'pull.copied'))}
                {item('co', t('pull.copyCheckout'), () => copyText(checkoutCommand(d), 'pull.copied'))}
              </div>
            )
          }}
        </Pop>
        </span>
      </div>
      {linked && d.state === 'open' && <PrWake convId={mine!.id} prs={mine!.prs} />}
    </header>
  )
}

// --- summary ------------------------------------------------------------------------------------------------

function Summary({ d, onChanged, onOpenCode }: { d: Detail; onChanged(): void; onOpenCode(): void }) {
  const t = useT()
  const ref: Ref = { repo: d.repo, number: d.number }
  const bodyKey = `${pullKey(ref)}/body`
  const [editing, setEditing] = useState(() => hasTyped(bodyKey))
  const outcomes = latestReviewOutcomes(d.reviews)
  const fresh = baseFreshness(d)
  const [busy, setBusy] = useState(false)
  const failed = (f: Failure) => toast({ text: t(errKey(f.code)), ...(f.text ? { error: f.text } : {}) })
  const saveBody = async (body: string) => {
    setBusy(true)
    const f = await write('edit', { ...ref, body })
    setBusy(false)
    if (f) return failed(f)
    setEditing(false)
    onChanged()
  }
  const update = async () => {
    setBusy(true)
    const f = await write('action', { ...ref, action: 'update-branch', updateMethod: 'merge' })
    setBusy(false)
    if (f) failed(f)
    else toast({ text: t('pull.done.update-branch') })
    onChanged()
  }
  return (
    <div className="pull-summary">
      {d.mergeability === 'conflicting' && d.state === 'open' && <Alert>{t('pull.conflicts')}</Alert>}
      {fresh && (
        <div className="pull-note" data-testid="pull-behind">
          <span>{t('pull.behind', { n: fresh.behindBy, base: d.baseBranch })}</span>
          <button type="button" className="btn" disabled={busy} onClick={() => void update()}>{t('pull.act.update')}</button>
        </div>
      )}
      <section>
        <div className="pull-section-head">
          <h3>{t('pull.description')}</h3>
          {d.canEdit && !editing && <button type="button" className="link-btn" onClick={() => setEditing(true)}>{t('common.edit')}</button>}
        </div>
        {editing ? <BodyEditor id={bodyKey} initial={d.body} busy={busy} onSave={(b) => void saveBody(b)} onCancel={() => setEditing(false)} />
          : d.body.trim() ? <div className="pull-desc"><Markdown text={d.body} /></div> : <p className="muted">{t('pull.noDescription')}</p>}
        {!editing && <ReactionBar reactions={d.reactions ?? []} canReact={d.canReact === true && (serviceOf(d.repo) === 'gitlab' || !!d.subjectId)} subjectId={d.subjectId ?? null} at={ref} onChanged={onChanged} />}
      </section>
      <section className="pull-grid">
        <div>
          <h3>{t('pull.reviewers')}</h3>
          <div className="pull-people">
            {d.reviewers.map((r) => <span key={r.login} className="pull-reviewer"><Person actor={r} /><span className="muted">{t('pull.requested')}</span></span>)}
            {[...outcomes].filter(([login]) => !d.reviewers.some((r) => r.login === login)).map(([login, o]) => (
              <span key={login} className="pull-reviewer"><Person actor={{ login, name: null, avatar: null }} /><span className="pull-outcome" data-outcome={o}>{t(`pull.outcome.${o}` as Key)}</span></span>
            ))}
            {!d.reviewers.length && !outcomes.size && <span className="muted">{t('pull.noReviewers')}</span>}
            <ReviewerPicker d={d} onChanged={onChanged} />
          </div>
          {outcomes.size === 0 && <ReviewMark review={d.review} />}
        </div>
        <div>
          <h3>{t('pull.labels')}</h3>
          <div className="pull-people">
            {d.labels.map((l) => <LabelChip key={l.name} label={l} {...(d.canEdit ? { onRemove: () => void write('labels', { ...ref, labels: [l.name], applied: false }).then((f) => (f && failed(f), onChanged())) } : {})} />)}
            {!d.labels.length && <span className="muted">{t('pull.noLabels')}</span>}
            {d.canEdit && <LabelPicker d={d} onChanged={onChanged} />}
          </div>
        </div>
      </section>
      <Checks d={d} />
      <section>
        <h3>{t('pull.branch')}</h3>
        <p className="pull-code-line"><code>{d.headBranch}</code> → <code>{d.baseBranch}</code></p>
        <button type="button" className="link-btn" onClick={onOpenCode}>{t('pull.seeCode')}</button>
        <p className="pull-checkout">
          <code>{checkoutCommand(d)}</code>
          <button type="button" className="icon-btn" aria-label={t('pull.copyCheckout')} title={t('pull.copyCheckout')} onClick={() => copyText(checkoutCommand(d), 'pull.copied')}><CopyIcon size={13} /></button>
        </p>
      </section>
    </div>
  )
}

function BodyEditor({ id, initial, busy, onSave, onCancel: cancel }: { id: string; initial: string; busy: boolean; onSave(b: string): void; onCancel(): void }) {
  const t = useT()
  const [text, setText] = useTyped(id, initial)
  const onCancel = () => (setText(initial), cancel())
  return (
    <div className="pull-editor">
      <textarea rows={8} value={text} autoFocus aria-label={t('pull.description')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') (e.stopPropagation(), onCancel()); else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) (e.preventDefault(), onSave(text)) }} />
      <div className="pull-editor-actions">
        <button type="button" className="btn ghost" onClick={onCancel}>{t('common.cancel')}</button>
        <button type="button" className="btn pull-primary" disabled={busy || text === initial} onClick={() => onSave(text)}>{t('common.save')}</button>
      </div>
    </div>
  )
}

const CHECK_ICON: Record<PullCheck['status'], string> = { success: 'passing', skipped: 'skipped', neutral: 'skipped', failure: 'failing', cancelled: 'failing', pending: 'pending', 'action-required': 'pending' }

function Checks({ d }: { d: Detail }) {
  const t = useT()
  const state = classifyChecks(d.checks)
  const c = checkCounts(d.checks)
  const g = groupChecks(d.checks)
  const [open, setOpen] = useState(state === 'failing')
  const line = state === 'none' ? t('pull.checks.none') : c.pending + c.action > 0 ? [t('pull.checks.running', { n: c.pending + c.action, total: c.total }), c.failed > 0 ? t('pull.checks.failedN', { n: c.failed }) : ''].filter(Boolean).join(' · ')
    : c.failed > 0 ? t('pull.checks.failingN', { n: c.failed, total: c.total }) : t('pull.checks.allPassed')
  const rows = (list: PullCheck[], title: Key) => list.length > 0 && (
    <div className="pull-check-group">
      <p className="label">{t(title)}</p>
      {list.map((k) => (
        <div key={k.name} className="pull-check" data-state={CHECK_ICON[k.status]}>
          <span className="pull-check-mark" aria-hidden="true" />
          <span className="pull-check-name">{k.name}{k.required && <span className="pull-required">{t('pull.required')}</span>}</span>
          {k.url && <button type="button" className="link-btn" onClick={() => openExternal(k.url!)}>{t('pull.details')}</button>}
        </div>
      ))}
    </div>
  )
  return (
    <section className="pull-checks-card" data-testid="pull-checks" data-open={open || undefined}>
      <button type="button" className="pull-checks-head" aria-expanded={open} onClick={() => setOpen(!open)} disabled={state === 'none'}>
        {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
        <span className="pull-checks-mark" data-state={state} aria-hidden="true" />
        <span className="pull-checks-line">{line}</span>
      </button>
      {open && <div className="pull-check-list">{rows(g.attention, 'pull.checks.attention')}{rows(g.running, 'pull.checks.runningGroup')}{rows(g.completed, 'pull.checks.completed')}</div>}
    </section>
  )
}

function ReviewerPicker({ d, onChanged }: { d: Detail; onChanged(): void }) {
  const t = useT()
  const [q, setQ] = useState('')
  const [users, setUsers] = useState<{ login: string; name: string | null }[] | null>(null)
  if (!d.canRequestReviewers || d.state !== 'open') return null
  return (
    <Pop className="icon-btn" label={t('pull.requestReview')} width={260} align="left" button={<PlusIcon size={14} />}>
      {(close) => (
        <ReviewerList d={d} q={q} setQ={setQ} users={users} setUsers={setUsers} onPick={async (login) => {
          const f = await write('reviewers', { repo: d.repo, number: d.number, logins: [login], requested: true })
          close()
          if (f) toast({ text: t(errKey(f.code)) })
          onChanged()
        }} />
      )}
    </Pop>
  )
}

function ReviewerList({ d, q, setQ, users, setUsers, onPick }: { d: Detail; q: string; setQ(v: string): void; users: { login: string; name: string | null }[] | null
  setUsers(u: { login: string; name: string | null }[]): void; onPick(login: string): void }) {
  const t = useT()
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => void getJson<{ users: { login: string; name: string | null }[] }>(`/api/pulls/reviewer-candidates?repo=${encodeURIComponent(d.repo)}&q=${encodeURIComponent(q)}`)
      .then((r) => live && setUsers(r.body?.users ?? [])), q ? 250 : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [d.repo, q, setUsers])
  const taken = new Set(d.reviewers.map((r) => r.login.toLowerCase()))
  const list = (users ?? []).filter((u) => !taken.has(u.login.toLowerCase()) && u.login.toLowerCase() !== d.author?.login.toLowerCase())
  return (
    <div className="pull-pick">
      <input type="search" value={q} autoFocus placeholder={t('pull.searchPeople')} aria-label={t('pull.searchPeople')} onChange={(e) => setQ(e.target.value)} />
      {users === null ? <p className="muted">{t('common.loading')}</p> : list.length === 0 ? <p className="muted">{t('pull.nobody')}</p>
        : list.map((u) => <button key={u.login} type="button" className="menu-item" onClick={() => onPick(u.login)}><span className="menu-label">{u.login}{u.name && <span className="muted"> {u.name}</span>}</span></button>)}
    </div>
  )
}

function LabelPicker({ d, onChanged }: { d: Detail; onChanged(): void }) {
  const t = useT()
  const [all, setAll] = useState<{ name: string; color: string | null }[] | null>(null)
  return (
    <Pop className="icon-btn" label={t('pull.addLabel')} width={240} align="left" onOpenChange={(open) => { if (open && all === null) void getJson<{ labels: { name: string; color: string | null }[] }>(`/api/pulls/label-candidates?repo=${encodeURIComponent(d.repo)}`).then((r) => setAll(r.body?.labels ?? [])) }} button={<PlusIcon size={14} />}>
      {(close) => (
        <div className="pull-pick">
          {all === null ? <p className="muted">{t('common.loading')}</p> : all.filter((l) => !d.labels.some((x) => x.name === l.name)).map((l) => (
            <button key={l.name} type="button" className="menu-item" onClick={async () => { close(); const f = await write('labels', { repo: d.repo, number: d.number, labels: [l.name], applied: true }); if (f) toast({ text: t(errKey(f.code)) }); onChanged() }}>
              <span className="menu-label">{l.name}</span>
            </button>
          ))}
        </div>
      )}
    </Pop>
  )
}

// --- timeline -----------------------------------------------------------------------------------------------

type Item = { at: string; key: string } & ({ kind: 'comment'; c: Detail['comments'][number] } | { kind: 'review'; c: Detail['reviews'][number] } | { kind: 'commits'; c: Detail['commits'] } | { kind: 'thread'; c: PullThread })

/** Everything said on the pull request in the order it was said; consecutive commits fold into one row. */
export function timelineItems(d: Detail): Item[] {
  const raw: Item[] = [
    ...d.comments.map((c): Item => ({ at: c.createdAt, key: `c${c.id}`, kind: 'comment', c })),
    ...d.reviews.filter((r) => r.body.trim() || r.state !== 'COMMENTED').map((c): Item => ({ at: c.createdAt, key: `r${c.id}`, kind: 'review', c })),
    ...d.threads.map((c): Item => ({ at: c.comments[0]?.createdAt ?? '', key: `t${c.id}`, kind: 'thread', c })),
    ...d.commits.map((c): Item => ({ at: c.date, key: `m${c.oid}`, kind: 'commits', c: [c] })),
  ].sort((a, b) => a.at.localeCompare(b.at))
  const out: Item[] = []
  for (const it of raw) {
    const last = out.at(-1)
    if (it.kind === 'commits' && last?.kind === 'commits') last.c = [...last.c, ...it.c]
    else out.push(it)
  }
  return out
}

function Timeline({ d, onChanged, onOpenFile }: { d: Detail; onChanged(): void; onOpenFile(path: string): void }) {
  const t = useT()
  const ago = useAgo()
  const items = timelineItems(d)
  const [showResolved, setShowResolved] = useState(false)
  const resolved = d.threads.filter((x) => x.resolved).length
  return (
    <div className="pull-timeline" data-testid="pull-timeline">
      {resolved > 0 && (
        <label className="pull-switch-wrap">
          <Switch testid="pull-show-resolved" label={t('pull.showResolved', { n: resolved })} on={showResolved} onChange={setShowResolved} />
          <span>{t('pull.showResolved', { n: resolved })}</span>
        </label>
      )}
      {d.commentsTruncated && <p className="muted">{t('pull.truncated')}</p>}
      {items.length === 0 && <EmptyState icon={<CommentIcon size={18} />} title={t('pull.noActivity')} variant="first-use" compact />}
      {items.map((it) => {
        if (it.kind === 'commits') {
          return (
            <div key={it.key} className="pull-event">
              <p className="pull-event-head muted">{t('pull.commits', { n: it.c.length })}</p>
              {it.c.map((c) => (
                <p key={c.oid} className="pull-commit">
                  <code>{c.oid.slice(0, 7)}</code>
                  <span className="pull-commit-msg">{c.headline}</span>
                  <span className="pull-commit-when muted">{ago(c.date)}</span>
                </p>
              ))}
            </div>
          )
        }
        if (it.kind === 'thread') {
          if (it.c.resolved && !showResolved) return null
          return <ThreadCard key={it.key} d={d} thread={it.c} onChanged={onChanged} onOpenFile={onOpenFile} />
        }
        const c = it.c
        return (
          <article key={it.key} className="pull-comment" data-testid="pull-comment">
            <header><Person actor={c.author} /><span className="muted">{it.kind === 'review' ? t(`pull.reviewed.${(it.c as Detail['reviews'][number]).state}` as Key) : ''} {ago(c.createdAt)}{c.editedAt && ` · ${t('pull.edited')}`}</span>
              {c.url && <button type="button" className="link-btn" onClick={() => openExternal(c.url!)}>{t('pull.openGithub')}</button>}</header>
            {c.body.trim() && <Markdown text={c.body} />}
            <ReactionBar reactions={c.reactions ?? []} canReact={d.canReact === true && !c.id.startsWith('approval-')} subjectId={c.id} at={{ repo: d.repo, number: d.number }} onChanged={onChanged} />
          </article>
        )
      })}
      {d.canComment && <Composer d={d} onChanged={onChanged} />}
    </div>
  )
}

/** One review thread with its comments, a reply box and resolve / unresolve. */
export function ThreadCard({ d, thread, onChanged, onOpenFile, compact = false }: { d: Detail; thread: PullThread; onChanged(): void; onOpenFile?: (path: string) => void; compact?: boolean }) {
  const t = useT()
  const ago = useAgo()
  const [reply, setReply] = useTyped(`${pullKey(d)}/${thread.id}`)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(!thread.resolved)
  const send = async () => {
    setBusy(true)
    const f = await write('thread-reply', { repo: d.repo, number: d.number, threadId: thread.id, body: reply })
    setBusy(false)
    if (f) return toast({ text: t(errKey(f.code)), ...(f.text ? { error: f.text } : {}) })
    setReply('')
    onChanged()
  }
  const resolve = async () => {
    setBusy(true)
    const f = await write('thread-resolve', { repo: d.repo, number: d.number, threadId: thread.id, resolved: !thread.resolved })
    setBusy(false)
    if (f) toast({ text: t(errKey(f.code)) })
    onChanged()
  }
  return (
    <article className="pull-thread" data-resolved={thread.resolved || undefined} data-outdated={thread.outdated || undefined} data-testid="pull-thread">
      {!compact && (
        <header>
          <button type="button" className="pull-thread-path" onClick={() => onOpenFile?.(thread.path)}>{thread.path}{thread.line ? `:${thread.line}` : ''}</button>
          {thread.outdated && <span className="badge">{t('pull.outdated')}</span>}
          {thread.resolved && <span className="badge" data-status="ok">{t('pull.resolved')}</span>}
        </header>
      )}
      {thread.resolved && <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'pull.hideThread' : 'pull.showThread', { n: thread.comments.length })}</button>}
      {open && thread.comments.map((c) => (
        <div key={c.id} className="pull-thread-comment">
          <p className="pull-thread-who"><Person actor={c.author} /><span className="muted">{ago(c.createdAt)}</span></p>
          <Markdown text={c.body} />
          <ReactionBar reactions={c.reactions ?? []} canReact={d.canReact === true} subjectId={c.id} at={{ repo: d.repo, number: d.number }} onChanged={onChanged} />
        </div>
      ))}
      {open && d.canComment && (
        <div className="pull-reply">
          <textarea rows={1} value={reply} placeholder={t('pull.reply')} aria-label={t('pull.reply')} onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && reply.trim() && !e.nativeEvent.isComposing && (e.preventDefault(), void send())} />
          <div className="pull-reply-actions">
            {reply.trim() && <button type="button" className="btn pull-primary" disabled={busy} onClick={() => void send()}>{t('pull.sendReply')}</button>}
            {thread.canResolve && <button type="button" className="btn pull-secondary" disabled={busy} onClick={() => void resolve()}>{t(thread.resolved ? 'pull.unresolve' : 'pull.resolve')}</button>}
          </div>
        </div>
      )}
    </article>
  )
}

function Composer({ d, onChanged }: { d: Detail; onChanged(): void }) {
  const t = useT()
  const [text, setText] = useTyped(`${pullKey(d)}/comment`)
  const [busy, setBusy] = useState(false)
  const ref: Ref = { repo: d.repo, number: d.number }
  const send = async (then: 'close' | 'reopen' | null) => {
    if (!text.trim()) return
    setBusy(true)
    let f = await write('comment', { ...ref, body: text })
    if (!f && then) f = await write('action', { ...ref, action: then })
    setBusy(false)
    if (f) return toast({ text: t(errKey(f.code)), ...(f.text ? { error: f.text } : {}) })
    setText('')
    onChanged()
  }
  return (
    <div className="pull-composer" data-testid="pull-composer">
      <textarea rows={3} value={text} placeholder={t('pull.commentHint')} aria-label={t('pull.commentHint')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && (e.preventDefault(), void send(null))} />
      <div className="pull-reply-actions">
        {d.actions.includes('close') && <button type="button" className="btn pull-secondary" disabled={busy || !text.trim()} onClick={() => void send('close')}>{t('pull.commentClose')}</button>}
        {d.actions.includes('reopen') && <button type="button" className="btn pull-secondary" disabled={busy || !text.trim()} onClick={() => void send('reopen')}>{t('pull.commentReopen')}</button>}
        <button type="button" className="btn pull-primary" data-testid="pull-comment-send" disabled={busy || !text.trim()} onClick={() => void send(null)}>{t('pull.comment')}</button>
      </div>
    </div>
  )
}
