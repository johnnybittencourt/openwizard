// Pull requests and merge requests: every one of the projects' GitHub and GitLab repositories (the connected services only) in one page,
// yours first, then what waits on your review, then the rest. Filters ask the host (state, who, draft, review, checks, labels, text); the
// page groups and sorts what comes back. A row opens the change beside the list. Says how to connect when no service is.
import { useEffect, useMemo, useState } from 'react'
import { filterByInvolvement, groupByInvolvement, listFacets, matchesFilters, matchesQuery, parsePullHash, pullHash, pullKey, quickActions, repoLabel, serviceOf, sortGroups, type Involvement, type ListSort,
  type PullEntry, type QuickAction, type StateFilter } from '../../shared/pulls.js'
import type { Key } from '../../shared/i18n/index.js'
import { Pop } from './App.js'
import { EmptyState } from './EmptyState.js'
import { postJson } from './engine.js'
import { useT } from './i18n.js'
import { AlertIcon, CheckIcon, MoreIcon, PullRequestIcon, RefreshIcon, SearchIcon } from './icons.js'
import { ChecksMark, errKey, LabelChip, Person, PullSkeleton, ReviewMark, StateGlyph, textFor, useAgo, useConfirm } from './PullBits.js'
import { PullDetail } from './PullDetail.js'
import { SelectMenu } from './SelectMenu.js'
import { ServiceMark } from './SourceControl.js'
import { useList, write, type PullListQuery } from './pullsApi.js'
import { toast } from './store.js'
import './pulls.css'

const KEY = 'openwizard.pulls'
type Saved = { state: StateFilter; involvement: Involvement; sort: ListSort; draft: string; review: string; checks: string; author: string; labels: string[]; q: string }
const DEFAULTS: Saved = { state: 'open', involvement: 'all', sort: 'updated', draft: '', review: '', checks: '', author: '', labels: [], q: '' }
const load = (): Saved => { try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>) } } catch { return DEFAULTS } }
const keep = (s: Saved): void => { try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* filters just are not kept */ } }
const STATES: readonly StateFilter[] = ['open', 'closed', 'merged', 'all']
const INVOLVEMENTS: readonly Involvement[] = ['all', 'reviewing', 'authored']
const SORTS: readonly ListSort[] = ['updated', 'newest', 'oldest', 'ready', 'blocked', 'largest', 'smallest']

export function Pulls({ hash }: { hash: string }) {
  const t = useT()
  const ago = useAgo()
  const [f, setF] = useState<Saved>(load)
  const [pages, setPages] = useState(1)
  const [stats, setStats] = useState<ReadonlyMap<string, { additions: number; deletions: number }>>(new Map())
  const set = (p: Partial<Saved>) => (setPages(1), setF((x) => { const n = { ...x, ...p }; keep(n); return n }))
  const query: PullListQuery = { state: f.state, involvement: f.involvement, q: f.q, draft: f.draft, review: f.review, checks: f.checks, labels: f.labels, author: f.author, pages }
  const { data, error, busy, refresh } = useList(query)
  const selected = parsePullHash(hash)
  const viewer = data?.viewer ?? null
  const filters = { ...(f.draft ? { draft: f.draft as 'only' | 'hide' } : {}), ...(f.review ? { review: f.review as 'approved' } : {}), ...(f.checks ? { checks: f.checks as 'passing' } : {}), ...(f.labels.length ? { labels: f.labels } : {}), ...(f.author ? { author: f.author } : {}) }
  const entries = useMemo(() => filterByInvolvement((data?.entries ?? []).filter((e) => (f.state === 'all' || e.state === f.state) && matchesFilters(e, filters, viewer) && matchesQuery(e, f.q)).map((e) => {
    const s = stats.get(pullKey(e))
    return s ? { ...e, ...s } : e
  }), viewer, f.involvement), [data, stats, f, viewer])
  const groups = useMemo(() => sortGroups(groupByInvolvement(entries, viewer), f.sort, f.q, f.involvement), [entries, viewer, f.sort, f.q, f.involvement])
  const facets = useMemo(() => listFacets(data?.entries ?? []), [data])
  const repos = new Set(entries.map((e) => e.repo.toLowerCase()))
  // Line counts come apart from the search (asking for them there slows every listing): read for the rows that have none yet.
  const need = entries.filter((e) => e.additions + e.deletions === 0 && !stats.has(pullKey(e))).slice(0, 50)
  const needSig = need.map(pullKey).join()
  useEffect(() => {
    if (!need.length) return
    let live = true
    void postJson<{ stats: { repo: string; number: number; additions: number; deletions: number }[] }>('/api/pulls/stats', { items: need.map((e) => ({ repo: e.repo, number: e.number })) }).then((r) => {
      if (!live) return
      setStats((m) => { const n = new Map(m); for (const x of r.body?.stats ?? []) n.set(pullKey(x), { additions: x.additions, deletions: x.deletions }); for (const e of need) if (!n.has(pullKey(e))) n.set(pullKey(e), { additions: 0, deletions: 0 }); return n })
    })
    return () => { live = false }
  }, [needSig])
  const act = async (e: PullEntry, action: QuickAction) => {
    const f2 = await write('action', { repo: e.repo, number: e.number, action: action === 'merge' ? 'merge' : action, mergeMethod: 'merge' })
    if (f2) toast({ text: t(errKey(f2.code)), ...(f2.text ? { error: f2.text } : {}) })
    else toast({ text: textFor(t, serviceOf(e.repo))(`pull.done.${action}` as Key) })
    void refresh()
  }
  const unavailable = error && !data ? error.code : null
  const on = data?.connected
  // What the page is about, from the services that are connected: pull requests, merge requests, or both.
  const kind = on?.github && on.gitlab ? 'both' : on?.gitlab ? 'mr' : ''
  const text = (key: 'title' | 'desc' | 'empty' | 'emptyFiltered' | 'noRepos') => t((kind ? `pull.${key}.${kind}` : `pull.${key}`) as Key)
  const connectLink = <a className="link-btn" href="#/configuracoes/conectores" data-testid="pulls-connect">{t('pull.connect')}</a>
  const filtered = f.q || f.draft || f.review || f.checks || f.author || f.labels.length > 0 || f.involvement !== 'all'
  const filterCount = (f.draft ? 1 : 0) + (f.review ? 1 : 0) + (f.checks ? 1 : 0) + (f.author ? 1 : 0) + f.labels.length
  const sortOptions = useMemo(() => SORTS.map((s) => ({ value: s, label: t(`pull.sort.${s}` as Key) })), [t])
  return (
    <div className="pulls" data-testid="pulls" data-split={selected ? '' : undefined}>
      <div className="pulls-list body content-body">
        <div className="pulls-head">
          <div className="pulls-head-text">
            <h2 className="page-title">{text('title')}</h2>
            {!selected && <p className="muted page-desc">{text('desc')}</p>}
          </div>
          {selected ? (
            <button
              type="button"
              className="icon-btn"
              disabled={busy}
              aria-label={busy ? t('pull.syncing') : t('pull.refresh')}
              title={busy ? t('pull.syncing') : t('pull.refresh')}
              onClick={() => void refresh()}
            >
              <RefreshIcon size={14} />
            </button>
          ) : (
            <button type="button" className="btn pull-secondary" disabled={busy} onClick={() => void refresh()}>{busy ? t('pull.syncing') : t('pull.refresh')}</button>
          )}
        </div>
        <div className="pulls-bar pulls-tabs-row">
          <div className="pull-seg" role="group" aria-label={t('pull.stateLabel')}>
            {STATES.map((s) => (
              <button key={s} type="button" className="pull-seg-btn" aria-pressed={f.state === s} data-testid={`pulls-state-${s}`} onClick={() => set({ state: s })}>
                {t(`pull.stateTab.${s}` as Key)}
              </button>
            ))}
          </div>
          <div className="pull-seg" role="group" aria-label={t('pull.involvementLabel')}>
            {INVOLVEMENTS.map((s) => (
              <button key={s} type="button" className="pull-seg-btn" aria-pressed={f.involvement === s} data-testid={`pulls-who-${s}`} onClick={() => set({ involvement: s })}>
                {t(`pull.who.${s}` as Key)}
              </button>
            ))}
          </div>
        </div>
        <div className="pulls-bar pulls-tools-row">
          <label className="pulls-search">
            <SearchIcon size={14} />
            <input type="search" value={f.q} placeholder={selected ? t('common.search') : t('pull.search')} aria-label={t('pull.search')} data-testid="pulls-search" onChange={(e) => set({ q: e.target.value })} />
          </label>
          <SelectMenu<ListSort>
            value={f.sort}
            options={sortOptions}
            onChange={(sort) => set({ sort })}
            label={t('pull.sortLabel')}
            testid="pulls-sort"
            className="pulls-sort"
            align="right"
            width={220}
          />
          <Pop className="btn pull-secondary pulls-filter-btn" label={t('pull.filters')} testid="pulls-filters" width={260} align="right" button={<>{t('pull.filters')}{filterCount > 0 && <>{' '}<span className="pull-tab-count">{filterCount}</span></>}</>}>
            {() => <Filters f={f} set={set} facets={facets} viewer={viewer} />}
          </Pop>
        </div>
        {unavailable && (
          <EmptyState
            icon={<AlertIcon size={20} />}
            title={t(errKey(unavailable))}
            variant="error"
            testid="pulls-error"
            className="pulls-empty"
            action={/^g(h|lab)_/.test(unavailable) ? connectLink : undefined}
            onAction={() => void refresh()}
          />
        )}
        {data?.errors.length ? <p className="pull-note" role="status">{t('pull.repoErrors', { n: data.errors.length, repos: data.errors.map((x) => x.repo).join(', ') })}</p> : null}
        {!unavailable && !data && <PullSkeleton rows={4} label={t('common.loading')} />}
        {data && !on?.github && !on?.gitlab && (
          <EmptyState
            icon={<PullRequestIcon size={20} />}
            title={t('pull.noService')}
            variant="first-use"
            testid="pulls-no-service"
            className="pulls-empty"
            action={connectLink}
          />
        )}
        {data && (on?.github || on?.gitlab) && data.repos.length === 0 && (
          <EmptyState
            icon={<PullRequestIcon size={20} />}
            title={text('noRepos')}
            variant="first-use"
            testid="pulls-no-repos"
            className="pulls-empty"
          />
        )}
        {data && data.repos.length > 0 && groups.length === 0 && (
          <EmptyState
            icon={filtered ? <SearchIcon size={20} /> : <PullRequestIcon size={20} />}
            meta={filtered && data.entries.length > 0 ? `0 / ${data.entries.length}` : undefined}
            title={text(filtered ? 'emptyFiltered' : 'empty')}
            variant={filtered ? 'no-results' : 'first-use'}
            actionLabel={filtered ? t('empty.clearFilters') : undefined}
            onAction={filtered ? () => set({ ...DEFAULTS, state: f.state, sort: f.sort }) : undefined}
            testid="pulls-empty"
            className="pulls-empty"
          />
        )}
        {groups.map((g) => (
          <section key={g.key} className="pulls-group" data-testid={`pulls-group-${g.key}`}>
            <h3 className="files-day">{t(`pull.group.${g.key}` as Key)} <span className="tab-n">{g.entries.length}</span></h3>
            {g.entries.map((e) => <Row key={pullKey(e)} e={e} showRepo={repos.size > 1} showService={!!on?.github && !!on.gitlab} active={selected !== null && pullKey(selected) === pullKey(e)} when={ago(e.updatedAt)} onAct={(a) => void act(e, a)} />)}
          </section>
        ))}
        {data?.truncated && <button type="button" className="btn pulls-more" data-testid="pulls-more" disabled={busy} onClick={() => setPages(pages + 1)}>{t('pull.showMore')}</button>}
      </div>
      {selected && (
        <aside className="pulls-detail" aria-label={t('pull.title')}>
          <button type="button" className="btn pulls-close" onClick={() => (location.hash = '#/prs')}>{t('common.close')}</button>
          <PullDetail key={pullKey(selected)} repo={selected.repo} number={selected.number} />
        </aside>
      )}
    </div>
  )
}

function Row({ e, showRepo, showService, active, when, onAct }: { e: PullEntry; showRepo: boolean; showService: boolean; active: boolean; when: string; onAct(a: QuickAction): void }) {
  const t = useT()
  const confirm = useConfirm()
  const sized = e.additions + e.deletions > 0
  const actions = quickActions(e)
  const extraLabels = e.labels.length > 2 ? e.labels.slice(2) : []
  const runAction = (a: QuickAction, done?: () => void) => {
    if (a === 'merge' || a === 'close') confirm.click(a, () => { done?.(); onAct(a) })
    else { done?.(); onAct(a) }
  }
  const hasConflict = e.mergeability === 'conflicting' && e.state === 'open'
  const status = e.checks || e.review || hasConflict ? (
    <>
      <ChecksMark state={e.checks} />
      <ReviewMark review={e.review} />
      {hasConflict && <span className="badge pull-conflict">{t('pull.conflictBadge')}</span>}
    </>
  ) : null
  const branches = `${e.headBranch} → ${e.baseBranch}`
  return (
    <div className="pulls-row" data-active={active || undefined} data-has-actions={actions.length > 0 || undefined} data-testid="pulls-row">
      <a className="pulls-row-main" href={pullHash(e)} aria-current={active ? 'true' : undefined}>
        <span className="pulls-row-line1" data-has-actions={actions.length > 0 || undefined}>
          <StateGlyph state={e.state} draft={e.draft} />
          <span className="pull-num-text">#{e.number}</span>
          <span className="pulls-row-name" title={e.title}>{e.title}</span>
          {status && <span className="pulls-row-status pulls-row-status-top">{status}</span>}
        </span>
        <span className="pulls-row-meta">
          {showService && <ServiceMark service={serviceOf(e.repo)} size={12} />}
          {showRepo && (
            <>
              <span className="pulls-row-repo" title={repoLabel(e.repo)}>{repoLabel(e.repo)}</span>
              <span className="pulls-row-dot" aria-hidden="true">·</span>
            </>
          )}
          {e.stack && (
            <>
              <span className="pull-stack-badge" title={t('pull.stack.label', { n: e.stack.number, pos: e.stack.position, size: e.stack.size })}>{e.stack.position}/{e.stack.size}</span>
              <span className="pulls-row-dot" aria-hidden="true">·</span>
            </>
          )}
          <span className="pull-branches" title={branches}>{branches}</span>
          <span className="pulls-row-dot" aria-hidden="true">·</span>
          <Person actor={e.author} size={16} />
        </span>
        <span className="pulls-row-foot">
          <span className="pulls-row-tags">
            {status && <span className="pulls-row-status pulls-row-status-bot">{status}</span>}
            {e.labels.slice(0, 2).map((l) => <LabelChip key={l.name} label={l} />)}
            {extraLabels.length > 0 && <span className="pull-label pull-label-more" title={extraLabels.map((l) => l.name).join(', ')}>+{extraLabels.length}</span>}
          </span>
          <span className="pulls-row-nums">
            {sized && <span className="pull-stat"><span className="add">+{e.additions}</span> <span className="del">−{e.deletions}</span></span>}
            <span className="pulls-row-when">{when}</span>
          </span>
        </span>
      </a>
      {actions.length > 0 && (
        <>
          <span className="pulls-row-actions">
            {actions.map((a) => (
              <button key={a} type="button" className="btn pull-secondary" data-testid={`pulls-act-${a}`} onClick={() => runAction(a)}>
                {confirm.armed === a ? t('pull.confirm') : t(`pull.quick.${a}` as Key)}
              </button>
            ))}
          </span>
          <span className="pulls-row-more-wrap">
            <Pop className="icon-btn pulls-row-more" label={t('pull.more')} width={180} align="right" button={<MoreIcon size={14} />}>
              {(close) => (
                <div className="menu" role="menu">
                  {actions.map((a) => (
                    <button key={a} type="button" role="menuitem" className="menu-item" onClick={() => runAction(a, close)}>
                      <span className="menu-label">{confirm.armed === a ? t('pull.confirm') : t(`pull.quick.${a}` as Key)}</span>
                    </button>
                  ))}
                </div>
              )}
            </Pop>
          </span>
        </>
      )}
    </div>
  )
}

function Filters({ f, set, facets, viewer }: { f: Saved; set(p: Partial<Saved>): void; facets: ReturnType<typeof listFacets>; viewer: string | null }) {
  const t = useT()
  const radio = (field: 'draft' | 'review' | 'checks', options: readonly string[], key: (o: string) => Key) => (
    <div className="pull-pick">
      {['', ...options].map((o) => (
        <button key={o} type="button" role="menuitemradio" aria-checked={f[field] === o} className="menu-item" onClick={() => set({ [field]: o } as Partial<Saved>)}>
          <span className="menu-label">{o ? t(key(o)) : t('pull.any')}</span>{f[field] === o && <CheckIcon size={14} />}
        </button>
      ))}
    </div>
  )
  const toggleLabel = (name: string) => set({ labels: f.labels.includes(name) ? f.labels.filter((x) => x !== name) : [...f.labels, name] })
  return (
    <div className="menu pulls-filters" role="menu">
      <p className="label">{t('pull.filter.draft')}</p>
      {radio('draft', ['only', 'hide'], (o) => `pull.filter.draft.${o}` as Key)}
      <p className="label">{t('pull.filter.review')}</p>
      {radio('review', ['approved', 'changes-requested', 'review-required', 'none'], (o) => `pull.filter.review.${o}` as Key)}
      <p className="label">{t('pull.filter.checks')}</p>
      {radio('checks', ['passing', 'failing'], (o) => `pull.checks.${o}` as Key)}
      <p className="label">{t('pull.filter.author')}</p>
      <div className="pull-pick">
        <button type="button" role="menuitemradio" aria-checked={f.author === ''} className="menu-item" onClick={() => set({ author: '' })}><span className="menu-label">{t('pull.any')}</span>{f.author === '' && <CheckIcon size={14} />}</button>
        {viewer && <button type="button" role="menuitemradio" aria-checked={f.author === '@me'} className="menu-item" onClick={() => set({ author: '@me' })}><span className="menu-label">{t('pull.filter.me')}</span>{f.author === '@me' && <CheckIcon size={14} />}</button>}
        {facets.authors.slice(0, 12).map((a) => <button key={a.login} type="button" role="menuitemradio" aria-checked={f.author === a.login} className="menu-item" onClick={() => set({ author: a.login })}><span className="menu-label">{a.login} <span className="muted">{a.count}</span></span>{f.author === a.login && <CheckIcon size={14} />}</button>)}
      </div>
      {facets.labels.length > 0 && <p className="label">{t('pull.filter.labels')}</p>}
      <div className="pull-pick">
        {facets.labels.slice(0, 20).map((l) => <button key={l.name} type="button" role="menuitemcheckbox" aria-checked={f.labels.includes(l.name)} className="menu-item" onClick={() => toggleLabel(l.name)}><span className="menu-label">{l.name} <span className="muted">{l.count}</span></span>{f.labels.includes(l.name) && <CheckIcon size={14} />}</button>)}
      </div>
      <button type="button" className="link-btn" onClick={() => set({ draft: '', review: '', checks: '', author: '', labels: [] })}>{t('pull.clearFilters')}</button>
    </div>
  )
}
