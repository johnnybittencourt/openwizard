// Mudanças: what changed in a turn, in one call, in the whole conversation or not yet committed (from the checkpoints).
// File list from GET .../diff, each file's patch from GET .../diff/file only when its block is open and near the screen.
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { COMMENT, diffState, fileTree, fold, parsePatch, sentIn } from '../../shared/chat/diff.js'
import type { DraftComment } from '../../shared/chat/drafts.js'
import { hhmm } from '../../shared/chat/rows.js'
import type { Key } from '../../shared/i18n/index.js'
import type { DiffFile, DiffView, GitView, PatchView } from '../../shared/views.js'
import { Pop, scrollTo } from './App.js'
import { Lines, savedComments, type CardState, type Fold, type LinesHandle } from './Diff.js'
import { EmptyState } from './EmptyState.js'
import { api, enc, getJson } from './engine.js'
import { getClientSetting, hasClientSetting, setSetting } from './settingsStore.js'
import { size } from './FileChip.js'
import { FilePreview } from './FilePreview.js'
import { Nums, Status } from './GitChip.js'
import { useT } from './i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CollapseIcon, CopyIcon, ExitFullscreenIcon, ExpandIcon, EyeIcon, FileDiffIcon, FullscreenIcon, MoreIcon,
  RefreshIcon, SplitIcon, TreeIcon, UnifiedIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { copyText, useConvMeta, useStore } from './store.js'
import { reportChangesView } from './workspaceSync.js'
import './changes.css'

export type DiffScope = { kind: 'last' } | { kind: 'turn'; turnId: string } | { kind: 'tool'; turnId: string; toolId: string }
  | { kind: 'conversation' } | { kind: 'uncommitted' }
/** Where to open the tab (turn header, "Ver mudanças", a comment chip). A new object re-applies it. */
export type ChangesFocus = { scope?: DiffScope; path?: string; line?: number }
export type ChangesProps = { convId: string; focus?: ChangesFocus | null
  comments: readonly DraftComment[] /* the composer draft's comments */; onComment(c: DraftComment): void /* adds one to the draft */
  fullscreen?: boolean; onFullscreen?(): void }

const BIG_LINES = 5000 // more changed lines than this waits for "Mostrar mesmo assim"
const WHY: Record<string, Key> = { ignored: 'diff.why.ignored', big: 'diff.why.big', secret: 'diff.why.secret' }

// Toolbar choices, per browser (try/catch: blocked storage still works for this page).
type DiffPrefs = { layout: 'auto' | 'unified' | 'split'; wrap: boolean; ws: boolean; closed: boolean; tree: boolean }
const PREFS = 'openwizard.diff'
const DEFAULTS: DiffPrefs = { layout: 'auto', wrap: false, ws: false, closed: false, tree: true }
/** Configurações → Diffs, once the person has picked something there or in the toolbar (until then the layout stays automatic). */
function settingPrefs(): Partial<DiffPrefs> {
  const set = (k: string) => hasClientSetting(k)
  return { ...(set('diffLayout') && { layout: getClientSetting('diffLayout') === 'split' ? 'split' : 'unified' }), ...(set('diffIgnoreWhitespace') && { ws: getClientSetting('diffIgnoreWhitespace') === true }),
    ...(set('diffFilesCollapsed') && { closed: getClientSetting('diffFilesCollapsed') === 'collapsed' }), ...(set('wordWrap') && { wrap: getClientSetting('wordWrap') === true }) }
}
function readPrefs(): DiffPrefs {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(PREFS) ?? '{}') as Partial<DiffPrefs>), ...settingPrefs() }
  } catch {
    return DEFAULTS
  }
}
const store = (fn: () => void) => {
  try {
    fn()
  } catch {} // storage blocked: this page remembers it
}
// "Revisado" per device: <conv>:<path>:<blob>, so a new version of the file asks again.
const revKey = (conv: string, f: DiffFile) => `openwizard.reviewed.${conv}:${f.path}:${f.blob ?? 'none'}`
const isReviewed = (conv: string, f: DiffFile) => {
  try {
    return localStorage.getItem(revKey(conv, f)) === '1'
  } catch {
    return false
  }
}

// Patches revalidate with the ETag the engine sends (both commit ids): a refresh costs a 304.
const patches = new Map<string, { etag: string; patch: PatchView }>()
async function fetchPatch(url: string): Promise<PatchView | null> {
  const hit = patches.get(url)
  try {
    const r = await api(url, hit ? { headers: { 'if-none-match': hit.etag } } : {})
    if (r.status === 304 && hit) return hit.patch
    if (!r.ok) return null
    const patch = (await r.json()) as PatchView
    const etag = r.headers.get('etag')
    if (etag) patches.set(url, { etag, patch })
    if (patches.size > 200) patches.delete(patches.keys().next().value!) // ponytail: oldest first, enough for one session
    return patch
  } catch {
    return null
  }
}

function query(s: DiffScope, last: string | null): string | null {
  if (s.kind === 'last') return last ? `scope=turn&turn=${enc(last)}` : null
  if (s.kind === 'turn') return `scope=turn&turn=${enc(s.turnId)}`
  if (s.kind === 'tool') return `scope=tool&turn=${enc(s.turnId)}&tool=${enc(s.toolId)}`
  return `scope=${s.kind}`
}
const copy = (path: string) => copyText(path, 'common.pathCopied')

const icon = {
  refresh: <RefreshIcon size={16} />, collapse: <CollapseIcon size={16} />, expand: <ExpandIcon size={16} />,
  unified: <UnifiedIcon size={16} />, split: <SplitIcon size={16} />, tree: <TreeIcon size={16} />,
  full: <FullscreenIcon size={16} />, exit: <ExitFullscreenIcon size={16} />,
}

export function Changes({ convId, focus, comments, onComment, fullscreen, onFullscreen }: ChangesProps) {
  const t = useT()
  const { lang } = usePrefs()
  const conv = useConvMeta(convId)
  const [picked, setScope] = useState<DiffScope>(focus?.scope ?? { kind: 'last' })
  const [data, setData] = useState<DiffView | 'loading' | 'failed'>('loading')
  const [gen, setGen] = useState(0)
  const [prefs, setPrefsState] = useState(readPrefs)
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({})
  const [rv, setRv] = useState(0)
  const [preview, setPreview] = useState<string | null>(null)
  const [target, setTarget] = useState<{ path: string; line?: number } | null>(null)
  const [width, setWidth] = useState(0)
  const [active, setActive] = useState<string | null>(null) // the file block that holds the tab stop
  const root = useRef<HTMLDivElement>(null)
  const files0 = useRef<HTMLDivElement>(null)
  const handles = useRef(new Map<string, LinesHandle>())
  const lastFetch = useRef(0)
  const lastQ = useRef<string | null>(null)
  // stable for the memoized blocks: this component re-renders on every step of the turn
  const commentFn = useRef(onComment)
  commentFn.current = onComment
  const addComment = useCallback((c: DraftComment) => commentFn.current(c), [])
  const setPrefs = (p: Partial<DiffPrefs>) => {
    const next = { ...prefs, ...p }
    setPrefsState(next)
    store(() => localStorage.setItem(PREFS, JSON.stringify(next)))
    if (p.layout) void setSetting('diffLayout', p.layout === 'auto' ? undefined : p.layout === 'split' ? 'split' : 'stacked')
    if (p.ws !== undefined) void setSetting('diffIgnoreWhitespace', p.ws)
    if (p.wrap !== undefined) void setSetting('wordWrap', p.wrap)
  }

  // Turns with a checkpoint, oldest first (hidden turns are not in the snapshot). "Último turno" = the latest finished one;
  // a turn still working only counts while it is the only one ("Calculando mudanças…").
  const turns = useMemo(() => Object.values(conv?.turns ?? {}).filter((x) => x.cp).sort((a, b) => a.startedAt - b.startedAt), [conv?.turns])
  const latest = turns.filter((x) => x.cp!.state !== 'pending').at(-1) ?? turns.at(-1) ?? null
  // A turn this conversation does not have (not loaded yet, rewound away, or the focus of the conversation it was forked
  // from, which once asked the fork for the source's turn) reads as "Último turno".
  const scope: DiffScope = 'turnId' in picked && !conv?.turns[picked.turnId] ? { kind: 'last' } : picked
  const q = query(scope, latest?.id ?? null)
  const cpTurn = scope.kind === 'last' ? latest : scope.kind === 'turn' ? (turns.find((x) => x.id === scope.turnId) ?? null) : null
  const tool = scope.kind === 'tool' ? conv?.tools[scope.turnId]?.find((x) => x.id === scope.toolId) : undefined
  // checkpoint.changed lands in the turn/tool views: any change there refetches (cheap: patches answer 304)
  const sig = `${turns.map((x) => `${x.id}:${x.cp!.state}:${x.cp!.files}:${x.cp!.added}:${x.cp!.removed}`).join()}|${JSON.stringify(tool?.cp ?? null)}`
  const waiting = cpTurn?.cp?.state === 'pending' || cpTurn?.cp?.state === 'skipped'
  const turnId = scope.kind === 'tool' || scope.kind === 'turn' ? scope.turnId : scope.kind === 'last' ? latest?.id : undefined
  const turnIdx = turnId ? turns.findIndex((x) => x.id === turnId) : -1
  const turnNumber = turnIdx >= 0 ? turnIdx + 1 : undefined
  useEffect(() => {
    reportChangesView(convId, {
      scope: scope.kind,
      ...(turnNumber !== undefined ? { turnNumber } : {}),
      ...(turnId ? { turnId } : {}),
      selectedFile: preview ?? active,
    })
    return () => {
      reportChangesView(convId, null)
    }
  }, [convId, scope.kind, turnNumber, turnId, preview, active])

  useEffect(() => {
    if (!focus) return
    if (focus.scope) setScope(focus.scope)
    setPreview(null)
    if (focus.path) setOpenMap((m) => ({ ...m, [focus.path!]: true })), setTarget({ path: focus.path, line: focus.line })
  }, [focus])
  useEffect(() => {
    if (q !== lastQ.current) setData('loading'), setOpenMap(target ? { [target.path]: true } : {}), (lastQ.current = q)
    if (!q || waiting) return
    let live = true
    lastFetch.current = Date.now()
    void getJson<DiffView>(`/api/conversations/${enc(convId)}/diff?${q}`).then((r) => live && setData(r.body ?? 'failed'))
    return () => void (live = false)
  }, [convId, q, sig, gen, waiting])
  useEffect(() => {
    const onFocus = () => Date.now() - lastFetch.current >= 10_000 && setGen((g) => g + 1)
    addEventListener('focus', onFocus)
    return () => removeEventListener('focus', onFocus)
  }, [])
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => e && setWidth(e.contentRect.width))
    ro.observe(root.current!)
    return () => ro.disconnect()
  }, [])

  const view = typeof data === 'object' ? data : null
  const files = view && !view.unavailable ? view.files : []
  const reviewed = useMemo(() => new Set(files.filter((f) => isReviewed(convId, f)).map((f) => f.path)), [files, convId, rv])
  const reviewedCount = files.filter((f) => reviewed.has(f.path)).length
  const reviewPct = files.length > 0 ? Math.round((reviewedCount / files.length) * 100) : 0
  const isOpen = (f: DiffFile) => openMap[f.path] ?? (!prefs.closed && !reviewed.has(f.path))
  const showTree = width >= 720 && prefs.tree && files.length > 0
  const split = prefs.layout === 'split' || (prefs.layout === 'auto' && width - (showTree ? 200 : 0) >= 960)
  const added = files.reduce((n, f) => n + (f.added ?? 0), 0)
  const removed = files.reduce((n, f) => n + (f.removed ?? 0), 0)
  const notTracked = view?.notTracked ?? []

  // comment cards: in the draft = queued; in a sent (or sending) message = sent; neither = removed, not shown
  const draftIds = new Set(comments.map((c) => c.id))
  const said = useStore((app) => (app.convs[convId]?.messages ?? []).filter((m) => m.author === 'person').map((m) => m.text))
  const sentTexts = [...said, ...(conv?.pending ?? []).map((p) => p.text)]
  const cardsKey = savedComments(convId).map((c) => (draftIds.has(c.id) ? `${c.id}=queued` : sentIn(sentTexts, c) ? `${c.id}=sent` : '')).filter(Boolean).join(',')
  const cards = useMemo(() => new Map(cardsKey ? cardsKey.split(',').map((x) => x.split('=') as [string, CardState]) : []), [cardsKey])
  const canComment = comments.length < COMMENT.max

  const section = (path: string) => files0.current?.querySelector<HTMLElement>(`section[data-path="${CSS.escape(path)}"]`)
  const focusBlock = (path: string) => {
    const el = section(path)
    scrollTo(el)
    el?.focus({ preventScroll: true })
  }
  const toggle = useCallback((path: string, on: boolean) => setOpenMap((m) => ({ ...m, [path]: on })), [])
  const onReviewed = useCallback((f: DiffFile, on: boolean) => {
    store(() => (on ? localStorage.setItem(revKey(convId, f), '1') : localStorage.removeItem(revKey(convId, f))))
    setRv((n) => n + 1)
    setOpenMap((m) => ({ ...m, [f.path]: !on }))
    if (!on) return
    const next = files0.current?.querySelector<HTMLElement>(`section[data-path="${CSS.escape(f.path)}"] ~ section[data-path]`)
    requestAnimationFrame(() => (scrollTo(next), next?.focus({ preventScroll: true })))
  }, [convId])
  const register = useCallback((path: string, h: LinesHandle | null) => void (h ? handles.current.set(path, h) : handles.current.delete(path)), [])
  const enter = useCallback((path: string) => handles.current.get(path)?.focus(), [])
  const onView = useCallback((path: string) => setPreview(path), [])
  // The blocks above a pick grow as their diffs load (a placeholder is short): keep the pick at the top of the list
  // while they do, until the person scrolls, clicks or types there.
  const unpin = useRef<() => void>(undefined)
  useEffect(() => () => unpin.current?.(), [])
  const jump = (path: string) => {
    toggle(path, true)
    unpin.current?.()
    requestAnimationFrame(() => {
      const sc = files0.current
      if (!sc) return
      // ponytail: the pin ends 10 s after the LAST diff that resized the list (not after the click), so a slow machine
      // whose diffs trickle in late still keeps the pick on top; a pick nobody touches is released once things settle.
      let timer = setTimeout(() => unpin.current?.(), 10_000)
      const ro = new ResizeObserver(() => { scrollTo(section(path)); clearTimeout(timer); timer = setTimeout(() => unpin.current?.(), 10_000) }) // fires once on observe: the first scroll
      for (const s of sc.querySelectorAll('section[data-path]')) ro.observe(s)
      const input = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
      const stop = () => (ro.disconnect(), clearTimeout(timer), input.forEach((e) => sc.removeEventListener(e, stop)), unpin.current === stop && (unpin.current = undefined))
      input.forEach((e) => sc.addEventListener(e, stop, { passive: true }))
      unpin.current = stop
    })
  }
  const onKeys = (e: KeyboardEvent) => {
    if ((e.key !== 'j' && e.key !== 'k') || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest('textarea, input')) return
    const at = (e.target as HTMLElement).closest<HTMLElement>('section[data-path]')?.dataset.path
    const i = files.findIndex((f) => f.path === at)
    const next = files[i < 0 ? 0 : Math.max(0, Math.min(files.length - 1, i + (e.key === 'j' ? 1 : -1)))]
    if (next) e.preventDefault(), focusBlock(next.path)
  }

  const scopeLabel = scope.kind === 'last' ? t('diff.last') : scope.kind === 'conversation' ? t('diff.all') : scope.kind === 'uncommitted'
    ? t('diff.uncommitted') : scope.kind === 'tool' ? t('diff.tool') : `${t('diff.turns')} ${turns.findIndex((x) => x.id === scope.turnId) + 1}`
  const anyOpen = files.some(isOpen)

  const st = diffState({ loaded: !!conv?.loaded, kind: scope.kind, q, cp: cpTurn?.cp, data })
  const listed = !st || (st !== 'loading' && st.empty) // the files, or "nothing changed" over the not-tracked section
  const state = st === 'loading' ? <div className="dv-state" role="status"><span>{t('diff.loading')}</span><Skeleton /></div>
    : st && (
      <div className="dv-state" role="status">
        <EmptyState
          compact
          icon={<FileDiffIcon size={16} />}
          title={t(st.key)}
          variant={st.retry ? 'error' : 'no-results'}
          {...(st.retry ? { actionLabel: t('common.retry'), onAction: () => setGen((g) => g + 1) } : {})}
        />
      </div>
    )

  const narrow = width > 0 && width < 720
  const tighter = width > 0 && width < 520
  const btn = (label: string, el: ReactNode, onClick: () => void, o: { pressed?: boolean; testid?: string } = {}) => (
    <button type="button" className="icon-btn" aria-label={label} title={label} aria-pressed={o.pressed} data-testid={o.testid} onClick={onClick}>{el}</button>
  )
  return (
    <div ref={root} className="dv" data-wrap={prefs.wrap || undefined}>
      <div className="dv-bar" role="toolbar" aria-label={t('diff.toolbar')}>
        <div className="dv-what">
          <Pop className="dv-scope" testid="diff-scope" align="left" width={280} title={t('diff.scope')}
            button={<><span>{scopeLabel}</span><ChevronDownIcon size={14} /></>}>
            {(close) => <ScopeMenu convId={convId} scope={scope} turns={turns} lang={lang} pick={(s) => (setScope(s), setPreview(null), setTarget(null), close())} />}
          </Pop>
          {scope.kind === 'tool' && (
            <span className="dv-chip" title={tool?.target ?? undefined}>
              {t('diff.toolChip', { name: tool ? [tool.name, tool.target?.split(/[\\/]/).pop()].filter(Boolean).join(' ') : t('diff.tool') })}
              {(view?.coalesced ?? 1) > 1 && <span className="muted"> {t('diff.toolMore', { n: view!.coalesced! - 1 })}</span>}
            </span>
          )}
          {!showTree && files.length > 0 && (
            <Pop className="dv-scope" align="left" width={300} button={<><span>{t('diff.files', { n: files.length })}</span><ChevronDownIcon size={14} /></>}>
              {(close) => (
                <div className="menu dv-menu-list" aria-label={t('diff.fileList')}>
                  {files.map((f) => (
                    <button key={f.path} type="button" className="menu-item" onClick={() => (close(), jump(f.path))}>
                      <Status s={f.status} /><span className="dv-ell">{f.path}</span>
                    </button>
                  ))}
                </div>
              )}
            </Pop>
          )}
          <span className="dv-gap" />
          {files.length > 0 && (
            <>
              {(added > 0 || removed > 0) && <span className="dv-totals" role="img" aria-label={t('diff.totals', { added, removed })}><Nums added={added} removed={removed} /></span>}
              <span className="dv-rev" data-done={reviewedCount === files.length || undefined}>{t('diff.reviewedCount', { r: reviewedCount, n: files.length })}</span>
            </>
          )}
        </div>
        <span className="dv-tools">
          {!narrow && btn(t('diff.refresh'), icon.refresh, () => setGen((g) => g + 1))}
          {!narrow && files.length > 0 && btn(t(anyOpen ? 'diff.collapseAll' : 'diff.expandAll'), anyOpen ? icon.collapse : icon.expand,
            () => setOpenMap(Object.fromEntries(files.map((f) => [f.path, !anyOpen]))))}
          {!tighter && (
            <span className="dv-seg" role="group" data-testid="diff-layout" aria-label={`${t('diff.unified')} | ${t('diff.split')}`}>
              {btn(t('diff.unified'), icon.unified, () => setPrefs({ layout: 'unified' }), { pressed: !split })}
              {btn(t('diff.split'), icon.split, () => setPrefs({ layout: 'split' }), { pressed: split })}
            </span>
          )}
          {width >= 720 && btn(t('diff.tree'), icon.tree, () => setPrefs({ tree: !prefs.tree }), { pressed: prefs.tree, testid: 'diff-tree' })}
          {!tighter && onFullscreen && btn(t(fullscreen ? 'diff.exitFullscreen' : 'diff.fullscreen'), fullscreen ? icon.exit : icon.full, onFullscreen,
            { pressed: !!fullscreen, testid: 'diff-fullscreen' })}
          <Pop className="icon-btn" label={t('diff.more')} width={240} button={<MoreIcon size={16} />}>
            {(close) => (
              <div className="menu" role="menu">
                {narrow && (
                  <>
                    <button type="button" role="menuitem" className="menu-item" onClick={() => (close(), setGen((g) => g + 1))}>
                      <span className="menu-check" />{t('diff.refresh')}
                    </button>
                    {files.length > 0 && (
                      <button type="button" role="menuitem" className="menu-item" onClick={() => (close(), setOpenMap(Object.fromEntries(files.map((f) => [f.path, !anyOpen]))))}>
                        <span className="menu-check" />{t(anyOpen ? 'diff.collapseAll' : 'diff.expandAll')}
                      </button>
                    )}
                    {tighter && (
                      <>
                        <Check on={!split} label={t('diff.unified')} set={() => setPrefs({ layout: 'unified' })} radio />
                        <Check on={split} label={t('diff.split')} set={() => setPrefs({ layout: 'split' })} radio />
                        {onFullscreen && (
                          <button type="button" role="menuitem" className="menu-item" onClick={() => (close(), onFullscreen())}>
                            <span className="menu-check" />{t(fullscreen ? 'diff.exitFullscreen' : 'diff.fullscreen')}
                          </button>
                        )}
                      </>
                    )}
                    <hr className="dv-sep" />
                  </>
                )}
                <Check on={prefs.wrap} label={t('diff.wrap')} set={() => setPrefs({ wrap: !prefs.wrap })} />
                <Check on={prefs.ws} label={t('diff.ignoreWs')} set={() => setPrefs({ ws: !prefs.ws })} />
                <Check on={prefs.layout === 'auto'} label={t('diff.layoutAuto')} set={() => setPrefs({ layout: 'auto' })} radio />
                <hr className="dv-sep" />
                <Check on={!prefs.closed} label={t('diff.filesOpen')} set={() => setPrefs({ closed: false })} radio />
                <Check on={prefs.closed} label={t('diff.filesClosed')} set={() => setPrefs({ closed: true })} radio />
              </div>
            )}
          </Pop>
        </span>
      </div>
      {!preview && files.length > 0 && (
        <div className="dv-progress" aria-hidden="true" data-done={reviewedCount === files.length || undefined}>
          <span className="dv-progress-fill" style={{ width: `${reviewPct}%` }} />
        </div>
      )}
      {preview ? (
        <FilePreview convId={convId} path={preview} root wrap={prefs.wrap} onWrap={() => setPrefs({ wrap: !prefs.wrap })} onBack={() => (setPreview(null), requestAnimationFrame(() => section(preview) && focusBlock(preview)))}
          canComment={canComment} cards={cards} onComment={addComment} />
      ) : (
        <div className="dv-main">
          {showTree && <Tree files={files} reviewed={reviewed} onPick={jump} label={t('diff.fileList')} />}
          <div className="dv-files" ref={files0} onKeyDown={onKeys}>
            {state}
            {!state && files.map((f) => (
              <FileBlock key={`${q}:${f.path}`} convId={convId} file={f} q={q!} rev={`${gen}|${sig}`} ws={prefs.ws} split={split} open={isOpen(f)}
                tabStop={(active ?? files[0]?.path) === f.path} onActive={setActive} onEnter={enter}
                reviewed={reviewed.has(f.path)} cards={cards} canComment={canComment} turnId={turnId} reveal={target?.path === f.path ? (target.line ?? 0) : undefined}
                onToggle={toggle} onReviewed={onReviewed} onView={onView} onComment={addComment} register={register} />
            ))}
            {listed && notTracked.length > 0 && (
              <section className="dv-nt" data-testid="diff-nottracked">
                <h3>{t('diff.notTracked')}</h3>
                <ul>
                  {notTracked.map((x) => (
                    <li key={x.path}><span className="dv-mono">{x.path}</span>{WHY[x.why] && <span className="muted"> · {t(WHY[x.why]!)}</span>}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

const Skeleton = () => <span className="dv-skel" aria-hidden="true"><i /><i /><i /><i /></span>
function Check(p: { on: boolean; label: string; set(): void; radio?: boolean }) {
  return (
    <button type="button" className="menu-item" role={p.radio ? 'menuitemradio' : 'menuitemcheckbox'} aria-checked={p.on} onClick={p.set}>
      <span className="menu-check">{p.on && <CheckIcon size={14} />}</span>{p.label}
    </button>
  )
}

function ScopeMenu(p: { convId: string; scope: DiffScope; turns: { id: string; startedAt: number; cp?: { files: number } | null }[]; lang: string
  pick(s: DiffScope): void }) {
  const t = useT()
  const [git, setGit] = useState<GitView | null>(null)
  useEffect(() => {
    let live = true // a late answer for the previous conversation never lands here
    void getJson<GitView>(`/api/conversations/${enc(p.convId)}/git`).then((r) => live && setGit(r.body))
    return () => void (live = false)
  }, [p.convId])
  const item = (s: DiffScope, label: string, on: boolean) => (
    <button key={label} type="button" className="menu-item" role="menuitemradio" aria-checked={on} onClick={() => p.pick(s)}>
      <span className="menu-check">{on && <CheckIcon size={14} />}</span><span className="dv-ell">{label}</span>
    </button>
  )
  const k = p.scope.kind
  return (
    <div className="menu dv-menu-list" role="menu">
      {item({ kind: 'last' }, t('diff.last'), k === 'last')}
      {item({ kind: 'conversation' }, t('diff.all'), k === 'conversation')}
      {git?.repo && !git.shadow && item({ kind: 'uncommitted' }, t('diff.uncommitted'), k === 'uncommitted')}
      {k === 'tool' && item(p.scope, t('diff.tool'), true)}
      {p.turns.length > 0 && <p className="dv-menu-h"><ChevronRightIcon size={12} />{t('diff.turns')}</p>}
      {p.turns.map((x, i) => ({ x, k: i + 1 })).reverse().map(({ x, k: n }) =>
        item({ kind: 'turn', turnId: x.id }, t('diff.turnItem', { k: n, time: hhmm(x.startedAt, p.lang), n: x.cp?.files ?? 0 }),
          p.scope.kind === 'turn' && p.scope.turnId === x.id))}
    </div>
  )
}

function Tree(p: { files: DiffFile[]; reviewed: ReadonlySet<string>; onPick(path: string): void; label: string }) {
  const rows = useMemo(() => fileTree(p.files), [p.files])
  return (
    <nav className="dv-tree" aria-label={p.label}>
      {rows.map((r) => r.file ? (
        <button key={`f:${r.path}`} type="button" className="dv-node" style={{ paddingLeft: 8 + r.depth * 12 }} title={r.path}
          data-reviewed={p.reviewed.has(r.path) || undefined} onClick={() => p.onPick(r.path)}>
          <span className="dv-ell">{r.name}</span><Status s={r.file.status} />
        </button>
      ) : (
        <p key={`d:${r.path}`} className="dv-node dv-dir" style={{ paddingLeft: 8 + r.depth * 12 }} title={r.path}><span className="dv-ell">{r.name}</span></p>
      ))}
    </nav>
  )
}

type BlockP = { convId: string; file: DiffFile; q: string; rev: string; ws: boolean; split: boolean; open: boolean; reviewed: boolean
  tabStop: boolean; onActive(path: string): void; onEnter(path: string): void /* ArrowDown on the block: into its lines */
  cards: ReadonlyMap<string, CardState>; canComment: boolean; turnId?: string; reveal?: number
  onToggle(path: string, on: boolean): void; onReviewed(f: DiffFile, on: boolean): void; onView(path: string): void
  onComment(c: DraftComment): void; register(path: string, h: LinesHandle | null): void }

const FileBlock = memo(function FileBlock(p: BlockP) {
  const t = useT()
  const { lang } = usePrefs()
  const f = p.file
  const bodyId = useId()
  const el = useRef<HTMLElement>(null)
  const [seen, setSeen] = useState(false)
  const [patch, setPatch] = useState<PatchView | 'loading' | 'failed'>('loading')
  const [full, setFull] = useState(false)
  const [force, setForce] = useState(false)
  const [folds, setFolds] = useState<ReadonlySet<number>>(new Set())
  const [tries, setTries] = useState(0)
  const handle = useCallback((h: LinesHandle | null) => p.register(f.path, h), [f.path, p.register])
  const binary = f.added === null || f.removed === null
  const changed = (f.added ?? 0) + (f.removed ?? 0)
  const guard = !force && changed > BIG_LINES
  const want = p.open && (seen || p.reveal !== undefined) && !binary && !f.big && !guard

  useEffect(() => {
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && (setSeen(true), io.disconnect()), { rootMargin: '600px 0px' })
    io.observe(el.current!)
    return () => io.disconnect()
  }, [])
  useEffect(() => {
    if (!want) return
    let live = true
    const url = `/api/conversations/${enc(p.convId)}/diff/file?${p.q}&path=${enc(f.path)}${full ? '&full=1' : ''}${p.ws ? '&ws=1' : ''}`
    setPatch((x) => (typeof x === 'object' ? x : 'loading'))
    void fetchPatch(url).then((r) => live && setPatch(r ?? 'failed'))
    return () => void (live = false)
  }, [want, p.convId, p.q, p.rev, p.ws, f.path, f.blob, full, tries])
  useEffect(() => void (p.reveal !== undefined && scrollTo(el.current)), [p.reveal])

  const parsed = useMemo(() => (typeof patch === 'object' ? parsePatch(patch.text) : null), [patch])
  const rows = useMemo(() => (parsed ? fold(parsed.hunks, folds) : []), [parsed, folds])
  const lines0 = useRef<LinesHandle | null>(null)
  useEffect(() => void (p.reveal && rows.length && lines0.current?.reveal(p.reveal)), [p.reveal, rows.length])
  const onFold = useCallback((x: Fold) => {
    setFolds((s) => new Set([...s, x.b]))
    if (!x.lines) setFull(true) // not in the patch: fetch the whole file once, the fold opens there
  }, [])
  const both = useCallback((h: LinesHandle | null) => ((lines0.current = h), handle(h)), [handle])

  const slash = f.path.lastIndexOf('/')
  let body: ReactNode
  const note = (key: Key, vars?: Record<string, string>, action?: () => void) => (
    <p className="fb-note">{t(key, vars)} {action && <button type="button" className="link-btn" onClick={action}>{t('diff.showAnyway')}</button>}</p>
  )
  if (f.big) body = note('diff.big')
  else if (binary || parsed?.binary) body = note('diff.binary')
  else if (guard) body = note('diff.tooBig', { size: t('diff.lines', { n: changed.toLocaleString(lang) }) }, () => setForce(true))
  else if (patch === 'loading') body = <div className="fb-note" role="status" aria-label={t('common.loading')}><Skeleton /></div>
  else if (patch === 'failed')
    body = <p className="fb-note">{t('diff.fileFailed')} <button type="button" className="link-btn" onClick={() => setTries((n) => n + 1)}>{t('common.retry')}</button></p>
  else if (patch.cut && !full) body = note('diff.tooBig', { size: size(2 ** 20, lang) }, () => setFull(true))
  else if (!parsed?.hunks.length) body = note(f.oldPath ? 'diff.renamed' : 'diff.noText', { from: f.oldPath ?? '' })
  else
    body = (
      <>
        <Lines convId={p.convId} path={f.path} rows={rows} split={p.split} diff turnId={p.turnId} canComment={p.canComment} cards={p.cards}
          onFold={onFold} onComment={p.onComment} handle={both} />
        {patch.cut && note('diff.cut')}
      </>
    )
  return (
    <section ref={el} className="fb" data-testid="diff-file" data-path={f.path} data-reviewed={p.reviewed || undefined} aria-label={f.path}
      tabIndex={p.tabStop ? 0 : -1} onFocus={() => p.onActive(f.path)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') e.preventDefault(), p.onToggle(f.path, !p.open)
        else if (e.key === 'ArrowDown' && p.open) e.preventDefault(), p.onEnter(f.path)
      }}>
      <header className="fb-head">
        <button type="button" className="fb-toggle" aria-expanded={p.open} aria-controls={bodyId} onClick={() => p.onToggle(f.path, !p.open)}
          title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
          <ChevronRightIcon size={14} />
          <Status s={f.status} />
          <span className="fb-path">
            {slash > 0 && <span className="fb-dir">{f.path.slice(0, slash + 1)}</span>}
            <span className="fb-name">{f.path.slice(slash + 1)}</span>
          </span>
        </button>
        <button type="button" className="icon-btn fb-copy" aria-label={t('panel.copyPath')} title={t('panel.copyPath')} onClick={() => copy(f.path)}>
          <CopyIcon size={14} />
        </button>
        {!binary && (
<Nums added={f.added} removed={f.removed} />
        )}
        {f.status !== 'D' && (
          <button type="button" className="link-btn fb-view" title={t('diff.view')} onClick={() => p.onView(f.path)}>
            <EyeIcon size={16} /><span className="fb-label">{t('diff.view')}</span>
          </button>
        )}
        <label className="fb-rev" title={t('diff.reviewed')}>
          <input type="checkbox" className="check-input" data-testid="diff-reviewed" checked={p.reviewed} onChange={(e) => p.onReviewed(f, e.target.checked)} />
          <span className="fb-label">{t('diff.reviewed')}</span>
        </label>
      </header>
      {p.open && <div id={bodyId} className="fb-body">{body}</div>}
    </section>
  )
})
