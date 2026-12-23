// Panel → Navegador: a page beside the conversation (the app being built, docs). Desktop: an Electron <webview> in its own
// sandboxed session (main.cjs guards it); browser build: an iframe (sites that forbid framing show their own refusal).
// Dev servers on this machine are offered; local dev servers reload when a turn of this conversation ends unless the agent drove the tab.
// Bar: back, forward, reload/stop, address with the site's icon, open in the system browser, capture, and a menu (find,
// hard reload, DevTools, device toolbar, appearance, zoom, profile, clear cookies/cache). Empty tab: recent pages and servers.
import { createElement, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { isPrivateNetworkHost } from '../../shared/routineNotify.js'
import type { ConversationEntry } from '../../shared/views.js'
import {
  addressTarget, browserPartition, createHistoryRecorder, INCOGNITO_PROFILE, loadErrorKind, parseProfiles, searchTemplate, stepZoom, validViewport, VIEWPORTS, ZOOM_STEPS,
  type HistoryRecorder,
} from '../../shared/browserPrefs.js'
import { Pop } from './App.js'
import { EmptyState } from './EmptyState.js'
import { interruptBrowserTab, pauseBrowserTab, registerBrowserTab, resumeBrowserTab, stopBrowserTab } from './browserControl.js'
import { forgetBrowserHistory, recordBrowserHistory, useBrowserHistory } from './browserHistory.js'
import { getJson } from './engine.js'
import { useT } from './i18n.js'
import { BackIcon, CaptureIcon, CheckIcon, ChevronDownIcon, CodeIcon, ExternalLinkIcon, GlobeIcon, LinkIcon, LockIcon, MoreIcon, PlusIcon, RefreshIcon, RotateCcwIcon, XIcon } from './icons.js'
import { useExtra, useSetting } from './settingsStore.js'
import { toast } from './store.js'
import './browser.css'

type FindResult = { activeMatchOrdinal: number; matches: number }
type ViewState = {
  field: string
  back: boolean
  fwd: boolean
  loading: boolean
  icon: string
  fail: { url: string; desc: string } | null
}
type View = HTMLElement & { src: string; reload(): void; reloadIgnoringCache(): void; stop(): void; goBack(): void; goForward(): void; canGoBack(): boolean
  canGoForward(): boolean; getURL(): string; openDevTools(): void; setZoomFactor(f: number): void; getWebContentsId(): number
  findInPage(text: string, o?: { forward?: boolean; findNext?: boolean }): number; stopFindInPage(a: 'clearSelection'): void }
// The real desktop window turns the webview tag on (main.cjs); anywhere else (browser build, test windows, someone else's
// machine opened from a share) an iframe.
const desktop = typeof window !== 'undefined' && !!window.desktop?.browserCdp && !!customElements.get('webview')
const SCHEMES = ['system', 'light', 'dark'] as const
const PRESETS = Object.keys(VIEWPORTS)
const ZOOM_SHOW_MS = 1500
const FAVICON_CACHE_MAX = 64

let portsCache: number[] | null = null
let portsPending: Promise<number[]> | null = null
function fetchPortsOnce(): Promise<number[]> {
  if (portsCache !== null) return Promise.resolve(portsCache)
  portsPending ??= getJson<{ ports: number[] }>('/api/ports')
    .then((r) => (portsCache = r.body?.ports ?? []))
    .catch(() => ((portsPending = null), []))
  return portsPending
}

const faviconCache = new Map<string, string>()
function cacheFavicon(url: string, dataUrl: string): void {
  if (faviconCache.size >= FAVICON_CACHE_MAX) {
    const first = faviconCache.keys().next().value
    if (first !== undefined) faviconCache.delete(first)
  }
  faviconCache.set(url, dataUrl)
}

const hostOf = (url: string) => { try { return new URL(url).host } catch { return url } }
const labelOf = (url: string) => { try { const u = new URL(url); return `${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}${u.hash}` } catch { return url } }

/**
 * `url0` is the page this tab had; `onUrl`, `onTitle` and `onIcon` update the panel tab; `hidden` keeps the webview alive off-view at full size.
 * `onNewTab` opens another browser tab after this one ("+", Ctrl+T, a link that opens a new window); `onCloseTab` is Ctrl+W.
 */
export function Browser({ entry, tabId, url0 = '', hidden = false, onUrl, onTitle, onIcon, onNewTab, onCloseTab }: { entry: ConversationEntry; tabId?: string; url0?: string
  hidden?: boolean; onUrl?(u: string): void; onTitle?(title: string): void; onIcon?(icon: string): void; onNewTab?(url?: string, background?: boolean): void; onCloseTab?(): void }) {
  const t = useT()
  const defaultProfile = String(useSetting('browserDefaultProfileId'))
  const template = searchTemplate(String(useSetting('browserSearchEngine')), String(useSetting('browserCustomSearchUrl')))
  const zoomSetting = Number(useSetting('browserDefaultZoomFactor')), schemeSetting = String(useSetting('browserDefaultAppearance'))
  const viewportSetting = String(useSetting('browserDefaultViewport'))
  const profiles = useExtra('browserProfiles', parseProfiles)
  const project = entry.projectId ?? entry.cwd
  const recent = useBrowserHistory(project).slice(0, 8)
  // A tab starts from the Navegador settings; what is changed here stays with the tab.
  const [profile, setProfile] = useState(defaultProfile)
  const [zoom, setZoom] = useState(zoomSetting)
  const [scheme, setScheme] = useState(schemeSetting)
  const preset = VIEWPORTS[viewportSetting]
  const [vp, setVp] = useState<{ w: number; h: number } | null>(preset ?? null)
  const [device, setDevice] = useState(!!preset)
  const [ratio, setRatio] = useState<number | null>(null)
  useEffect(() => { setProfile(defaultProfile) }, [defaultProfile])
  useEffect(() => { setZoom(zoomSetting) }, [zoomSetting])
  useEffect(() => { setScheme(schemeSetting) }, [schemeSetting])
  useEffect(() => { setVp(preset ?? null); setDevice(!!preset); setRatio(null) }, [viewportSetting])
  const partition = browserPartition(profile)
  const [url, setUrl] = useState(url0)
  const [vs, setVs] = useState<ViewState>(() => ({ field: url0, back: false, fwd: false, loading: false, icon: '', fail: null }))
  // A page opened for this tab while it was empty (the agent looked at one, a dev server appeared).
  useEffect(() => {
    if (url0 && !url) {
      setUrl(url0)
      setVs((s) => (s.field === url0 ? s : { ...s, field: url0 }))
    }
  }, [url0])
  const [ports, setPorts] = useState<number[] | null>(() => portsCache)
  const [auto, setAuto] = useState(true)
  const [details, setDetails] = useState(false)
  const [find, setFind] = useState<{ q: string; res: FindResult | null; focus: number } | null>(null)
  const [zoomShown, setZoomShown] = useState(false)
  const [agentControlling, setAgentControlling] = useState(false)
  const [agentPaused, setAgentPaused] = useState(false)
  const [agentLabel, setAgentLabel] = useState('')
  const view = useRef<View | null>(null)
  const frame = useRef<HTMLIFrameElement | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const appliedZoom = useRef(1)
  const emulatedScheme = useRef(false)
  const faviconReq = useRef(0)
  const agentDrove = useRef(false)
  const recorder = useRef<HistoryRecorder | null>(null)
  recorder.current ??= createHistoryRecorder((p, u, title) => recordBrowserHistory(p, u, title))
  useEffect(() => () => { recorder.current?.flush() }, [])
  const look = useRef({ zoom, scheme, project, onUrl, onTitle, onIcon, onNewTab, onCloseTab })
  look.current = { zoom, scheme, project, onUrl, onTitle, onIcon, onNewTab, onCloseTab }
  // The page itself had focus (keys never reach this document then) or asked for a new window: the shell tells which page.
  useEffect(() => {
    const off = window.desktop?.onBrowserTab?.((id, what, u) => {
      let mine = false
      try { mine = view.current?.getWebContentsId() === id } catch {}
      if (!mine) return
      if (what === 'close') look.current.onCloseTab?.()
      else look.current.onNewTab?.(u || undefined, what === 'open-bg')
    })
    return () => { off?.() }
  }, [])
  useEffect(() => {
    if (portsCache !== null) return
    let live = true
    void fetchPortsOnce().then((list) => { if (live) setPorts(list) })
    return () => { live = false }
  }, [])
  const go = (u: string) => {
    setUrl(u)
    setVs((s) => ({ ...s, field: u, fail: null }))
    onUrl?.(u)
  }
  const controlRef = useRef({ url, go })
  controlRef.current = { url, go }
  useEffect(() => {
    if (!tabId) return
    const off = registerBrowserTab(entry.id, tabId, {
      getWebContentsId() {
        try {
          return view.current ? view.current.getWebContentsId() : null
        } catch {
          return null
        }
      },
      getUrl() {
        return controlRef.current.url
      },
      navigateTo(nextUrl: string) {
        controlRef.current.go(nextUrl)
      },
      setAgentActive(active: boolean, name?: string) {
        setAgentControlling(active)
        if (active) agentDrove.current = true
        if (name) setAgentLabel(name)
        if (!active) setAgentPaused(false)
      },
    })
    return () => { off() }
  }, [entry.id, tabId])
  const currentWcId = () => {
    try { return view.current?.getWebContentsId() ?? null } catch { return null }
  }
  const takeOver = () => {
    const wcId = currentWcId()
    if (tabId) pauseBrowserTab(entry.id, tabId, wcId)
    else if (typeof wcId === 'number') interruptBrowserTab(wcId)
    setAgentPaused(true)
  }
  const giveBack = () => {
    if (tabId) resumeBrowserTab(entry.id, tabId)
    setAgentPaused(false)
  }
  const stopAgent = () => {
    const wcId = currentWcId()
    if (tabId) stopBrowserTab(entry.id, tabId, wcId)
    else if (typeof wcId === 'number') interruptBrowserTab(wcId)
    setAgentPaused(false)
    setAgentControlling(false)
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const u = addressTarget(vs.field, template)
    if (u) go(u)
    urlInput.current?.blur()
  }
  const reload = () => {
    if (view.current) {
      setVs((s) => (s.fail === null ? s : { ...s, fail: null }))
      view.current.reload()
    } else if (frame.current) {
      setVs((s) => (s.fail === null ? s : { ...s, fail: null }))
      frame.current.src = frame.current.src
    }
  }
  const hardReload = () => (view.current ? (setVs((s) => (s.fail === null ? s : { ...s, fail: null })), view.current.reloadIgnoringCache()) : reload())
  // A turn ending reloads a local dev preview once (the agent may have changed the app), never a tab the agent drove that turn (unsaved form state).
  const working = !!entry.activeTurn
  const was = useRef(working)
  useEffect(() => {
    if (working) agentDrove.current = false
    if (was.current && !working && auto && url && !agentDrove.current) {
      if (URL.canParse(url) && isPrivateNetworkHost(new URL(url).hostname)) reload()
    }
    was.current = working
  }, [working])
  const forget = (u: string) => forgetBrowserHistory(project, u)
  // The webview's own navigation moves the address field and the back/forward buttons.
  const attach = (el: View | null) => {
    if (!el || view.current === el) return
    view.current = el
    appliedZoom.current = 1
    emulatedScheme.current = false
    faviconReq.current++
    const on = <E,>(name: string, fn: (e: E) => void) => el.addEventListener(name, (e) => fn(e as unknown as E))
    const sync = (loading?: boolean) => {
      try {
        const u = el.getURL(), back = el.canGoBack(), fwd = el.canGoForward()
        look.current.onUrl?.(u)
        setVs((s) => {
          const nextLoading = loading ?? s.loading
          return s.field === u && s.back === back && s.fwd === fwd && s.loading === nextLoading
            ? s
            : { ...s, field: u, back, fwd, loading: nextLoading }
        })
        return u
      } catch {
        return ''
      }
    }
    on<{ isMainFrame?: boolean; isInPlace?: boolean; isSameDocument?: boolean }>('did-start-navigation', (e) => {
      if (!e.isMainFrame || (e.isSameDocument ?? e.isInPlace)) return
      setVs((s) => (s.loading && s.fail === null ? s : { ...s, loading: true, fail: null }))
    })
    on('did-navigate', () => {
      const u = sync()
      if (u) recorder.current?.navigate(look.current.project, u)
    })
    on('did-navigate-in-page', () => { sync() })
    on('did-stop-loading', () => { sync(false) })
    on<{ errorCode: number; errorDescription: string; validatedURL: string; isMainFrame: boolean }>('did-fail-load', (e) => {
      if (e.isMainFrame && e.errorCode !== -3) {
        setVs((s) => ({ ...s, loading: false, fail: { url: e.validatedURL, desc: e.errorDescription } })) // -3: the page was replaced by another load
      }
    })
    on('render-process-gone', () => setVs((s) => ({ ...s, loading: false, fail: { url: '', desc: 'ERR_PAGE_CRASHED' } })))
    on<{ title: string }>('page-title-updated', (e) => {
      look.current.onTitle?.(e.title)
      try {
        recorder.current?.title(look.current.project, el.getURL(), e.title)
      } catch {}
    })
    on<{ favicons: string[] }>('page-favicon-updated', (e) => {
      const raw = e.favicons[0] ?? ''
      if (!raw) {
        faviconReq.current++
        look.current.onIcon?.('')
        setVs((s) => (s.icon === '' ? s : { ...s, icon: '' }))
        return
      }
      const cached = faviconCache.get(raw)
      if (cached !== undefined) {
        look.current.onIcon?.(cached)
        setVs((s) => (s.icon === cached ? s : { ...s, icon: cached }))
        return
      }
      if (/^data:image\//i.test(raw)) {
        cacheFavicon(raw, raw)
        look.current.onIcon?.(raw)
        setVs((s) => (s.icon === raw ? s : { ...s, icon: raw }))
        return
      }
      if (!window.desktop?.browserFavicon) return
      const reqId = ++faviconReq.current
      try {
        void window.desktop.browserFavicon(el.getWebContentsId(), raw).then((dataUrl) => {
          if (dataUrl) cacheFavicon(raw, dataUrl)
          if (faviconReq.current === reqId) {
            look.current.onIcon?.(dataUrl)
            setVs((s) => (s.icon === dataUrl ? s : { ...s, icon: dataUrl }))
          }
        })
      } catch {}
    })
    on<{ result: FindResult }>('found-in-page', (e) => setFind((f) => f && { ...f, res: { activeMatchOrdinal: e.result.activeMatchOrdinal || (f.res?.activeMatchOrdinal ?? 0), matches: e.result.matches ?? f.res?.matches ?? 0 } }))
    // The webview takes zoom and colour scheme once a page is there; its settings follow the Navegador page.
    on('dom-ready', () => apply(el))
  }
  const apply = (el: View) => {
    try {
      const z = look.current.zoom
      if (z !== 1 || appliedZoom.current !== 1) {
        el.setZoomFactor(z)
        appliedZoom.current = z
      }
      const sc = look.current.scheme
      if (sc !== 'system' || emulatedScheme.current) {
        window.desktop?.browserScheme?.(el.getWebContentsId(), sc)
        emulatedScheme.current = sc !== 'system'
      }
    } catch {} // before the first page is ready
  }
  useEffect(() => {
    if (view.current && url) apply(view.current)
  }, [zoom, scheme])
  // A zoom change shows its percentage for a moment.
  const firstZoom = useRef(true)
  useEffect(() => {
    if (firstZoom.current) { firstZoom.current = false; return }
    setZoomShown(true)
    const id = setTimeout(() => setZoomShown(false), ZOOM_SHOW_MS)
    return () => clearTimeout(id)
  }, [zoom])
  // Another profile is a new page element: it starts without the last one's icon and history.
  useEffect(() => {
    look.current.onIcon?.('')
    setVs((s) => (!s.icon && !s.back && !s.fwd && !s.loading ? s : { ...s, icon: '', back: false, fwd: false, loading: false }))
  }, [partition])

  // --- find in page ---
  const openFind = () => desktop && url && setFind((f) => ({ q: f?.q ?? '', res: f?.res ?? null, focus: (f?.focus ?? 0) + 1 }))
  useEffect(() => void (find && (findInput.current?.focus(), findInput.current?.select())), [find?.focus])
  const closeFind = () => (view.current?.stopFindInPage('clearSelection'), setFind(null))
  const search = (q: string, forward: boolean, next: boolean) => {
    setFind((f) => f && { ...f, q, ...(q ? {} : { res: null }) })
    if (q) view.current?.findInPage(q, { forward, findNext: next })
    else view.current?.stopFindInPage('clearSelection')
  }
  const onKey = (e: KeyboardEvent) => {
    if (agentControlling) takeOver()
    const mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === 'f' && desktop && url) (e.preventDefault(), e.stopPropagation(), openFind())
    else if (mod && e.key.toLowerCase() === 'l') (e.preventDefault(), e.stopPropagation(), urlInput.current?.focus())
    else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 't' && onNewTab) (e.preventDefault(), e.stopPropagation(), onNewTab())
    else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'w' && onCloseTab) (e.preventDefault(), e.stopPropagation(), onCloseTab())
  }

  // --- capture, cookies, cache ---
  const capture = async () => {
    const el = view.current
    const data = el && (await window.desktop?.browserCapture?.(el.getWebContentsId()))
    if (!data) return toast({ key: 'br.captureFailed' })
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': await (await fetch(data)).blob() })])
      toast({ key: 'br.captured' })
    } catch {
      toast({ key: 'br.captureFailed' })
    }
  }
  // --- floating preview and recording (desktop only) ---
  // The floating window shows this page live and on top of everything; it closes with the tab or by itself (onPip).
  const [pip, setPip] = useState(false)
  const pipId = useRef<number | null>(null)
  useEffect(() => {
    const off = window.desktop?.onPip?.((id, on) => { if (id === pipId.current) setPip(on) })
    return () => {
      off?.()
      if (pipId.current !== null) void window.desktop?.browserPip?.(pipId.current, false)
    }
  }, [])
  const togglePip = async () => {
    const el = view.current
    if (!el || !window.desktop?.browserPip) return
    const id = el.getWebContentsId()
    pipId.current = id
    const want = !pip
    const ok = await window.desktop.browserPip(id, want)
    if (!ok) return toast({ key: 'br.pipFailed' })
    setPip(want)
  }
  // Recording: the shell arms this page, then getDisplayMedia gets exactly it; the video is saved when it stops.
  const rec = useRef<MediaRecorder | null>(null)
  const [recording, setRecording] = useState(false)
  useEffect(() => () => { if (rec.current?.state === 'recording') rec.current.stop() }, [])
  const startRecording = async () => {
    const el = view.current, d = window.desktop
    if (!el || !d?.browserRecordArm || !d.browserRecordSave || rec.current) return
    let stream: MediaStream
    try {
      if (!(await d.browserRecordArm(el.getWebContentsId()))) throw new Error('arm')
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
    } catch {
      return toast({ key: 'br.recordFailed' })
    }
    const mime = ['video/webm;codecs=vp9', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m))
    const r = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
    const chunks: Blob[] = []
    r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
    r.onstop = async () => {
      for (const tr of stream.getTracks()) tr.stop()
      rec.current = null
      setRecording(false)
      const blob = new Blob(chunks, { type: r.mimeType })
      const file = blob.size ? await d.browserRecordSave!(new Uint8Array(await blob.arrayBuffer()), r.mimeType) : null
      if (!file) return toast({ key: 'br.recordFailed' })
      toast({ text: t('br.recordSaved', { file }) })
      d.showFile?.(file)
    }
    stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (r.state === 'recording') r.stop() })
    r.start(1000)
    rec.current = r
    setRecording(true)
  }
  const stopRecording = () => { if (rec.current?.state === 'recording') rec.current.stop() }

  const clear = async (what: 'cookies' | 'cache') => toast({ key: (await window.desktop?.browserClear?.(partition, what)) ? (what === 'cookies' ? 'br.clearedCookies' : 'br.clearedCache') : 'br.clearFailed' })

  // --- device toolbar ---
  const toggleDevice = () => {
    if (device) return setDevice(false), setVp(null), setRatio(null)
    setDevice(true)
    setVp(vp ?? { w: Math.max(240, Math.round(stage.current?.clientWidth ?? 1024)), h: Math.max(240, Math.round(stage.current?.clientHeight ?? 768)) })
  }
  const presetId = vp ? PRESETS.find((p) => VIEWPORTS[p]!.w === vp.w && VIEWPORTS[p]!.h === vp.h) : undefined
  const setSize = (w: number, h: number) => validViewport(w, h) && setVp({ w, h })
  const sizeStyle = vp && device ? { width: vp.w, height: vp.h, maxWidth: '100%', flex: 'none', alignSelf: 'center' } : undefined

  const profileName = (id: string) => id === 'default' ? t('br.profileDefault') : id === INCOGNITO_PROFILE ? t('br.profileIncognito') : (profiles.find((p) => p.id === id)?.name ?? id)
  const profileIds = [...new Set(['default', ...profiles.map((p) => p.id), INCOGNITO_PROFILE, profile])]
  const kind = vs.fail ? loadErrorKind(vs.fail.desc) : 'other'
  const live = desktop && !!url
  return (
    <div className="br" data-testid="browser" data-off={hidden ? '' : undefined} inert={hidden || undefined} onKeyDown={onKey}>
      <form className="br-bar" onSubmit={submit}>
        <button type="button" className="icon-btn" disabled={!desktop || !vs.back} aria-label={t('br.back')} title={t('br.back')} onClick={() => view.current?.goBack()}><BackIcon size={14} /></button>
        <button type="button" className="icon-btn br-fwd" disabled={!desktop || !vs.fwd} aria-label={t('br.forward')} title={t('br.forward')} onClick={() => view.current?.goForward()}><BackIcon size={14} /></button>
        <button type="button" className="icon-btn" disabled={!url} aria-label={t(vs.loading ? 'br.stop' : 'br.reload')} title={t(vs.loading ? 'br.stop' : 'br.reload')} data-testid="browser-reload"
          onClick={vs.loading && view.current ? () => view.current?.stop() : reload}>{vs.loading ? <XIcon size={14} /> : <RefreshIcon size={14} />}</button>
        <span className="br-addr" data-live={agentControlling || undefined}>
          {vs.icon && url && <img className="br-icon" src={vs.icon} alt="" width={14} height={14} />}
          <input ref={urlInput} className="br-url" value={vs.field} placeholder={t('br.placeholder')} aria-label={t('br.address')} data-testid="browser-url"
            spellCheck={false} onChange={(e) => setVs((s) => ({ ...s, field: e.target.value }))} onFocus={(e) => e.target.select()}
            onBlur={(e) => { e.currentTarget.scrollLeft = 0 }}
            onKeyDown={(e) => e.key === 'Escape' && (setVs((s) => (s.field === url ? s : { ...s, field: url })), e.currentTarget.blur())} />
          {agentControlling && (
            <span className="br-live-pill" aria-hidden="true">
              <span className="br-agent-dot" />
              <span>{t('br.live')}</span>
            </span>
          )}
        </span>
        {url && <button type="button" className="icon-btn br-act-external" aria-label={t('br.external')} title={t('br.external')} data-testid="browser-external" onClick={() => void window.open(url, '_blank', 'noopener')}><ExternalLinkIcon size={14} /></button>}
        {live && <button type="button" className="icon-btn br-act-capture" aria-label={t('br.capture')} title={t('br.capture')} data-testid="browser-capture" onClick={() => void capture()}><CaptureIcon size={14} /></button>}
        {recording && (
          <button type="button" className="btn br-rec" data-testid="browser-record-stop" aria-label={t('br.recordStop')} title={t('br.recordStop')} onClick={stopRecording}>
            <span className="br-rec-dot" aria-hidden="true" />{t('br.recording')}
          </button>
        )}
        {live && <button type="button" className="icon-btn br-act-devtools" aria-label={t('br.devtools')} title={t('br.devtools')} onClick={() => view.current?.openDevTools()}><CodeIcon size={14} /></button>}
        {onNewTab && <button type="button" className="icon-btn" aria-label={t('br.newTab')} title={t('br.newTab')} data-testid="browser-new-tab" onClick={() => onNewTab()}><PlusIcon size={14} /></button>}
        <Pop className="icon-btn" label={t('br.menu')} testid="browser-menu" width={280} button={<MoreIcon size={14} />}>
          {(close) => (
            <div className="menu br-menu" role="menu">
              {url && <button type="button" role="menuitem" className="menu-item br-menu-external" data-testid="browser-menu-external" onClick={() => (close(), void window.open(url, '_blank', 'noopener'))}>{t('br.external')}</button>}
              {live && <button type="button" role="menuitem" className="menu-item br-menu-capture" data-testid="browser-menu-capture" onClick={() => (close(), void capture())}>{t('br.capture')}</button>}
              {live && window.desktop?.browserPip && (
                <button type="button" role="menuitemcheckbox" aria-checked={pip} className="menu-item" data-testid="browser-pip" onClick={() => (close(), void togglePip())}>
                  <span className="menu-check">{pip && <CheckIcon size={14} />}</span>{t('br.pip')}
                </button>
              )}
              {live && window.desktop?.browserRecordArm && (
                <button type="button" role="menuitem" className="menu-item" data-testid="browser-record" onClick={() => (close(), recording ? stopRecording() : void startRecording())}>
                  {t(recording ? 'br.recordStop' : 'br.record')}
                </button>
              )}
              {live && <button type="button" role="menuitem" className="menu-item" data-testid="browser-find" onClick={() => (close(), openFind())}>{t('br.find')}</button>}
              <button type="button" role="menuitem" className="menu-item" disabled={!url} onClick={() => (close(), hardReload())}>{t('br.hardReload')}</button>
              <button type="button" role="menuitemcheckbox" aria-checked={auto} className="menu-item" data-testid="browser-auto-reload" onClick={() => setAuto(!auto)}>
                <span className="menu-check">{auto && <CheckIcon size={14} />}</span>{t('br.autoReload')}
              </button>
              {live && <button type="button" role="menuitem" className="menu-item" onClick={() => (close(), view.current?.openDevTools())}>{t('br.devtools')}</button>}
              <button type="button" role="menuitem" className="menu-item" data-testid="browser-device" onClick={() => (close(), toggleDevice())}>{t(device ? 'br.deviceHide' : 'br.deviceShow')}</button>
              {desktop && (
                <>
                  <div className="menu-sep" role="separator" />
                  <div className="br-menu-label muted">{t('br.appearance')}</div>
                  {SCHEMES.map((s) => (
                    <button key={s} type="button" role="menuitemradio" aria-checked={scheme === s} className="menu-item" onClick={() => setScheme(s)}>
                      <span className="menu-check">{scheme === s && <CheckIcon size={14} />}</span>{t(`br.appearance.${s}` as Key)}
                    </button>
                  ))}
                </>
              )}
              <div className="menu-sep" role="separator" />
              <div className="menu-item br-zoom" role="group" aria-label={t('br.zoom')}>
                <span>{t('br.zoom')}</span>
                <span className="br-zoom-ctl">
                  <button type="button" className="icon-btn" aria-label={t('br.zoomOut')} disabled={!desktop || zoom <= ZOOM_STEPS[0]!} onClick={() => setZoom(stepZoom(zoom, -1))}>−</button>
                  <span className="br-zoom-val" data-testid="browser-zoom">{Math.round(zoom * 100)}%</span>
                  <button type="button" className="icon-btn" aria-label={t('br.zoomIn')} disabled={!desktop || zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!} onClick={() => setZoom(stepZoom(zoom, 1))}>+</button>
                  <button type="button" className="icon-btn" aria-label={t('br.zoomReset')} disabled={!desktop} onClick={() => setZoom(1)}><RotateCcwIcon size={12} /></button>
                </span>
              </div>
              <div className="menu-sep" role="separator" />
              <div className="br-menu-label muted">{t('br.profile')}: {profileName(profile)}</div>
              {profileIds.map((id) => (
                <button key={id} type="button" role="menuitemradio" aria-checked={profile === id} className="menu-item" disabled={!desktop} onClick={() => setProfile(id)}>
                  <span className="menu-check">{profile === id && <CheckIcon size={14} />}</span>{profileName(id)}
                </button>
              ))}
              {desktop && window.desktop?.browserClear && (
                <>
                  <button type="button" role="menuitem" className="menu-item" data-testid="browser-clear-cookies" onClick={() => void clear('cookies')}>{t('br.clearCookies')}</button>
                  <button type="button" role="menuitem" className="menu-item" data-testid="browser-clear-cache" onClick={() => void clear('cache')}>{t('br.clearCache')}</button>
                </>
              )}
            </div>
          )}
        </Pop>
      </form>
      <div className="br-progress" data-loading={vs.loading} aria-hidden />
      {device && vp && (
        <div className="br-device" role="group" aria-label={t('br.device')} data-testid="browser-device-bar">
          <span className="select">
            <select aria-label={t('br.device')} value={presetId ?? 'responsive'} onChange={(e) => { const p = VIEWPORTS[e.target.value]; if (p) (setVp(p), setRatio(ratio === null ? null : p.w / p.h)) }}>
              <option value="responsive">{t('br.deviceResponsive')}</option>
              {PRESETS.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            <ChevronDownIcon size={14} />
          </span>
          <SizeField label={t('br.deviceWidth')} value={vp.w} onCommit={(w) => setSize(w, ratio === null ? vp.h : Math.round(w / ratio))} />
          <span className="muted">×</span>
          <SizeField label={t('br.deviceHeight')} value={vp.h} onCommit={(h) => setSize(ratio === null ? vp.w : Math.round(h * ratio), h)} />
          <button type="button" className="icon-btn" aria-pressed={ratio !== null} aria-label={t(ratio === null ? 'br.deviceLock' : 'br.deviceUnlock')} title={t(ratio === null ? 'br.deviceLock' : 'br.deviceUnlock')}
            onClick={() => setRatio(ratio === null ? vp.w / vp.h : null)}>{ratio === null ? <LinkIcon size={14} /> : <LockIcon size={14} />}</button>
          <button type="button" className="icon-btn" aria-label={t('br.deviceRotate')} title={t('br.deviceRotate')} onClick={() => (setSize(vp.h, vp.w), ratio !== null && setRatio(1 / ratio))}><RotateCcwIcon size={14} /></button>
          <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} onClick={toggleDevice}><XIcon size={14} /></button>
        </div>
      )}
      <div
        className="br-stage"
        data-agent-live={agentControlling || undefined}
        ref={stage}
        onPointerDownCapture={(e) => {
          if (!agentControlling) return
          if (e.target instanceof HTMLElement && e.target.closest('.br-agent-chip')) return
          takeOver()
        }}
      >
        {(agentControlling || agentPaused) && (
          <div className="br-agent-chip" role="status" data-testid="browser-agent-chip">
            <span className="br-agent-dot" aria-hidden="true" />
            <span>
              {agentPaused
                ? t('br.agentPaused')
                : agentLabel
                  ? t('br.agentControllingBy', { agent: agentLabel })
                  : t('br.agentControlling')}
            </span>
            {agentPaused ? (
              <button type="button" className="btn br-agent-takeover" data-testid="browser-give-back" onClick={giveBack}>
                {t('br.giveBack')}
              </button>
            ) : (
              <button type="button" className="btn br-agent-takeover" data-testid="browser-take-over" onClick={takeOver}>
                {t('br.takeOver')}
              </button>
            )}
            <button type="button" className="btn br-agent-stop" data-testid="browser-stop-agent" onClick={stopAgent}>
              {t('common.stop')}
            </button>
          </div>
        )}
        {url ? (
          desktop
            ? createElement('webview', { key: partition, ref: attach, src: url, className: 'br-page', partition, 'data-testid': 'browser-page', style: sizeStyle })
            : <iframe ref={frame} className="br-page" src={url} title={url} sandbox="allow-scripts allow-same-origin allow-forms allow-popups" data-testid="browser-page" style={sizeStyle} />
        ) : (
          <div className="br-empty" data-testid="browser-empty">
            {!recent.length && !ports?.length && (
              <EmptyState
                bare
                compact
                icon={<GlobeIcon size={16} />}
                title={t('br.empty')}
                actionLabel={t('empty.openUrl')}
                onAction={() => urlInput.current?.focus()}
              />
            )}
            {recent.length > 0 && (
              <div className="br-block" data-testid="browser-recent">
                <h4 className="br-block-title">{t('br.recent')}</h4>
                {recent.map((e) => (
                  <div key={e.url} className="br-recent">
                    <button type="button" className="br-recent-open" data-testid="browser-recent-item" onClick={() => go(e.url)}>
                      <span className="br-recent-title">{e.title || labelOf(e.url)}</span>
                      <span className="muted br-recent-url">{e.title ? `${labelOf(e.url)} · ` : ''}{new Date(e.at).toLocaleDateString()}</span>
                    </button>
                    <button type="button" className="icon-btn br-recent-x" aria-label={t('br.recentRemove', { url: labelOf(e.url) })} title={t('br.recentRemove', { url: labelOf(e.url) })} onClick={() => forget(e.url)}><XIcon size={12} /></button>
                  </div>
                ))}
              </div>
            )}
            {ports?.length ? (
              <div className="br-block">
                <h4 className="br-block-title">{t('br.servers')}</h4>
                <div className="br-ports">
                  {ports.map((p) => (
                    <button key={p} type="button" className="btn" data-testid="browser-port" onClick={() => go(`http://localhost:${p}`)}>localhost:{p}</button>
                  ))}
                </div>
              </div>
            ) : ports && <p className="muted br-none">{t('br.noServers')}</p>}
          </div>
        )}
        {vs.fail && url && (
          <div className="br-fail" role="alert" data-testid="browser-unreachable">
            <h3>{t('br.unreachable')}</h3>
            <p className="muted">{t('br.unreachableDesc', { host: hostOf(vs.fail.url || url), why: t(`br.err.${kind}` as Key) })}</p>
            {details && (
              <ul className="muted">
                <li>{t('br.try.connection')}</li>
                <li>{t('br.try.server')}</li>
                <li>{t('br.try.proxy')}</li>
              </ul>
            )}
            <code className="muted br-fail-code">{vs.fail.desc || 'ERR_FAILED'}</code>
            <div className="br-fail-actions">
              <button type="button" className="btn" onClick={() => setDetails(!details)}>{t(details ? 'br.hideDetails' : 'br.details')}</button>
              <button type="button" className="btn" data-testid="browser-retry" onClick={reload}>{t('br.reload')}</button>
            </div>
          </div>
        )}
        {find && (
          <div className="br-find" role="search" aria-label={t('br.find')}>
            <input ref={findInput} type="search" className="br-find-input" value={find.q} maxLength={200} spellCheck={false} placeholder={t('br.find')} aria-label={t('br.find')} data-testid="browser-find-input"
              onChange={(e) => search(e.target.value, true, false)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') (e.preventDefault(), e.stopPropagation(), search(find.q, !e.shiftKey, true))
                else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), closeFind())
              }} />
            <span className={`br-find-count${find.q && find.res?.matches === 0 ? ' none' : ''}`} aria-live="polite">{find.q && find.res ? `${find.res.matches ? find.res.activeMatchOrdinal : 0}/${find.res.matches}` : ''}</span>
            <button type="button" className="icon-btn br-up" aria-label={t('br.findPrev')} disabled={!find.res?.matches} onClick={() => search(find.q, false, true)}><ChevronDownIcon size={14} /></button>
            <button type="button" className="icon-btn" aria-label={t('br.findNext')} disabled={!find.res?.matches} onClick={() => search(find.q, true, true)}><ChevronDownIcon size={14} /></button>
            <button type="button" className="icon-btn" aria-label={t('br.findClose')} onClick={closeFind}><XIcon size={14} /></button>
          </div>
        )}
        <div className="br-zoom-pill" aria-hidden={!zoomShown} data-shown={zoomShown}>{Math.round(zoom * 100)}%</div>
      </div>
    </div>
  )
}

function SizeField({ label, value, onCommit }: { label: string; value: number; onCommit(n: number): void }) {
  const [v, setV] = useState(String(value))
  useEffect(() => { setV(String(value)) }, [value])
  const commit = () => (Number(v) === value ? undefined : (onCommit(Number(v)), setV(String(value))))
  return <input type="number" className="set-text set-int br-dim" value={v} aria-label={label} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
}
