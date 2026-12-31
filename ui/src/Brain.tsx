// Segundo Cérebro: the scope's Markdown notes (a project, or 'geral' for chats without one). List + search on the left,
// the note on the right (read, or edit with Ctrl/Cmd+S). memoria.md is pinned: agents get it once per session.
import { clockStyle } from '../../shared/chat/rows.js'
import { brainWriteAllowed } from '../../shared/share.js'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Pop } from './App.js'
import { Conflict } from './Conflict.js'
import { EmptyState } from './EmptyState.js'
import { once } from '../../shared/once.js'
import { enc, getJson, postBrain } from './engine.js'
import { useT } from './i18n.js'
import { AlertIcon, BrainIcon, ChevronDownIcon, ChevronRightIcon, MoreIcon, NoteIcon, PlusIcon, SearchIcon } from './icons.js'
import { Markdown, MdNotes } from './Markdown.js'
import { usePrefs } from './prefs.js'
import { SelectMenu } from './SelectMenu.js'
import { errorKey } from './status.js'
import { onBrainChanged, toast, useEngineState } from './store.js'
import { keptTexts } from './unsaved.js'
import { Board } from './Board.js'
import { GraphView } from './graph/GraphView.js'
import { wikiLinksToMarkdown } from '../../shared/wikiLinks.js'
import { DEFAULT_GRAPH_SETTINGS, toGraphData, type GraphSettings } from '../../shared/graph/types.js'
import './brain.css'

type Summary = { path: string; title: string; mtime: number; tags: string[] }
type Revision = { rev: number; hash: string | null; action: 'import' | 'create' | 'edit' | 'rename' | 'delete' | 'rollback'
  author: { kind: 'user' | 'agent' | 'external' | 'unknown'; name?: string; agentId?: string }; createdAt: number }
type Note = { path: string; title: string; content: string; hash: string; links: { target: string; path: string | null }[]; backlinks: { path: string; title: string }[] }
const MEMORY = 'memoria.md'
const GRAPH_PREFS = 'openwizard.brain.graph'

function relTime(mtime: number, lang: string, nowLabel: string): string {
  const diff = Date.now() - mtime
  if (diff < 60_000) return nowLabel
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} d`
  return new Date(mtime).toLocaleDateString(lang, { day: 'numeric', month: 'short' })
}

function groupNotes(items: Summary[]): { root: Summary[]; folders: [string, Summary[]][] } {
  const root: Summary[] = []
  const byFolder = new Map<string, Summary[]>()
  for (const item of items) {
    const slash = item.path.indexOf('/')
    if (slash === -1) {
      root.push(item)
    } else {
      const folder = item.path.slice(0, slash)
      const bucket = byFolder.get(folder)
      if (bucket) bucket.push(item)
      else byFolder.set(folder, [item])
    }
  }
  const folders = [...byFolder.entries()].sort(([a], [b]) => a.localeCompare(b))
  return { root, folders }
}

function loadGraphSettings(): GraphSettings {
  try {
    return { ...DEFAULT_GRAPH_SETTINGS, ...(JSON.parse(localStorage.getItem(GRAPH_PREFS) ?? '{}') as Partial<GraphSettings>) }
  } catch {
    return DEFAULT_GRAPH_SETTINGS
  }
}
function saveGraphSettings(s: GraphSettings) {
  try {
    localStorage.setItem(GRAPH_PREFS, JSON.stringify(s))
  } catch { /* private mode / quota: settings just do not persist */ }
}

type GraphBody = Parameters<typeof toGraphData>[0] & { truncated: boolean }

export function BrainGraph({ scope, onOpen }: { scope: string; onOpen(path: string): void }) {
  const t = useT()
  const [body, setBody] = useState<GraphBody | null | 'error'>(null)
  const [initial] = useState(loadGraphSettings)
  const loadNoteText = useCallback(async (path: string): Promise<string | null> => {
    const r = await getJson<Note>(`/api/brain/note?scope=${enc(scope)}&path=${enc(path)}`)
    return r.body?.content ?? null
  }, [scope])
  const [tries, setTries] = useState(0)
  useEffect(() => onBrainChanged((sc) => sc === scope && setTries((x) => x + 1)), [scope])
  useEffect(() => {
    let live = true
    void getJson<GraphBody>(`/api/brain/graph?scope=${enc(scope)}`).then((r) => {
      if (live) setBody(r.body ?? 'error')
    })
    return () => {
      live = false
    }
  }, [scope, tries])
  if (body === null) return <p className="muted brain-intro" role="status">{t('brain.graph.loading')}</p>
  if (body === 'error') {
    return (
      <div className="brain-empty-wrap">
        <EmptyState
          icon={<AlertIcon size={20} />}
          title={t('error.fallback')}
          variant="error"
          onAction={() => (setBody(null), setTries((x) => x + 1))}
        />
      </div>
    )
  }
  const data = toGraphData(body)
  if (!data.nodes.length) {
    return (
      <div className="brain-empty-wrap">
        <EmptyState
          icon={<BrainIcon size={20} />}
          title={t('brain.graph.empty')}
          variant="first-use"
        />
      </div>
    )
  }
  return (
    <>
      <GraphView nodes={data.nodes} links={data.links} scopeKey={scope} initialSettings={initial} onSettingsChange={saveGraphSettings}
        loadNoteText={loadNoteText}
        onOpen={(id) => { const p = data.nodes.find((n) => n.id === id)?.path; if (p) onOpen(p) }} />
      {body.truncated && <p className="muted brain-graph-cap">{t('brain.graph.truncated')}</p>}
    </>
  )
}

const post = (path: string, body: unknown) => postBrain<{ hash: string; path: string; currentHash: string }>(path, body)

const drafts = keptTexts('note')
const draftKey = (scope: string, path: string) => `${scope}\0${path}`

type Proposal = { id: number; path: string; content: string; baseHash: string | null; agentId: string; summary?: string; createdAt: number }

/** Propostas: notes agents suggested (propose_note), waiting for the person. Approve as is, edit then approve, or reject. */
function Proposals({ scope, list, canDecide, onChanged, onOpen }: { scope: string; list: Proposal[] | null; canDecide: boolean; onChanged(): void; onOpen(path: string): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const agents = useEngineState()?.agents
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null)
  const [busy, setBusy] = useState<number | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const decide = async (p: Proposal, approve: boolean, text?: string) => {
    if (!canDecide) return
    setBusy(p.id)
    const r = await post(`/api/brain/proposal/${approve ? 'approve' : 'reject'}`, { scope, id: p.id, ...(text !== undefined && { text }) })
    setBusy(null)
    if (!r.ok) return setErr(r.error ?? 'error')
    setErr(null), setEditing(null)
    toast({ key: approve ? 'brain.prop.approved' : 'brain.prop.rejected' })
    onChanged()
    if (approve) onOpen(p.path)
  }
  if (list === null) return null
  if (!list.length) {
    return (
      <div className="brain-empty-wrap">
        <EmptyState icon={<BrainIcon size={20} />} title={t('brain.prop.empty')} hint={t('brain.prop.hint')} variant="first-use" />
      </div>
    )
  }
  return (
    <div className="brain-props" data-testid="brain-proposals">
      {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
      {list.map((p) => {
        const who = agents?.find((a) => a.id === p.agentId)?.name ?? p.agentId
        const draft = canDecide && editing?.id === p.id ? editing.text : null
        const mine = draft !== null
        return (
          <article key={p.id} className="card brain-prop" data-testid="brain-proposal">
            <header className="brain-prop-head">
              <span className="brain-prop-kind">{t(p.baseHash === null ? 'brain.prop.new' : 'brain.prop.edit')}</span>
              <span className="brain-path">{p.path}</span>
              <span className="rt-gap" />
              <span className="muted brain-prop-who">{t('brain.prop.by', { agent: who })} · {relTime(p.createdAt, lang, t('brain.now'))}</span>
            </header>
            {p.summary && <p className="brain-prop-sum">{p.summary}</p>}
            {draft !== null ? (
              <textarea className="brain-editor brain-prop-editor" autoFocus value={draft} spellCheck={false} aria-label={p.path}
                data-testid="brain-proposal-editor" onChange={(e) => setEditing({ id: p.id, text: e.target.value })} />
            ) : (
              <div className="brain-read brain-prop-body"><Markdown text={p.content} /></div>
            )}
            {canDecide ? (
              <footer className="brain-prop-foot">
                <button type="button" className="btn primary" data-testid="brain-proposal-approve" disabled={busy === p.id}
                  onClick={() => void decide(p, true, draft ?? undefined)}>{t('brain.prop.approve')}</button>
                {!mine && <button type="button" className="btn" data-testid="brain-proposal-edit" onClick={() => setEditing({ id: p.id, text: p.content })}>{t('brain.prop.editFirst')}</button>}
                {mine && <button type="button" className="btn ghost" onClick={() => setEditing(null)}>{t('common.cancel')}</button>}
                <span className="rt-gap" />
                <button type="button" className="btn ghost" data-testid="brain-proposal-reject" disabled={busy === p.id} onClick={() => void decide(p, false)}>{t('brain.prop.reject')}</button>
              </footer>
            ) : <footer className="brain-prop-foot muted" data-testid="brain-proposal-owner-only">{t('brain.ownerDecides')}</footer>}
          </article>
        )
      })}
    </div>
  )
}

// The last scope picked here, remembered for the session; it only holds while the sidebar scope it was picked under is unchanged.
let picked: { from: string | null; id: string } | null = null

type Tab = 'notes' | 'graph' | 'board' | 'proposals'

export function Brain({ scope, initialTab, initialNote }: { scope: string | null; initialTab?: Tab; initialNote?: { scope: string; path: string } }) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const projects = s?.projects
  const guest = s?.caller?.guest ?? null
  const canWrite = !guest || brainWriteAllowed(guest.scopes)
  const canDelete = !guest
  const [, repaint] = useState(0)
  const [open, setOpen] = useState<string | null>(() => {
    if (initialNote && !guest) picked = { from: scope, id: initialNote.scope }
    return initialNote?.path ?? null
  })
  const sc = guest?.kind === 'project' ? guest.targetId : picked && picked.from === scope ? picked.id : scope ?? 'geral'
  const pick = (id: string) => (picked = { from: scope, id }, repaint((x) => x + 1))
  const projName = projects?.find((p) => p.id === sc)?.name ?? (guest?.kind === 'project' && guest.targetId === sc ? guest.title : undefined)
  const [notes, setNotes] = useState<Summary[] | null>(null)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<{ path: string; title: string; snippet: string }[] | null>(null)
  const [tag, setTag] = useState('')
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  const [fresh, setFresh] = useState<string | null>(null) // just created: opens in the editor
  const [n, reload] = useState(0)
  useEffect(() => onBrainChanged((x) => x === sc && reload((k) => k + 1)), [sc])
  const [tab, setTab] = useState<Tab>(initialTab ?? 'notes')
  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab])
  const [props, setProps] = useState<Proposal[] | null>(null)
  useEffect(() => {
    let live = true
    void getJson<{ proposals: Proposal[] }>(`/api/brain/proposals?scope=${enc(sc)}&status=pending`).then((r) => live && setProps(r.body?.proposals ?? []))
    return () => void (live = false)
  }, [sc, n, tab])
  useEffect(() => {
    let live = true
    void getJson<{ notes: Summary[] }>(`/api/brain/notes?scope=${enc(sc)}`).then((r) => live && setNotes(r.body?.notes ?? []))
    return () => void (live = false)
  }, [sc, n, tab])
  useEffect(() => {
    if (!q.trim()) return setHits(null)
    let live = true
    const id = setTimeout(() => void getJson<{ results: typeof hits }>(`/api/brain/search?scope=${enc(sc)}&q=${enc(q)}`)
      .then((r) => live && setHits(r.body?.results ?? [])), 150)
    return () => (live = false, clearTimeout(id))
  }, [q, sc])
  useEffect(() => {
    setOpen(sc === initialNote?.scope ? initialNote.path : null)
    setTag('')
    setClosed({})
  }, [sc])
  // Agents and external editors write notes too: the list catches up when the window comes back.
  useEffect(() => {
    const on = () => document.visibilityState === 'visible' && reload((x) => x + 1)
    addEventListener('focus', on)
    document.addEventListener('visibilitychange', on)
    return () => (removeEventListener('focus', on), document.removeEventListener('visibilitychange', on))
  }, [])
  const baseNotes = useMemo(
    () => (notes ?? []).filter((x) => x.path !== MEMORY && !x.path.toLowerCase().startsWith('kanban/')),
    [notes],
  )
  const allTags = useMemo(() => {
    const s = new Set<string>()
    for (const x of baseNotes) {
      for (const tg of x.tags ?? []) s.add(tg)
    }
    return [...s].sort((a, b) => a.localeCompare(b))
  }, [baseNotes])
  const activeTag = tag && allTags.includes(tag) ? tag : ''
  const scopeOptions = useMemo(() => [
    { value: 'geral', label: t('brain.scope.personal') },
    ...(projects?.filter((p) => !p.archived).map((p) => ({ value: p.id, label: p.name })) ?? []),
  ], [projects, t])
  const tagOptions = useMemo(() => [
    { value: '', label: t('brain.allTags') },
    ...allTags.map((tg) => ({ value: tg, label: tg })),
  ], [allTags, t])
  const filteredNotes = useMemo(
    () => (activeTag ? baseNotes.filter((x) => (x.tags ?? []).includes(activeTag)) : baseNotes),
    [baseNotes, activeTag],
  )
  const grouped = useMemo(() => groupNotes(filteredNotes), [filteredNotes])
  const searchHits = useMemo(
    () => (hits ? hits.filter((x) => x.path !== MEMORY && !x.path.toLowerCase().startsWith('kanban/')) : null),
    [hits],
  )
  const [naming, setNaming] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const newNote = async () => {
    const name = naming?.trim()
    if (!name) return setNaming(null)
    const path = /\.md$/i.test(name) ? name : `${name}.md`
    const r = await post('/api/brain/note', { scope: sc, path, text: `# ${name.replace(/\.md$/i, '').split('/').at(-1)}\n\n` })
    if (!r.ok) return setErr(r.error ?? 'error')
    setErr(null)
    setNaming(null)
    reload((x) => x + 1)
    setFresh(path)
    setOpen(path)
  }
  const renderNoteRow = (x: Summary) => (
    <button key={x.path} type="button" className="brain-item" data-active={open === x.path || undefined} onClick={() => setOpen(x.path)} title={x.path}>
      <span className="brain-title">{x.title || x.path}{open !== x.path && drafts.has(draftKey(sc, x.path)) && <span className="brain-unsaved" role="img" aria-label={t('preview.unsaved')} title={t('preview.unsaved')} />}</span>
      <span className="brain-meta">
        <span className="brain-time">{relTime(x.mtime, lang, t('brain.now'))}</span>
        {(x.tags ?? []).slice(0, 3).map((tg) => <span key={tg} className="brain-tag">{tg}</span>)}
      </span>
    </button>
  )
  return (
    <div className="body brain" data-testid="brain" data-tab={tab}>
      <header className="brain-bar">
        {/* ponytail: no "all projects" aggregate (notes and graph are per vault); the selector switches between vaults */}
        {guest ? (
          <span className="btn brain-scope" data-testid="brain-scope-chip">
            {t('brain.scope.project', { name: projName ?? sc })}
          </span>
        ) : scope && sc === scope ? (
          <button type="button" className="btn brain-scope" data-testid="brain-scope-chip" title={t('brain.scope.clear')} onClick={() => pick('geral')}>
            {t('brain.scope.project', { name: projName ?? sc })} ×
          </button>
        ) : (
          <SelectMenu
            value={sc}
            options={scopeOptions}
            onChange={pick}
            label={t('brain.scope.label')}
            testid="brain-scope-select"
            className="brain-scope-select"
            width={220}
          />
        )}
        <div className="seg brain-tabs" role="group" aria-label={t('brain.graph.view')}>
          <button type="button" className="seg-opt" aria-pressed={tab === 'notes'} data-testid="brain-tab-notes" onClick={() => setTab('notes')}>{t('brain.graph.notes')}</button>
          <button type="button" className="seg-opt" aria-pressed={tab === 'graph'} data-testid="brain-tab-graph" onClick={() => setTab('graph')}>{t('brain.graph.graph')}</button>
          <button type="button" className="seg-opt" aria-pressed={tab === 'board'} data-testid="brain-tab-board" onClick={() => setTab('board')}>{t('board.title')}</button>
          <button type="button" className="seg-opt" aria-pressed={tab === 'proposals'} data-testid="brain-tab-proposals" onClick={() => setTab('proposals')}>
            {t('brain.proposals')}
            {!!props?.length && <span className="brain-tab-count" data-testid="brain-proposals-count">{props.length}</span>}
          </button>
        </div>
      </header>
      <div className="brain-main">
        {tab !== 'board' && tab !== 'proposals' && (
          <aside className="brain-list">
            <label className="brain-search">
              <SearchIcon size={14} />
              <input value={q} placeholder={t('brain.search')} aria-label={t('brain.search')} onChange={(e) => setQ(e.target.value)} />
            </label>
            {allTags.length > 0 && (
              <SelectMenu
                value={activeTag}
                options={tagOptions}
                onChange={setTag}
                label={t('brain.allTags')}
                testid="brain-tag-filter"
                className="brain-tag-filter"
                width={220}
              />
            )}
            <button type="button" className="brain-item brain-memory" data-active={open === MEMORY || undefined} data-testid="brain-memory" onClick={() => setOpen(MEMORY)}>
              <BrainIcon size={14} /><span>{t('brain.memory')}</span>
            </button>
            <div className="brain-items">
              {searchHits ? (
                searchHits.map((x) => (
                  <button key={x.path} type="button" className="brain-item" data-active={open === x.path || undefined} onClick={() => setOpen(x.path)} title={x.path}>
                    <span className="brain-title">{x.title || x.path}</span>
                    <span className="brain-snip">{String(x.snippet).replace(/\s+/g, ' ')}</span>
                  </button>
                ))
              ) : (
                <>
                  {grouped.root.map(renderNoteRow)}
                  {grouped.folders.map(([folder, items]) => {
                    const isClosed = !!closed[folder]
                    return (
                      <div key={folder} className="brain-group">
                        <button type="button" className="brain-folder" aria-expanded={!isClosed} onClick={() => setClosed((prev) => ({ ...prev, [folder]: !prev[folder] }))}>
                          {isClosed ? <ChevronRightIcon size={12} /> : <ChevronDownIcon size={12} />}
                          <span className="brain-folder-name">{folder}</span>
                          <span className="brain-folder-count">{items.length}</span>
                        </button>
                        {!isClosed && items.map(renderNoteRow)}
                      </div>
                    )
                  })}
                </>
              )}
              {notes && (searchHits ? !searchHits.length : !filteredNotes.length) && (
                <EmptyState
                  compact
                  className="brain-none"
                  icon={searchHits || activeTag ? <SearchIcon size={16} /> : <NoteIcon size={16} />}
                  title={searchHits || activeTag ? t('brain.noHits') : t('brain.empty')}
                  variant={searchHits || activeTag ? 'no-results' : 'first-use'}
                />
              )}
            </div>
            {canWrite && (naming === null ? (
              <button type="button" className="btn brain-new" data-testid="brain-new" onClick={() => setNaming('')}><PlusIcon size={14} />{t('brain.new')}</button>
            ) : (
              <form className="brain-search" onSubmit={(e: FormEvent) => (e.preventDefault(), void once('note', newNote))}>
                <PlusIcon size={14} />
                <input autoFocus value={naming} placeholder={t('brain.newAsk')} aria-label={t('brain.newAsk')} data-testid="brain-name"
                  onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setNaming(null)} onBlur={() => !naming.trim() && setNaming(null)} />
              </form>
            ))}
            {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
          </aside>
        )}
        <section className="brain-note">
          {tab === 'proposals' ? <Proposals key={sc} scope={sc} list={props} canDecide={!guest} onChanged={() => reload((x) => x + 1)} onOpen={(p) => (setOpen(p), setTab('notes'))} />
            : tab === 'board' ? <Board key={sc} scope={sc} /> : tab === 'graph' ? <BrainGraph key={sc} scope={sc} onOpen={(p) => (setOpen(p), setTab('notes'))} />
            : open ? <NoteView key={`${sc}/${open}`} scope={sc} path={open} exists={open !== MEMORY || !!notes?.some((x) => x.path === MEMORY)} edit={canWrite && fresh === open}
              canWrite={canWrite} canDelete={canDelete} onSaved={() => (setFresh(null), reload((x) => x + 1))} onOpen={(p) => setOpen(p || null)} />
            : (
              <div className="brain-empty-wrap">
                <EmptyState
                  icon={<BrainIcon size={20} />}
                  title={t('rail.brain')}
                  hint={t('brain.intro')}
                  variant="first-use"
                />
              </div>
            )}
        </section>
      </div>
    </div>
  )
}

function NoteView({ scope, path, exists, edit, canWrite, canDelete, onSaved, onOpen }: {
  scope: string; path: string; exists: boolean; edit: boolean; canWrite: boolean; canDelete: boolean; onSaved(): void; onOpen(p: string): void
}) {
  const t = useT()
  const [note, setNote] = useState<Note | null | 'missing'>(null)
  // The draft outlives this view (another note, tab, page or a restart); with the version it started from, a save over
  // someone else's change is refused instead of silent.
  const key = draftKey(scope, path)
  const [draft, setText] = useState<string | null>(() => (canWrite ? drafts.get(key)?.text ?? null : null))
  const setDraft = (text: string | null) => {
    setText(text)
    if (text === null || (note !== null && note !== 'missing' && text === note.content)) drafts.delete(key)
    else drafts.set(key, { text, rev: drafts.has(key) ? drafts.get(key)!.rev : note === null || note === 'missing' ? undefined : note.hash })
  }
  const [clash, setClash] = useState<Note | null>(null) // the note as it is saved, when it changed since the draft began
  const [err, setErr] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const liveRef = useRef(true)
  useEffect(() => {
    liveRef.current = true
    return () => {
      liveRef.current = false
      if (savedTimer.current !== null) clearTimeout(savedTimer.current)
    }
  }, [])
  const load = (first = false, follow = false) => getJson<Note>(`/api/brain/note?scope=${enc(scope)}&path=${enc(path)}`).then((r) => {
    if (!liveRef.current) return
    setNote(r.body ?? 'missing')
    if (first && edit && canWrite && r.body) setText((d) => d ?? r.body!.content)
    if (follow && r.body) setText((d) => (d === null ? d : r.body!.content))
  })
  useEffect(() => void (exists ? load(true) : setNote('missing')), [])
  const savedContent = note === null || note === 'missing' ? '' : note.content
  const dirty = draft !== null && draft !== savedContent
  const dirtyNow = useRef(false)
  dirtyNow.current = dirty
  useEffect(() => onBrainChanged((x) => { if (x === scope && !dirtyNow.current) void load(false, true) }), [scope, path])
  const missing = note === 'missing'
  const save = async (over?: string) => {
    if (!canWrite || draft === null || note === null) return
    if (savedTimer.current !== null) {
      clearTimeout(savedTimer.current)
      savedTimer.current = null
    }
    setSaveState('saving')
    const r = await post('/api/brain/note', { scope, path, text: draft, ...(over ? { hash: over } : drafts.has(key) ? { hash: drafts.get(key)!.rev } : note !== 'missing' && { hash: note.hash }) })
    if (!liveRef.current) return
    if (!r.ok) {
      setSaveState('idle')
      const now = r.currentHash ? (await getJson<Note>(`/api/brain/note?scope=${enc(scope)}&path=${enc(path)}`)).body : null
      if (!liveRef.current) return
      setClash(now)
      return setErr(now ? null : r.error ?? 'error')
    }
    setErr(null)
    setClash(null)
    setDraft(null)
    await load()
    if (!liveRef.current) return
    onSaved()
    setSaveState('saved')
    savedTimer.current = setTimeout(() => {
      savedTimer.current = null
      setSaveState('idle')
    }, 2000)
  }
  const doRename = async () => {
    if (!canWrite || renaming === null) return
    const raw = renaming.trim()
    if (!raw) return setRenaming(null)
    const to = /\.md$/i.test(raw) ? raw : `${raw}.md`
    if (to === path) return setRenaming(null)
    const r = await post('/api/brain/rename', { scope, path, to })
    if (!liveRef.current) return
    if (!r.ok) return setErr(r.error ?? 'error')
    const newPath = r.path ?? to
    setErr(null)
    setRenaming(null)
    onSaved()
    onOpen(newPath)
  }
  const remove = async () => {
    if (!canDelete) return
    if (!confirm(t('brain.deleteAsk', { path }))) return
    const r = await post('/api/brain/remove', { scope, path })
    if (r.ok) onSaved(), onOpen('')
  }
  // History: the note's revisions, newest first; a picked one is previewed and can come back (as a new revision).
  const s = useEngineState()
  const agents = s?.agents
  const guest = s?.caller?.guest ?? null
  const [hist, setHist] = useState<Revision[] | null>(null)
  const [peek, setPeek] = useState<{ rev: number; content: string | null /* a version only the owner sees */ } | null>(null)
  const toggleHist = async () => {
    if (hist) return setHist(null), setPeek(null)
    const r = await getJson<{ revisions: Revision[] }>(`/api/brain/revisions?scope=${enc(scope)}&path=${enc(path)}`)
    setHist(r.body?.revisions ?? []) // newest first
  }
  const showRev = async (rev: number) => {
    const r = await getJson<{ content: string }>(`/api/brain/revisions?scope=${enc(scope)}&path=${enc(path)}&rev=${rev}`)
    setPeek(r.body ? { rev, content: r.body.content } : r.status === 403 ? { rev, content: null } : null)
  }
  const restore = async () => {
    if (!canWrite || !peek || note === null || note === 'missing') return
    const r = await post('/api/brain/rollback', { scope, path, rev: peek.rev, hash: note.hash })
    if (!r.ok) return setErr(r.error ?? 'error')
    setHist(null), setPeek(null), setErr(null)
    await load()
    onSaved()
  }
  if (note === null) return null
  const editing = canWrite && (draft !== null || missing)
  const text = draft ?? (missing ? '' : note.content)
  const authorLabel = (a: Revision['author']): string =>
    a.kind === 'agent'
      ? t('brain.byAgent', { id: agents?.find((x) => x.id === a.agentId)?.name ?? a.agentId ?? '?' })
      : a.kind === 'user' && a.name
        ? t('brain.byAgent', { id: a.name })
        : a.kind === 'user' && guest
          ? t('brain.byAgent', { id: guest.owner || t('share.owner') })
          : t(`brain.by.${a.kind}`)
  return (
    <form className="brain-doc" onSubmit={(e) => (e.preventDefault(), void save())} onKeyDown={(e) => {
      if (canWrite && e.key.toLowerCase() === 's' && (e.ctrlKey || e.metaKey)) e.preventDefault(), void save()
      if (e.key === 'Escape' && draft !== null && !dirty) setDraft(null)
    }}>
      <header className="brain-doc-head">
        {renaming !== null && canWrite ? (
          <input className="brain-rename-input" autoFocus value={renaming} aria-label={t('brain.rename')}
            onChange={(e) => setRenaming(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void doRename() }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setRenaming(null) }
            }}
          />
        ) : (
          <span className="brain-path">{path}</span>
        )}
        <span className="rt-gap" />
        {saveState !== 'idle' && (
          <span className="muted brain-save-state" role="status">
            {saveState === 'saving' ? t('brain.saving') : t('brain.saved')}
          </span>
        )}
        {editing ? (
          <>
            <button key="save" className="btn primary" type="submit" data-testid="brain-save" disabled={draft === null || saveState === 'saving'}>{t('brain.save')}</button>
            {!missing && <button className="btn ghost" type="button" onClick={() => setDraft(null)}>{t('common.cancel')}</button>}
          </>
        ) : !missing ? (
          <>
            {canWrite && (
              <button className="btn primary" type="button" data-testid="brain-edit" onClick={() => (setHist(null), setRenaming(null), setClash(null), setDraft(note.content))}>{t('brain.edit')}</button>
            )}
            <Pop className="icon-btn" testid="brain-more" label={t('hdr.menu')} width={200} button={<MoreIcon size={16} />}>
              {(close) => (
                <div className="menu" role="menu" aria-label={t('hdr.menu')}>
                  <button className="menu-item" role="menuitem" type="button" data-testid="brain-history" onClick={() => (close(), void toggleHist())}>
                    {t('brain.history')}
                  </button>
                  {canWrite && path !== MEMORY && (
                    <button className="menu-item" role="menuitem" type="button" data-testid="brain-rename" onClick={() => (close(), setRenaming((v) => (v === null ? path : null)))}>
                      {t('brain.rename')}
                    </button>
                  )}
                  {canDelete && path !== MEMORY && (
                    <>
                      <div className="menu-sep" role="separator" />
                      <button className="menu-item danger" role="menuitem" type="button" data-testid="brain-delete" onClick={() => (close(), void remove())}>
                        {t('common.delete')}
                      </button>
                    </>
                  )}
                  {canWrite && !canDelete && path !== MEMORY && (
                    <>
                      <div className="menu-sep" role="separator" />
                      <p className="muted" style={{ padding: '4px 10px', margin: 0, fontSize: 'var(--text-xs)' }} data-testid="brain-delete-owner-only">
                        {t('brain.ownerDeletes')}
                      </p>
                    </>
                  )}
                </div>
              )}
            </Pop>
          </>
        ) : null}
      </header>
      {path === MEMORY && <p className="muted brain-hint">{t('brain.memoryHint')}</p>}
      {err && (
        <p className="pop-error" role="alert">
          {t(errorKey(err))}
        </p>
      )}
      {clash && editing && <Conflict theirs={clash.content} testids={['brain-theirs', 'brain-overwrite']}
        onTheirs={() => (setClash(null), setDraft(null), void load())} onMine={() => void save(clash.hash)} />}
      {editing ? (
        <textarea className="brain-editor" autoFocus value={text} spellCheck={false} aria-label={path}
          placeholder={path === MEMORY ? t('brain.memoryPh') : ''} onChange={(e) => setDraft(e.target.value)} />
      ) : missing ? (
        <div className="brain-empty-wrap">
          <EmptyState compact icon={<NoteIcon size={16} />} title={t('brain.empty')} variant="first-use" />
        </div>
      ) : hist ? (
        <div className="brain-hist" data-testid="brain-hist">
          <ul className="brain-revs">
            {hist.map((r, i) => (
              <li key={r.rev}>
                <button type="button" className="brain-item" data-active={peek?.rev === r.rev || undefined} disabled={r.hash === null} onClick={() => void showRev(r.rev)}>
                  <span className="brain-title">{new Date(r.createdAt).toLocaleString(undefined, { hour12: clockStyle.hour12 })}{i === 0 && ` · ${t('brain.current')}`}</span>
                  <span className="brain-snip">{t(`brain.act.${r.action}`)} · {authorLabel(r.author)}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="brain-peek">
            {peek?.content === null ? <p className="muted" role="status" data-testid="brain-rev-hidden">{t('error.brain_old_secret')}</p> : peek ? (
              <>
                {canWrite && peek.rev !== hist[0]?.rev && <button className="btn primary" type="button" data-testid="brain-restore" onClick={() => void restore()}>{t('brain.restore')}</button>}
                <div className="brain-read"><Markdown text={peek.content} /></div>
              </>
            ) : <p className="muted">{t('brain.pickRev')}</p>}
          </div>
        </div>
      ) : (
        <MdNotes.Provider value={onOpen}><div className="brain-read"><Markdown text={wikiLinksToMarkdown(note.content, note.links)} /></div></MdNotes.Provider>
      )}
      {!editing && !missing && note.backlinks.length > 0 && (
        <footer className="brain-back">
          <span className="muted">{t('brain.backlinks')}</span>
          {note.backlinks.map((b) => <button key={b.path} type="button" className="btn" onClick={() => onOpen(b.path)}>{b.title || b.path}</button>)}
        </footer>
      )}
    </form>
  )
}
