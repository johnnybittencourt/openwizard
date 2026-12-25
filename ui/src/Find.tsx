// Ctrl+F: the engine counts hits, the page draws them with the CSS Custom Highlight API (React's DOM is never touched).
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { norm, normMap } from '../../shared/chat/find.js'
import type { SearchHit } from '../../shared/views.js'
import { useT } from './i18n.js'
import { ArrowDownIcon, ArrowUpIcon, SearchIcon, XIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { loadOlder, openTurn, search, useConv } from './store.js'
import { scrollTo } from './App.js'
import { reveal } from './ToolRows.js'

type Cur = { key: string; k: number }
/** Highlights every match in [data-find] text under the timeline; returns the current one's range. */
function paint(q: string, lang: string, cur: Cur | null): Range | null {
  const root = document.querySelector('[data-find-root]')
  const reg = typeof Highlight === 'undefined' ? null : CSS.highlights
  const needle = norm(q, lang).trim()
  reg?.clear()
  if (!root || !reg || !needle) return null
  const groups = new Map<string, Text[]>()
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const key = n.parentElement?.closest<HTMLElement>('[data-find]')?.dataset.find
    if (key && !n.parentElement!.closest('[data-find-skip]')) groups.set(key, [...(groups.get(key) ?? []), n as Text])
  }
  const all: Range[] = []
  let hit: Range | null = null
  for (const [key, nodes] of groups) {
    const starts: number[] = []
    let full = ''
    for (const t of nodes) starts.push(full.length), (full += t.data)
    const at = (i: number): [Text, number] => {
      let j = 0
      while (j < nodes.length - 1 && starts[j + 1]! <= i) j++
      return [nodes[j]!, i - starts[j]!]
    }
    const { s, map } = normMap(full, lang)
    for (let i = s.indexOf(needle), k = 0; i >= 0; i = s.indexOf(needle, i + needle.length), k++) {
      const r = new Range()
      r.setStart(...at(map[i]!))
      r.setEnd(...at(map[i + needle.length] ?? full.length))
      all.push(r)
      if (key === cur?.key && k === cur.k) hit = r
    }
  }
  reg.set('find', new Highlight(...all))
  if (hit) reg.set('find-current', new Highlight(hit))
  return hit
}
const frame = () => new Promise((r) => requestAnimationFrame(r))

export function Find({ convId, initial = '', n, onClose }: { convId: string; initial?: string; n?: number /* the message `initial` was found in: it starts there */; onClose(): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const conv = useConv(convId)
  const convRef = useRef(conv)
  convRef.current = conv
  const [q, setQ] = useState(initial)
  const [res, setRes] = useState<{ hits: SearchHit[]; total: number } | 'busy' | 'failed' | null>(null)
  const [i, setI] = useState(0)
  const gen = useRef(0) // answers to an older query, or after close, are ignored
  const cur = useRef<Cur | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null
    input.current?.focus()
    return () => void (gen.current++, CSS.highlights?.clear(), back?.focus())
  }, [])
  const run = (query: string) => {
    const g = ++gen.current
    cur.current = null
    if (!query.trim()) return setRes(null), paint('', lang, null)
    setRes('busy')
    search(convId, query).then((r) => {
      if (g !== gen.current) return
      const at = query === initial ? r?.hits.findIndex((h) => h.n === n) ?? -1 : -1
      setRes(r ?? 'failed')
      setI(at < 0 ? 0 : r!.hits.slice(0, at).reduce((sum, h) => sum + h.count, 0))
    }, () => g === gen.current && setRes('failed'))
  }
  useEffect(() => {
    const tm = setTimeout(() => run(q), 200)
    return () => clearTimeout(tm)
  }, [q]) // run() reads the latest lang and conversation

  const hits = res && typeof res === 'object' ? res.hits : []
  const total = hits.reduce((s, h) => s + h.count, 0)
  // Go to hit i: load older pages until its message is there, open its fold, then highlight and scroll.
  useEffect(() => {
    if (!total || !conv?.loaded) return void paint('', lang, null)
    const g = gen.current
    void (async () => {
      let k = i
      const h = hits.find((x) => (k < x.count ? true : ((k -= x.count), false)))!
      for (let p = 0; h.n != null && p < 100 && g === gen.current; p++) {
        const c = convRef.current
        if (!c?.hasMore || (c.messages[0]?.n ?? 0) <= h.n || !(await loadOlder(convId))) break
        await frame()
      }
      // A chat just opened is still drawing its upper rows (Timeline.tsx).
      while (g === gen.current && document.querySelector('[data-find-root][data-partial]')) await frame()
      const turnId = h.turnId ?? convRef.current?.messages.find((m) => m.n === h.n)?.turnId
      reveal(convId, [...(turnId ? [turnId] : []), h.toolId ? `r:${h.toolId}` : `r:n:${h.n}`])
      if (turnId && !convRef.current?.tools[turnId]) await openTurn(turnId).catch(() => {}) // its steps push the match down
      await frame()
      if (g !== gen.current) return
      cur.current = { key: h.toolId ? `tool:${h.turnId}:${h.toolId}` : `n:${h.n}`, k }
      const el = paint(q, lang, cur.current)?.startContainer.parentElement
      if (!el) return
      scrollTo(el, 'center')
      el.closest('[data-find-root]')?.dispatchEvent(new Event('scroll')) // now, or a resize before the real event takes the page back to its end
    })()
  }, [res, i, conv?.loaded])

  // Streaming and folds change the DOM: redraw, without scrolling, while the bar is open.
  useEffect(() => {
    const root = document.querySelector('[data-find-root]')
    if (!root || !q.trim()) return
    let raf = 0
    const mo = new MutationObserver(() => (cancelAnimationFrame(raf), (raf = requestAnimationFrame(() => paint(q, lang, cur.current)))))
    mo.observe(root, { subtree: true, childList: true, characterData: true })
    return () => (mo.disconnect(), cancelAnimationFrame(raf))
  }, [q, lang])

  const step = (d: number) => total && setI((i + d + total) % total)
  const count = res === 'busy' ? t('tl.find.busy') : res === 'failed' ? t('tl.find.failed') : !res ? ''
    : total ? t('tl.find.count', { i: i + 1, n: res.total }) : t('tl.find.none')
  const btn = (id: string, label: string, icon: ReactNode, on: () => void, off = false) =>
    <button type="button" className="icon-btn" data-testid={id} aria-label={label} title={label} disabled={off} onClick={on}>{icon}</button>
  return (
    <div className="find" data-testid="find" role="search" onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), onClose())}>
      <SearchIcon size={14} />
      <input ref={input} value={q} aria-label={t('hdr.find')} placeholder={t('hdr.find')} maxLength={200} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), step(e.shiftKey ? -1 : 1))} />
      <span className="find-count" data-testid="find-count" aria-live="polite">{count}</span>
      {res === 'failed' && <button type="button" className="link-btn" onClick={() => run(q)}>{t('common.retry')}</button>}
      {btn('find-prev', t('tl.find.prev'), <ArrowUpIcon size={14} />, () => step(-1), !total)}
      {btn('find-next', t('tl.find.next'), <ArrowDownIcon size={14} />, () => step(1), !total)}
      {btn('find-close', t('common.close'), <XIcon size={14} />, onClose)}
    </div>
  )
}
