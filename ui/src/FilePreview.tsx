// A file in the conversation folder: numbered lines, wrap, Markdown view for .md, line comments; `editable` makes it the
// editor (dirty dot, Ctrl/Cmd+S saves through the engine, a conflict when the disk changed since it was opened, undo).
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent } from 'react'
import type { Row } from '../../shared/chat/diff.js'
import type { DraftComment } from '../../shared/chat/drafts.js'
import { filePreviewKind } from '../../shared/chat/openTarget.js'
import type { Key } from '../../shared/i18n/index.js'
import { zoomAt, type ZoomView } from '../../shared/imageZoom.js'
import type { FileView } from '../../shared/views.js'
import { Lines, type CardState } from './Diff.js'
import { api, enc, postJson } from './engine.js'
import { useT } from './i18n.js'
import { BackIcon, CopyIcon } from './icons.js'
import { Markdown, MdTargetCtx } from './Markdown.js'
import type { EditorHandle } from './monaco.js'
import { copyText, reloadConversation, toast, useConvMeta } from './store.js'
import { keptTexts } from './unsaved.js'
import { reportFileView } from './workspaceSync.js'

// Word, Excel and PowerPoint: production's viewer, loaded only when such a file opens.
const OfficeViewer = lazy(() => import('./office/OfficeViewer.js'))

type P = { convId: string; path: string; wrap: boolean; onWrap(): void; onBack(): void; canComment: boolean
  cards: ReadonlyMap<string, CardState>; onComment(c: DraftComment): void; editable?: boolean
  line?: number; lineSeq?: number; openSeq?: number; outside?: boolean; root?: boolean; turnId?: string; onOpenFolder?(dir: string): void }

/** The engine's refusal (body.error or the status) -> the line to show. */
const why = (status: number, code: string | undefined): Key =>
  code === 'binary' || status === 415 ? 'diff.binary' : code === 'too_big' || code === 'too_large' || status === 413 ? 'preview.tooBig'
    : code === 'missing' || code === 'not_found' || status === 404 ? 'preview.missing' : code === 'secret' ? 'preview.secret' : 'preview.failed'

/**
 * Unsaved text per conversation and file, with the disk version it started from: switching panel tabs, the Markdown view,
 * closing the tab or the app unmounts the editor, and the typing must still be there when it comes back.
 */
const unsaved = keptTexts('file')

type Edit = { handle: MutableRefObject<EditorHandle | null>; rev: MutableRefObject<string>; onDirty(d: boolean): void; onSave(): void }

/** Monaco, loaded on first use: read-only, or the editor when `edit`. */
function CodeView({ convId, path, draftKey, text, wrap, edit, line, lineSeq }: { convId: string; path: string; draftKey: string; text: string; wrap: boolean; edit?: Edit; line?: number; lineSeq?: number }) {
  const el = useRef<HTMLDivElement>(null)
  const view = useRef<EditorHandle | null>(null)
  const wrapNow = useRef(wrap)
  wrapNow.current = wrap
  const editNow = useRef(edit)
  editNow.current = edit
  const textNow = useRef(text) // a save updates it without remounting (cursor and undo stay); a reload remounts the view
  textNow.current = text
  const lineNow = useRef(line)
  lineNow.current = line
  useEffect(() => {
    let live = true
    const key = draftKey
    let timer: ReturnType<typeof setTimeout> | undefined
    const keep = () => {
      clearTimeout(timer)
      timer = undefined
      const v = view.current
      const e = editNow.current
      if (!v || !e) return
      if (v.dirty()) unsaved.set(key, { text: v.value().text, rev: e.rev.current })
      else unsaved.delete(key)
    }
    const hooks = editNow.current && { onDirty: (d: boolean) => editNow.current?.onDirty(d), onSave: () => editNow.current?.onSave(), onChange: () => void (timer ??= setTimeout(keep, 500)) }
    const leave = () => (keep(), unsaved.flush())
    addEventListener('pagehide', leave)
    void import('./monaco.js').then((m) => {
      if (!live || !el.current) return
      const text = textNow.current
      const v = m.mountViewer(el.current, path, text, wrapNow.current, (vp) => reportFileView(convId, { path, ...vp }), hooks)
      view.current = v
      if (hooks && editNow.current) {
        editNow.current.handle.current = v
        const draft = unsaved.get(key)
        if (draft && draft.text !== text) v.restore(draft.text)
        else if (draft) unsaved.delete(key), editNow.current.onDirty(false) // the disk already has it
      }
      if (lineNow.current) v.revealLine(lineNow.current)
    })
    return () => {
      live = false
      removeEventListener('pagehide', leave)
      keep()
      const v = view.current
      const e = editNow.current
      if (v && e?.handle.current === v) e.handle.current = null
      v?.dispose()
      view.current = null
      reportFileView(convId, null)
    }
  }, [convId, path, draftKey])
  useEffect(() => {
    view.current?.wrap(wrap)
  }, [wrap])
  useEffect(() => {
    if (line) view.current?.revealLine(line)
  }, [line, lineSeq])
  return <div className="fp-code" data-testid="fp-code" data-editable={edit ? '' : undefined} ref={el} />
}

export function ZoomImage({ src, alt }: { src: string; alt: string }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const view = useRef<ZoomView>({ s: 1, x: 0, y: 0 })
  const drag = useRef<{ id: number; x: number; y: number } | null>(null)

  const apply = () => {
    const box = boxRef.current
    const img = imgRef.current
    if (!box || !img) return
    const { s, x, y } = view.current
    img.style.transform = `translate(${x}px, ${y}px) scale(${s})`
    box.dataset.zoom = s.toFixed(2)
    box.classList.toggle('fp-zoomed', s !== 1)
  }

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const onWheel = (e: WheelEvent) => {
      const img = imgRef.current
      if (!img) return
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const r = img.getBoundingClientRect()
        const { x, y } = view.current
        view.current = zoomAt(view.current, Math.exp(-e.deltaY * 0.002), e.clientX - r.left + x, e.clientY - r.top + y)
        apply()
      } else if (view.current.s !== 1) {
        e.preventDefault()
        view.current = { ...view.current, x: view.current.x - e.deltaX, y: view.current.y - e.deltaY }
        apply()
      }
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => box.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || view.current.s === 1) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY }
  }

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    view.current = { ...view.current, x: view.current.x + e.clientX - d.x, y: view.current.y + e.clientY - d.y }
    d.x = e.clientX
    d.y = e.clientY
    apply()
  }

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  return (
    <div
      ref={boxRef}
      className="fp-media"
      data-testid="fp-image"
      data-zoom="1.00"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <img ref={imgRef} src={src} alt={alt} draggable={false} />
    </div>
  )
}

export function FilePreview(p: P) {
  const t = useT()
  const viewKey = `${p.convId}\0${p.path}${p.root ? '\0root' : ''}`
  const kind = filePreviewKind(p.path)
  const isMd = kind === 'markdown'
  const isOffice = kind === 'docx' || kind === 'xlsx' || kind === 'pptx'
  const isMedia = kind === 'image' || kind === 'pdf' || kind === 'video' || isOffice
  const [file, setFile] = useState<FileView | Key | null>(null)
  // Unsaved text: one per file. The tree and a chat link name the same file, except in a project inside a bigger repository.
  const keyOf = (f: FileView | Key | null) => `${p.convId}\0${p.path}${f && typeof f !== 'string' && f.base ? '\0root' : ''}`
  const key = keyOf(file)
  const [mediaUrl, setMediaUrl] = useState<string | null>(null)
  const [mediaErr, setMediaErr] = useState<Key | null>(null)
  const [md, setMd] = useState(() => isMd && !p.line)
  const [mdText, setMdText] = useState<string | null>(null)
  const [loads, setLoads] = useState(0)
  const [gen, setGen] = useState(0) // a new view of the file: only when what is on disk is not what is shown
  const shown = useRef<{ id: string; rev: string } | null>(null)
  const objUrl = useRef<string | null>(null)
  const [dirty, setDirty] = useState(() => unsaved.has(key))
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const handle = useRef<EditorHandle | null>(null)
  const rev = useRef('')
  const busy = useRef(false)
  const onOpenFolderRef = useRef(p.onOpenFolder)
  onOpenFolderRef.current = p.onOpenFolder

  const conv = useConvMeta(p.convId)
  const turnSig = Object.values(conv?.turns ?? {}).map((x) => `${x.id}:${x.state}:${x.cp?.state ?? ''}:${x.cp?.files ?? 0}`).join('|')
  const prevTurnSig = useRef(turnSig)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty

  // Re-read when a turn finishes or touches files, so a file created/updated after the tab opened loads immediately.
  useEffect(() => {
    if (prevTurnSig.current === turnSig) return
    prevTurnSig.current = turnSig
    if (!dirtyRef.current) setLoads((n) => n + 1)
  }, [turnSig])

  // Re-read when the window regains focus (zero idle CPU: event-driven, skipped when there are unsaved edits).
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === 'visible' && !dirtyRef.current) setLoads((n) => n + 1)
    }
    addEventListener('focus', onFocus)
    return () => {
      removeEventListener('focus', onFocus)
    }
  }, [])

  useEffect(() => {
    setMd(isMd && !p.line)
    setMdText(null)
  }, [viewKey, isMd])

  useEffect(() => {
    if (p.line && isMd) setMd(false)
  }, [p.line, p.lineSeq, isMd])

  useEffect(() => {
    let live = true
    // Read again in the background (focus, end of a turn): the view stays, with its scroll, zoom and focus, unless the file changed.
    const id = [viewKey, p.openSeq, p.outside, p.turnId].join('\0')
    const had = shown.current?.id === id ? shown.current.rev : null
    if (had === null) {
      shown.current = null
      setFile(null)
      setMediaUrl(null)
      setMediaErr(null)
      setConflict(false)
      setDirty(unsaved.has(keyOf(null)))
    }
    const q = `path=${enc(p.path)}${p.outside ? '&outside=1' : ''}${!p.outside && p.root ? '&base=root' : ''}${!p.outside && p.turnId ? `&turn=${enc(p.turnId)}` : ''}`
    void (async () => {
      try {
        if (isMedia) {
          const r = await api(`/api/conversations/${enc(p.convId)}/file/raw?${q}`, had ? { headers: { 'if-none-match': had } } : {})
          if (!live || r.status === 304) return
          if (!r.ok) {
            const body = (await r.json().catch(() => null)) as { error?: string } | null
            if (live) setMediaErr(why(r.status, body?.error)), (shown.current = null)
            return
          }
          const blob = await r.blob()
          if (!live) return
          if (objUrl.current) URL.revokeObjectURL(objUrl.current)
          objUrl.current = URL.createObjectURL(blob)
          shown.current = { id, rev: r.headers.get('etag') ?? '' }
          setMediaErr(null)
          setMediaUrl(objUrl.current)
          return
        }
        const r = await api(`/api/conversations/${enc(p.convId)}/file?${q}`)
        const body = (await r.json().catch(() => null)) as (FileView & { error?: string }) | null
        if (!live || (had !== null && dirtyRef.current)) return // typing began meanwhile: the save's own check decides
        if (r.ok && body && had === `${body.rev}/${!!body.deleted}`) return
        shown.current = r.ok && body ? { id, rev: `${body.rev}/${!!body.deleted}` } : null
        setGen((n) => n + 1)
        if (r.ok && body?.kind === 'dir') {
          if (!body.outside && onOpenFolderRef.current) {
            onOpenFolderRef.current(body.path)
            return
          }
          setFile('preview.missing')
          return
        }
        if (r.ok && body) {
          const kept = unsaved.get(keyOf(body))
          rev.current = kept?.rev ?? body.rev // a kept draft saves against the version it started from
          setDirty(!!kept)
        }
        setFile(r.ok && body ? body : why(r.status, body?.error))
      } catch {
        if (!live || had !== null) return
        if (isMedia) setMediaErr('preview.failed')
        else setFile('preview.failed')
      }
    })()
    return () => {
      live = false
    }
  }, [viewKey, loads, p.openSeq, isMedia, p.outside, p.turnId])
  useEffect(() => () => { if (objUrl.current) URL.revokeObjectURL(objUrl.current) }, [])
  const rows = useMemo<Row[]>(() => {
    if (!file || typeof file === 'string') return []
    const lines = file.text.split('\n')
    if (lines.length > 1 && lines.at(-1) === '') lines.pop()
    return lines.map((l, i) => ({ t: 'line', line: { k: ' ', a: i + 1, b: i + 1, text: l.endsWith('\r') ? l.slice(0, -1) : l } }))
  }, [file])
  const copy = () => copyText(p.path, 'common.pathCopied')
  const isOutside = !!p.outside || (!!file && typeof file !== 'string' && !!file.outside)
  const isDeleted = !!file && typeof file !== 'string' && !!file.deleted
  const notUtf8 = !!file && typeof file !== 'string' && file.encoding === 'other'
  const editable = !!p.editable && !p.canComment && !isOutside && !isDeleted && !isMedia && !notUtf8
  const restore = async () => {
    if (!isDeleted || restoring || !file || typeof file === 'string') return
    setRestoring(true)
    const tid = file.fromTurnId ?? p.turnId
    const r = await postJson<{ ok?: boolean; rev?: string }>(`/api/conversations/${enc(p.convId)}/file/restore`, {
      path: p.path,
      ...(tid ? { turnId: tid } : {}),
      ...(p.root ? { base: 'root' } : {}),
    })
    setRestoring(false)
    if (r.status === 200) {
      toast({ key: 'preview.restored' })
      setLoads((n) => n + 1)
      reloadConversation(p.convId)
    } else {
      if (r.status === 409) setLoads((n) => n + 1)
      toast({ key: 'preview.restoreFailed' })
    }
  }
  /** The text the person has now: the open editor's, else a kept draft (the Markdown view), else the disk's. */
  const current = () => handle.current?.value().text ?? unsaved.get(key)?.text ?? (file && typeof file !== 'string' ? file.text : '')
  const save = async (force = false) => {
    if (!editable || busy.current || !file || typeof file === 'string' || (!dirty && !force)) return
    const h = handle.current
    const now = h?.value() ?? null
    const text = now?.text ?? unsaved.get(key)?.text
    if (text === undefined) return // nothing typed
    busy.current = true
    setSaving(true)
    const r = await postJson<{ rev: string }>(`/api/conversations/${enc(p.convId)}/file`, { path: p.path, text, rev: rev.current, ...(p.root && { base: 'root' }), ...(force && { force: true }) })
    busy.current = false
    setSaving(false)
    if (r.status === 200 && r.body) {
      const saved = r.body.rev
      rev.current = saved
      if (shown.current) shown.current.rev = `${saved}/false`
      setFile((f) => (f && typeof f !== 'string' ? { ...f, text, rev: saved } : f)) // the disk's text now (Markdown view, line count)
      unsaved.delete(key)
      setConflict(false)
      if (h && now && handle.current === h) h.saved(now.v) // still dirty if the person typed on while it saved
      else setDirty(false)
    } else if (r.status === 409) setConflict(true)
    else toast({ key: r.code === 'not_utf8' ? 'preview.notUtf8' : r.code === 'too_big' ? 'preview.tooBig' : r.code === 'missing' ? 'preview.missing' : 'preview.saveFailed' })
  }
  /** "Recarregar": the disk's text replaces what was typed. */
  const reload = () => {
    const h = handle.current
    if (h) h.saved(h.value().v) // clean: unmounting it keeps no draft
    unsaved.delete(key)
    shown.current = null
    setLoads((n) => n + 1)
  }
  const edit: Edit | undefined = editable ? { handle, rev, onDirty: setDirty, onSave: () => void save() } : undefined
  const showMd = (on: boolean) => {
    if (on) setMdText(current())
    setMd(on)
  }
  return (
    <div className="fp" data-testid="file-preview" data-wrap={p.wrap || undefined} data-dirty={dirty || undefined} role="region" aria-label={t('preview.label', { path: p.path })}
      onKeyDown={editable ? (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 's') return
        e.preventDefault()
        void save()
      } : undefined}>
      <div className="fp-head">
        <button type="button" className="icon-btn" aria-label={t('preview.back')} title={t('preview.back')} onClick={p.onBack}><BackIcon size={16} /></button>
        <span className="fp-path" title={p.path}>{p.path}</span>
        {dirty && <span className="fp-dirty" data-testid="fp-dirty" role="img" aria-label={t('preview.unsaved')} title={t('preview.unsaved')} />}
        <button type="button" className="icon-btn" aria-label={t('panel.copyPath')} title={t('panel.copyPath')} onClick={copy}><CopyIcon size={14} /></button>
        <span className="dv-gap" />
        {isMd && (
          <span className="dv-seg" role="group">
            <button type="button" className="tab" aria-pressed={md} data-testid="fp-md" onClick={() => showMd(true)}>{t('preview.markdown')}</button>
            <button type="button" className="tab" aria-pressed={!md} data-testid="fp-text" onClick={() => showMd(false)}>{t('preview.text')}</button>
          </span>
        )}
        {!isMedia && <button type="button" className="fp-toggle" aria-pressed={p.wrap} onClick={p.onWrap}>{t('diff.wrap')}</button>}
        {editable && (
          <button type="button" className="btn primary fp-save" data-testid="fp-save" disabled={!dirty || saving}
            title={t('preview.saveKey', { key: /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl' })} onClick={() => void save()}>
            {t(saving ? 'preview.saving' : 'preview.save')}
          </button>
        )}
      </div>
      {isOutside && (
        <p className="fp-outside" role="note" data-testid="fp-outside-notice">
          {t('preview.readOnlyOutside')}
        </p>
      )}
      {notUtf8 && !isDeleted && <p className="fp-outside" role="note" data-testid="fp-not-utf8">{t('preview.notUtf8')}</p>}
      {isDeleted && (
        <div className="fp-deleted" role="note" data-testid="fp-deleted-notice">
          <span>{t('preview.deletedNotice')}</span>
          <button type="button" className="btn fp-restore" data-testid="fp-restore" disabled={restoring} onClick={() => void restore()}>
            {t(restoring ? 'preview.restoring' : 'preview.restore')}
          </button>
        </div>
      )}
      {conflict && (
        <p className="fp-conflict" role="alert" data-testid="fp-conflict">
          <span>{t('preview.conflict')}</span>
          <button type="button" className="link-btn" data-testid="fp-reload" onClick={reload}>{t('preview.reload')}</button>
          <span aria-hidden="true">·</span>
          <button type="button" className="link-btn" data-testid="fp-overwrite" onClick={() => void save(true)}>{t('preview.overwrite')}</button>
        </p>
      )}
      {isMedia ? (
        mediaErr ? <p className="dv-state" role="status">{t(mediaErr)}</p>
          : !mediaUrl ? <p className="dv-state" role="status">{t('common.loading')}</p>
            : kind === 'image' ? <ZoomImage key={mediaUrl} src={mediaUrl} alt={p.path} />
              : isOffice ? <Suspense fallback={<p className="dv-state" role="status">{t('common.loading')}</p>}><OfficeViewer key={mediaUrl} src={mediaUrl} name={p.path} kind={kind} /></Suspense>
              : kind === 'video' ? <div className="fp-media fp-video" data-testid="fp-video"><video controls playsInline preload="metadata" src={mediaUrl} /></div>
                : <div className="fp-media fp-pdf" data-testid="fp-pdf"><iframe src={mediaUrl} title={p.path} /></div>
      ) : file === null ? <p className="dv-state" role="status">{t('common.loading')}</p>
        : typeof file === 'string' ? <p className="dv-state" role="status">{t(file)}</p>
          : md && isMd ? <div className="fp-md"><MdTargetCtx.Provider value={{ convId: p.convId }}><Markdown text={mdText ?? unsaved.get(key)?.text ?? file.text} /></MdTargetCtx.Provider></div>
            : (
              p.canComment ? (
                <div className="fb-body">
                  <Lines convId={p.convId} path={p.path} rows={rows} split={false} diff={false} canComment={p.canComment} cards={p.cards} onComment={p.onComment} />
                </div>
              ) : <CodeView key={gen} convId={p.convId} path={p.path} draftKey={key} text={file.text} wrap={p.wrap} edit={edit} line={p.line} lineSeq={p.lineSeq} />
            )}
      {!isMedia && file && typeof file !== 'string' && (
        <footer className="fp-foot">
          <span className="fp-foot-ext">{p.path.includes('.') ? p.path.split('.').pop()!.toUpperCase() : 'TEXT'}</span>
          <span className="fp-foot-lines">{rows.length}</span>
        </footer>
      )}
    </div>
  )
}
