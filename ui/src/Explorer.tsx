// Project explorer (panel → Arquivos → Projeto): the conversation's project as a tree, one folder fetched when opened, so a
// big repo shows at once. Files this conversation changed are colored. Quick open (Ctrl/Cmd+P) finds any file by name.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { mentionFromTreePath, readOpenDirs, writeOpenDirs } from '../../shared/files/fileTree.js'
import { EmptyState } from './EmptyState.js'
import { enc, getJson } from './engine.js'
import { ext, fileKind } from './FileChip.js'
import { useT } from './i18n.js'
import { AlertIcon, ChevronRightIcon, FileIcon, FolderIcon, RefreshIcon, SearchIcon } from './icons.js'
import './explorer.css'

type Entry = { name: string; dir: boolean }
// Open folders per conversation, kept across tabs, chats and restarts (localStorage, capped).
const openDirs = {
  get: (id: string) => new Set(readOpenDirs(localStorage, id)),
  set: (id: string, dirs: Set<string>) => writeOpenDirs(localStorage, id, [...dirs]),
}

export const PROJECT_SEARCH_EVENT = 'openwizard:project-search'
export const PROJECT_FOLDER_EVENT = 'openwizard:project-folder'
let pendingProjectSearch = false
let pendingFolderFocus: { convId: string; dir: string } | null = null

/** Opens and focuses project content search in the Explorer panel (Mod+Shift+F). */
export function requestProjectSearch(): void {
  pendingProjectSearch = true
  dispatchEvent(new Event(PROJECT_SEARCH_EVENT))
}

export function hasPendingProjectSearch(): boolean {
  return pendingProjectSearch
}

function consumeProjectSearch(): boolean {
  if (!pendingProjectSearch) return false
  pendingProjectSearch = false
  return true
}

/** Requests the Explorer tree to switch to the project view and expand `dir` (empty string = project root). */
export function requestFolderFocus(convId: string, dir: string): void {
  pendingFolderFocus = { convId, dir: dir.replace(/^\/+|\/+$/g, '') }
  dispatchEvent(new Event(PROJECT_FOLDER_EVENT))
}

export function hasPendingFolderFocus(convId: string): boolean {
  return pendingFolderFocus?.convId === convId
}

function consumeFolderFocus(convId: string): string | null {
  if (pendingFolderFocus?.convId !== convId) return null
  const dir = pendingFolderFocus.dir
  pendingFolderFocus = null
  return dir
}

export function ProjectTree({ convId, changed, onOpen, activePath = null }: { convId: string; changed: readonly string[]; onOpen(path: string, line?: number): void; activePath?: string | null }) {
  const t = useT()
  const [dirs, setDirs] = useState<Record<string, Entry[] | 'failed'>>({})
  const [open, setOpen] = useState(() => openDirs.get(convId))
  const [q, setQ] = useState('')
  const [mode, setMode] = useState<'names' | 'text'>('names')
  const findRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const focusSearch = () => {
      if (!consumeProjectSearch()) return
      setMode('text')
      requestAnimationFrame(() => {
        findRef.current?.focus()
        findRef.current?.select()
      })
    }
    focusSearch()
    addEventListener(PROJECT_SEARCH_EVENT, focusSearch)
    return () => {
      removeEventListener(PROJECT_SEARCH_EVENT, focusSearch)
    }
  }, [])
  const load = (dir: string) => getJson<{ entries: Entry[] }>(`/api/conversations/${enc(convId)}/tree?dir=${enc(dir)}`)
    .then((r) => setDirs((d) => ({ ...d, [dir]: r.body?.entries ?? 'failed' })))
  useEffect(() => {
    const kept = openDirs.get(convId)
    setDirs({})
    setOpen(kept)
    void load('')
    for (const d of kept) void load(d)
  }, [convId])
  // Re-list what is shown (root + open folders): the agent may have added or removed files. On demand only, no watcher.
  const refresh = () => {
    void load('')
    for (const d of open) void load(d)
  }
  useEffect(() => {
    const focusFolder = () => {
      const target = consumeFolderFocus(convId)
      if (target === null) return
      setQ('')
      if (!target) return
      const parts = target.split('/').filter(Boolean)
      const chain = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
      setOpen((prev) => {
        const missing = chain.filter((d) => !prev.has(d))
        if (!missing.length) return prev
        const next = new Set([...prev, ...missing])
        openDirs.set(convId, next)
        for (const d of missing) void load(d)
        return next
      })
    }
    focusFolder()
    addEventListener(PROJECT_FOLDER_EVENT, focusFolder)
    return () => {
      removeEventListener(PROJECT_FOLDER_EVENT, focusFolder)
    }
  }, [convId])
  // The file open in the main area: its folders open so it shows (marked) in the tree, and the search clears.
  useEffect(() => {
    if (!activePath) return
    setQ('')
    const parts = activePath.split('/').slice(0, -1)
    const parents = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
    const missing = parents.filter((d) => !open.has(d))
    if (!missing.length) return
    const next = new Set([...open, ...missing])
    openDirs.set(convId, next)
    setOpen(next)
    for (const d of missing) if (dirs[d] === undefined) void load(d)
  }, [activePath])
  const toggle = (dir: string) => {
    const next = new Set(open)
    if (next.has(dir)) next.delete(dir)
    else (next.add(dir), dirs[dir] === undefined && void load(dir))
    openDirs.set(convId, next)
    setOpen(next)
  }
  const touched = new Set(changed)
  const dirTouched = (dir: string) => changed.some((p) => p.startsWith(`${dir}/`))
  const rows = (dir: string, depth: number): React.ReactNode => {
    const list = dirs[dir]
    if (list === undefined) return depth === 0 ? <p className="muted panel-pad">{t('common.loading')}</p> : null
    if (list === 'failed') {
      return depth === 0 ? (
        <EmptyState compact icon={<AlertIcon size={16} />} title={t('panel.loadFailed')} variant="error" onAction={() => void load('')} />
      ) : (
        <p className="muted tree-note" style={{ paddingLeft: 12 + depth * 14 }}>{t('panel.loadFailed')}</p>
      )
    }
    if (!list.length && depth === 0) {
      return <EmptyState compact icon={<FolderIcon size={16} />} title={t('panel.emptyFolder')} variant="first-use" />
    }
    return list.map((e) => {
      const p = dir ? `${dir}/${e.name}` : e.name
      const isOpen = e.dir && open.has(p)
      return (
        <div key={p} role="none">
          <button type="button" className="tree-row" role="treeitem" aria-expanded={e.dir ? isOpen : undefined} title={p}
            data-touched={(e.dir ? dirTouched(p) : touched.has(p)) || undefined} data-active={(!e.dir && p === activePath) || undefined} style={{ paddingLeft: 8 + depth * 14 }}
            draggable onDragStart={(ev) => {
              const m = mentionFromTreePath(p)
              if (m) ev.dataTransfer.setData('text/plain', m), (ev.dataTransfer.effectAllowed = 'copy')
            }}
            onKeyDown={(ev) => {
              if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') ev.preventDefault(), findRef.current?.focus()
            }}
            onClick={() => (e.dir ? toggle(p) : onOpen(p))}>
            <span className="tree-chev">{e.dir && <ChevronRightIcon size={12} />}</span>
            {e.dir ? <FolderIcon size={14} /> : <span className={`tree-file kind-${fileKind(e.name)}`}><FileIcon size={14} /></span>}
            <span className="tree-name">{e.name}</span>
          </button>
          {isOpen && rows(p, depth + 1)}
        </div>
      )
    })
  }
  return (
    <>
      <div className="tree-find">
        <label className="search-box tree-search">
          <SearchIcon size={14} />
          <input ref={findRef} value={q} placeholder={t(mode === 'names' ? 'tree.findNames' : 'tree.findText')} aria-label={t('tree.find')} data-testid="tree-find"
            onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQ('')} />
        </label>
        <div className="tree-modes" role="group" aria-label={t('tree.find')}>
          <button type="button" className="tree-mode" aria-pressed={mode === 'names'} onClick={() => setMode('names')}>{t('tree.names')}</button>
          <button type="button" className="tree-mode" aria-pressed={mode === 'text'} data-testid="tree-mode-text" onClick={() => setMode('text')}>{t('tree.text')}</button>
          <button type="button" className="icon-btn" aria-label={t('tree.refresh')} title={t('tree.refresh')} data-testid="tree-refresh" onClick={refresh}><RefreshIcon size={14} /></button>
        </div>
      </div>
      {q.trim() ? <Found convId={convId} q={q.trim()} mode={mode} onOpen={onOpen} /> : <div className="tree" role="tree" data-testid="project-tree">{rows('', 0)}</div>}
    </>
  )
}

/** The tree's search: file names (letters in order) or lines holding the text, each opening the file. */
function Found({ convId, q, mode, onOpen }: { convId: string; q: string; mode: 'names' | 'text'; onOpen(path: string, line?: number): void }) {
  const t = useT()
  const [names, setNames] = useState<{ files: string[]; cut: boolean } | null>(null)
  const [hits, setHits] = useState<{ list: { path: string; line: number; text: string }[]; cut: boolean } | null>(null)
  useEffect(() => {
    let live = true
    const left = new AbortController() // the engine stops a search nobody waits for
    const id = setTimeout(() => {
      if (mode === 'names') void getJson<{ files: string[]; cut?: boolean }>(`/api/conversations/${enc(convId)}/quickopen?q=${enc(q)}`, left.signal)
        .then((r) => live && setNames({ files: r.body?.files ?? [], cut: !!r.body?.cut }))
      else void getJson<{ hits: { path: string; line: number; text: string }[]; cut?: boolean }>(`/api/conversations/${enc(convId)}/grep?q=${enc(q)}`, left.signal)
        .then((r) => live && setHits({ list: r.body?.hits ?? [], cut: !!r.body?.cut }))
    }, 150)
    return () => (live = false, clearTimeout(id), left.abort())
  }, [q, mode, convId])
  if (mode === 'names') return (
    <div className="tree" data-testid="tree-found">
      {names?.files.map((p) => (
        <button key={p} type="button" className="tree-row" title={p} onClick={() => onOpen(p)}>
          <span className={`tree-ext kind-${fileKind(p)}`}>{ext(p).slice(0, 3) || '·'}</span>
          <span className="tree-name">{p.slice(p.lastIndexOf('/') + 1)}</span>
          {p.includes('/') && <span className="tree-dir">{p.slice(0, p.lastIndexOf('/'))}</span>}
        </button>
      ))}
      {names?.cut && <p className="muted tree-cut" data-testid="tree-cut">{t('qo.partial')}</p>}
      {names && !names.files.length && <EmptyState compact icon={<SearchIcon size={16} />} title={t('qo.none')} variant="no-results" />}
    </div>
  )
  const byFile = new Map<string, { path: string; line: number; text: string }[]>()
  for (const h of hits?.list ?? []) byFile.set(h.path, [...(byFile.get(h.path) ?? []), h])
  return (
    <div className="tree" data-testid="tree-found">
      {[...byFile].map(([p, list]) => (
        <div key={p} className="tree-hitfile">
          <button type="button" className="tree-row" title={p} onClick={() => onOpen(p)}>
            <span className={`tree-ext kind-${fileKind(p)}`}>{ext(p).slice(0, 3) || '·'}</span>
            <span className="tree-name">{p}</span>
            <span className="tree-count">{list.length}</span>
          </button>
          {list.slice(0, 5).map((h) => (
            <button key={h.line} type="button" className="tree-hit" onClick={() => onOpen(p, h.line)}>
              <span className="tree-line">{h.line}</span>
              <span className="tree-text">{h.text}</span>
            </button>
          ))}
        </div>
      ))}
      {hits?.cut && <p className="muted tree-cut" data-testid="tree-cut">{t('qo.partial')}</p>}
      {hits && !hits.list.length && <EmptyState compact icon={<SearchIcon size={16} />} title={t(q.length < 2 ? 'tree.short' : 'qo.none')} variant="no-results" />}
    </div>
  )
}

/** Ctrl/Cmd+P: a name filter over the project's files (letters in order); Enter opens the file in the panel. */
export function QuickOpen({ convId, onPick, onClose }: { convId: string; onPick(path: string): void; onClose(): void }) {
  const t = useT()
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<string[]>([])
  const [cut, setCut] = useState(false)
  const [i, setI] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  useEffect(() => {
    let live = true
    const left = new AbortController()
    const id = setTimeout(() => void getJson<{ files: string[]; cut?: boolean }>(`/api/conversations/${enc(convId)}/quickopen?q=${enc(q)}`, left.signal)
      .then((r) => live && (setHits(r.body?.files ?? []), setCut(!!r.body?.cut), setI(0))), q ? 60 : 0)
    return () => (live = false, clearTimeout(id), left.abort())
  }, [q, convId])
  useEffect(() => list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }), [i])
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') e.preventDefault(), setI((n) => (n + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % Math.max(1, hits.length))
    else if (e.key === 'Enter' && hits[i]) e.preventDefault(), onPick(hits[i]!)
    else if (e.key === 'Escape') e.preventDefault(), onClose()
  }
  return (
    <div className="qo-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="qo card" role="dialog" aria-label={t('qo.title')} data-testid="quick-open">
        <label className="qo-input">
          <SearchIcon size={14} />
          <input autoFocus value={q} placeholder={t('qo.placeholder')} aria-label={t('qo.placeholder')} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} />
        </label>
        <ul className="qo-list" role="listbox" ref={list}>
          {hits.map((p, n) => {
            const cut = p.lastIndexOf('/')
            return (
              <li key={p} role="option" aria-selected={n === i} onMouseDown={(e) => (e.preventDefault(), onPick(p))} onMouseEnter={() => setI(n)}>
                <span className={`tree-ext kind-${fileKind(p)}`}>{ext(p).slice(0, 3) || '·'}</span>
                <span className="qo-name">{p.slice(cut + 1)}</span>
                {cut > 0 && <span className="qo-dir">{p.slice(0, cut)}</span>}
              </li>
            )
          })}
          {!hits.length && <li className="qo-none muted">{t('qo.none')}</li>}
        </ul>
        {cut && q && <p className="muted qo-cut" data-testid="qo-cut">{t('qo.partial')}</p>}
      </div>
    </div>
  )
}
