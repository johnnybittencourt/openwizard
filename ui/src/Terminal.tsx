// The Terminal tab: read-only output of the conversation's project actions, with Parar. No PTY, no input.
// GET /actions is the truth whenever the tab opens (an engine restart shows "Não rodou"); the output polls every
// 1 s only while the tab is open and the action runs.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ActionView } from '../../shared/views.js'
import { EmptyState } from './EmptyState.js'
import { enc, getJson } from './engine.js'
import { useT } from './i18n.js'
import { CheckIcon, CopyIcon, RefreshIcon, SearchIcon, StopIcon, TerminalIcon } from './icons.js'
import { SelectMenu } from './SelectMenu.js'
import { copyText, runAction, useConvMeta } from './store.js'
import { reportTerminalView } from './workspaceSync.js'

// Which action each conversation's Terminal shows: set by "Ações do projeto", read here and by the Panel
// (the tab exists once an action ran this session).
const shown = new Map<string, string>()
const subs = new Set<() => void>()
export function showAction(convId: string, name: string): void {
  shown.set(convId, name)
  subs.forEach((f) => f())
}
export const useShownAction = (convId: string): string | null =>
  useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => shown.get(convId) ?? null)

const CAP = 262_144 // chars kept on screen
// ponytail: NO_COLOR is set, but some tools still paint; escapes are dropped, a bare \r becomes a new line.
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r\n?/g, '\n')

/** `name`/`onName`: the action this terminal tab shows (each tab its own); without them the conversation's shared pick. */
export function Terminal({ convId, tabId, name: own, onName }: { convId: string; tabId?: string; name?: string; onName?(name: string): void }) {
  const t = useT()
  const shared = useShownAction(convId)
  const picked = own ?? shared
  const [list, setList] = useState<ActionView[] | null>(null)
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [follow, setFollow] = useState(true)
  const [copied, setCopied] = useState(false)
  const pre = useRef<HTMLPreElement>(null)
  const bottom = useRef(true)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const base = `/api/conversations/${enc(convId)}/actions`
  // action.changed only hints (a run started from the worktree card or another view): GET again, it is the truth.
  const hints = Object.values(useConvMeta(convId)?.actions ?? {}).map((a) => `${a.name}:${a.startedAt}:${a.state}`).join('|')
  useEffect(() => {
    void getJson<ActionView[]>(base).then((r) => setList((l) => r.body ?? l ?? []))
  }, [base, hints])
  useEffect(() => {
    return () => {
      clearTimeout(copyTimer.current)
    }
  }, [])
  const ran = (list ?? []).filter((a) => a.startedAt !== null).sort((a, b) => b.startedAt! - a.startedAt!)
  const action = ran.find((a) => a.name === picked) ?? ran[0] ?? null
  const put = (a: ActionView) => setList((l) => l?.map((x) => (x.name === a.name ? a : x)) ?? l)

  // One output stream per run of the shown action: a new run (startedAt) starts a clean screen.
  const name = action?.name, startedAt = action?.startedAt, running = action?.state === 'running'
  const syncTabId = tabId ?? 'terminal'
  useEffect(() => {
    reportTerminalView(convId, syncTabId, { ...(name ? { action: name } : {}), running, text })
  }, [convId, syncTabId, name, running, text])
  useEffect(() => {
    return () => {
      reportTerminalView(convId, syncTabId, null)
    }
  }, [convId, syncTabId])
  useEffect(() => {
    if (!name) return
    let alive = true, after = 0, runningNow = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setText('')
    setQuery('')
    bottom.current = true
    setFollow(true)
    const schedule = () => {
      clearTimeout(timer)
      if (!alive || !runningNow || document.visibilityState !== 'visible') return
      timer = setTimeout(() => {
        void pull()
      }, 1_000)
    }
    const pull = async () => {
      clearTimeout(timer)
      const r = await getJson<{ text: string; next: number; action: ActionView }>(`${base}/${enc(name)}/output?after=${after}`)
      if (!alive) return
      if (r.body) {
        const b = r.body
        after = b.next
        if (b.text) setText((s) => (s + plain(b.text)).slice(-CAP))
        if (b.action.startedAt !== startedAt) {
          runningNow = false
          put(b.action)
          return
        }
        if (b.action.state !== 'running') {
          runningNow = false
          put(b.action)
          return
        }
      }
      schedule()
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        if (alive && runningNow) void pull()
      } else {
        clearTimeout(timer)
      }
    }
    void pull()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      alive = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [base, name, startedAt])

  const trimmedQuery = query.trim().toLowerCase()
  const { totalLines, shownLines, renderedText } = useMemo(() => {
    if (!text) return { totalLines: 0, shownLines: 0, renderedText: '' }
    const lines = text.replace(/\n$/, '').split('\n')
    if (!trimmedQuery) return { totalLines: lines.length, shownLines: lines.length, renderedText: text }
    const filtered = lines.filter((l) => l.toLowerCase().includes(trimmedQuery))
    return { totalLines: lines.length, shownLines: filtered.length, renderedText: filtered.join('\n') }
  }, [text, trimmedQuery])

  useLayoutEffect(() => {
    const el = pre.current
    if (el && follow && bottom.current) el.scrollTop = el.scrollHeight
  }, [renderedText, follow])

  if (!list) return <p className="git-muted term-pad" data-terminal="">{t('common.loading')}</p>
  if (!action) {
    return (
      <div className="term-pad" data-terminal="">
        <EmptyState compact icon={<TerminalIcon size={16} />} title={t('term.tab')} hint={t('term.none')} />
      </div>
    )
  }
  const act = async (verb: 'run' | 'stop') => {
    const a = await runAction(convId, action.name, verb) // the store toasts a refusal
    if (a) put(a)
  }
  const onCopy = () => {
    if (!text) return
    copyText(text)
    setCopied(true)
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied(false), 1500)
  }
  const onToggleFollow = () => {
    setFollow((prev) => {
      const next = !prev
      bottom.current = next
      if (next && pre.current) pre.current.scrollTop = pre.current.scrollHeight
      return next
    })
  }
  const pill = action.state === 'running' ? t('term.running') : action.state === 'exited' ? t('term.exited', { n: action.code ?? '?' })
    : action.state === 'stopped' ? t('term.stopped') : t('term.idle')
  const exitTone = action.state === 'exited' ? (action.code === 0 ? 'ok' : 'fail') : undefined
  const pickAction = onName ?? ((next: string) => showAction(convId, next))
  const lineSummary = trimmedQuery ? t('term.linesMatch', { m: shownLines, n: totalLines }) : t('term.lines', { n: totalLines })
  return (
    <div className="term" data-terminal="">
      <header className="term-head">
        <span className="term-icon" aria-hidden="true"><TerminalIcon size={13} /></span>
        {ran.length > 1 ? (
          <SelectMenu
            className="term-pick"
            label={t('term.pick')}
            value={action.name}
            options={ran.map((a) => ({ value: a.name, label: a.command }))}
            onChange={pickAction}
            width={240}
          />
        ) : (
          <code className="term-cmd" title={action.command}>
            <span className="term-prompt" aria-hidden="true">$</span>
            <span className="term-cmd-text">{action.command}</span>
          </code>
        )}
        <span className="term-pill" data-state={action.state} data-exit={exitTone}>
          {action.state === 'running'
            ? <span className="git-spin term-spin" aria-hidden="true" />
            : <span className="term-dot" aria-hidden="true" />}
          <span>{pill}</span>
        </span>
        <button
          type="button"
          className="icon-btn term-btn"
          disabled={!text}
          aria-label={t('term.copy')}
          title={t('term.copy')}
          onClick={onCopy}
        >
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
        </button>
        {action.state === 'running'
          ? <button type="button" className="icon-btn term-btn" data-testid="terminal-stop" aria-label={t('common.stop')} title={t('common.stop')} onClick={() => void act('stop')}><StopIcon size={14} /></button>
          : <button type="button" className="icon-btn term-btn" disabled={!!action.disabled} aria-label={t('term.again')} title={t('term.again')} onClick={() => void act('run')}><RefreshIcon size={14} /></button>}
      </header>
      <pre ref={pre} className="term-out" data-testid="terminal-out" tabIndex={0} aria-label={t('term.output', { command: action.command })}
        onScroll={(e) => {
          const atEnd = e.currentTarget.scrollTop + e.currentTarget.clientHeight >= e.currentTarget.scrollHeight - 8
          bottom.current = atEnd
          setFollow(atEnd)
        }}>
        {renderedText || <span className="git-muted">{trimmedQuery && text ? t('term.noMatch') : t('term.empty')}</span>}
      </pre>
      <footer className="term-foot">
        <label className="term-search">
          <SearchIcon size={12} />
          <input
            type="search"
            className="term-filter"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('term.filter')}
            aria-label={t('term.filter')}
          />
        </label>
        <span className="term-lines">{lineSummary}</span>
        <button type="button" className="term-follow" aria-pressed={follow} onClick={onToggleFollow}>
          <span className="term-follow-dot" aria-hidden="true" />
          <span>{t('term.follow')}</span>
        </button>
      </footer>
    </div>
  )
}
