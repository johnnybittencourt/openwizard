// Lines of one file (a diff or a read-only preview): gutter numbers, folds, side by side, roving focus and line comments.
import { memo, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { COMMENT, lineLabel, pairSplit, pick, type DiffLine, type Row, type SplitRow } from '../../shared/chat/diff.js'
import type { DraftComment } from '../../shared/chat/drafts.js'
import { scrollTo } from './App.js'
import { useT } from './i18n.js'
import { isMac } from './voice.js'

export type Fold = Extract<Row, { t: 'fold' }>
/** queued = still in the composer draft; sent = it went with a message. */
export type CardState = 'queued' | 'sent'
export type LinesHandle = { focus(): void; reveal(line: number): void }

// Comments saved from this page, to show under their line (the draft holds the real ones). Per conversation, this session.
const saved = new Map<string, { c: DraftComment; key: string }[]>()
export const savedComments = (convId: string): readonly DraftComment[] => (saved.get(convId) ?? []).map((x) => x.c)
const keyOf = (l: DiffLine) => `${l.a ?? ''}:${l.b ?? ''}`
const no = (l: DiffLine) => l.b ?? l.a ?? 0
type Item = SplitRow | { t: 'line'; line: DiffLine; i: number }

type P = { convId: string; path: string; rows: readonly Row[]; split: boolean; diff: boolean; turnId?: string
  canComment: boolean /* false = the draft already has the most comments */; cards: ReadonlyMap<string, CardState>
  onFold?(f: Fold): void; onComment(c: DraftComment): void; handle?: Ref<LinesHandle> }

export const Lines = memo(function Lines(p: P) {
  const t = useT()
  const [active, setActive] = useState(0) // roving tab stop: index into items
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null) // row indexes, inclusive
  const [box, setBox] = useState<'open' | 'full' | null>(null)
  const [, bump] = useState(0)
  const box0 = useRef<HTMLTextAreaElement>(null)
  const root = useRef<HTMLDivElement>(null)
  // what draws one row: unified = rows; split = pairs (each knows its rows)
  const items: Item[] = p.split ? pairSplit(p.rows) : p.rows.map((r, i) => (r.t === 'fold' ? { t: 'fold', fold: r, i } : { t: 'line', line: r.line, i }))
  const rowsOf = (it: Item): number[] => (it.t === 'fold' ? [it.i] : it.t === 'line' ? [it.i] : [it.li, it.ri].filter((x): x is number => x !== null))
  const focusItem = (k: number) => {
    const n = Math.max(0, Math.min(items.length - 1, k))
    setActive(n)
    root.current?.querySelectorAll<HTMLElement>('[data-item]')[n]?.focus()
  }
  useImperativeHandle(p.handle, () => ({
    focus: () => focusItem(Math.min(active, items.length - 1)),
    reveal(line) {
      const k = items.findIndex((it) => rowsOf(it).some((i) => { const r = p.rows[i]; return r?.t === 'line' && no(r.line) === line }))
      if (k < 0) return
      focusItem(k)
      scrollTo(root.current?.querySelectorAll<HTMLElement>('[data-item]')[k], 'center')
    },
  }))
  useEffect(() => void (box === 'open' && box0.current?.focus()), [box])

  const open = (i: number, extend: boolean) => {
    setSel((s) => (extend && s && p.canComment ? { a: s.a, b: i } : { a: i, b: i }))
    setBox(p.canComment ? 'open' : 'full')
  }
  const [lo, hi] = sel ? [Math.min(sel.a, sel.b), Math.max(sel.a, sel.b)] : [-1, -1]
  const picked = sel ? p.rows.slice(lo, hi + 1).flatMap((r) => (r.t === 'line' ? [r.line] : [])) : []
  const close = () => {
    setBox(null)
    setSel(null)
    focusItem(active)
  }
  const save = (text: string) => {
    if (!text.trim() || !picked.length) return
    const c: DraftComment = { id: crypto.randomUUID(), path: p.path, text: text.trim(), ...pick(picked, p.diff), ...(p.turnId && { turnId: p.turnId }) }
    const list = saved.get(p.convId) ?? []
    saved.set(p.convId, [...list, { c, key: keyOf(picked.at(-1)!) }])
    p.onComment(c)
    close()
    bump((n) => n + 1)
  }
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('textarea, .dl-card')) return
    const k = Number((e.target as HTMLElement).closest<HTMLElement>('[data-item]')?.dataset.item ?? active)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      focusItem(k + (e.key === 'ArrowDown' ? 1 : -1))
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      focusItem(e.key === 'Home' ? 0 : items.length - 1)
    } else if (e.key === 'Enter' && (e.target as HTMLElement).dataset.item !== undefined) {
      e.preventDefault()
      const it = items[k]
      if (!it) return
      if (it.t === 'fold') p.onFold?.(it.fold)
      else open(rowsOf(it).at(-1)!, e.shiftKey)
    }
  }

  const cardsAt = (l: DiffLine | null) => (l ? (saved.get(p.convId) ?? []).filter((x) => x.c.path === p.path && x.key === keyOf(l) && p.cards.has(x.c.id)) : [])
  const gutter = (l: DiffLine | null, i: number | null) =>
    l && i !== null ? (
      <>
        <button type="button" className="dl-no" tabIndex={-1} aria-label={t('diff.addComment', { n: no(l) })}
          onClick={(e) => open(i, e.shiftKey)}>{no(l)}</button>
        <button type="button" className="dl-add" tabIndex={-1} data-testid="diff-comment-add" aria-label={t('diff.addComment', { n: no(l) })}
          onClick={(e) => open(i, e.shiftKey)}>+</button>
      </>
    ) : <span className="dl-no" />
  const sign = (l: DiffLine | null) =>
    p.diff ? (
      <span className="dl-sign" aria-hidden="true">
        {l?.k === '+' ? '+' : l?.k === '-' ? '−' : ''}
      </span>
    ) : null
  const text = (l: DiffLine | null) => (
    <span className="dl-text">
      {l?.k === '+' && <span className="dl-sr">{t('diff.added')}: </span>}
      {l?.k === '-' && <span className="dl-sr">{t('diff.removed')}: </span>}
      {l ? l.text || ' ' : ''}
    </span>
  )
  return (
    <div ref={root} className="dl-lines" role="list" data-split={p.split || undefined} onKeyDown={onKey}>
      {items.map((it, k) => {
        const rows = rowsOf(it)
        const selected = sel && rows.some((i) => i >= lo && i <= hi)
        const showBox = box && sel && rows.includes(hi)
        const props = { 'data-item': k, tabIndex: k === active ? 0 : -1, onFocus: () => setActive(k) }
        let row
        if (it.t === 'fold')
          row = (
            <button type="button" className="dl-fold" {...props} onClick={() => p.onFold?.(it.fold)}>
              {t('diff.fold', { n: it.fold.n })}
            </button>
          )
        else if (it.t === 'line')
          row = (
            <div className="dl" data-k={it.line.k} data-sel={selected || undefined} data-testid="diff-line" {...props}>
              {gutter(it.line, it.i)}
              {sign(it.line)}
              {text(it.line)}
            </div>
          )
        else
          row = (
            <div className="dl" data-sel={selected || undefined} data-testid="diff-line" {...props}>
              <span className="dl-side" data-k={it.l?.k}>{gutter(it.l, it.li)}{sign(it.l)}{text(it.l)}</span>
              <span className="dl-side" data-k={it.r?.k}>{gutter(it.r, it.ri)}{sign(it.r)}{text(it.r)}</span>
            </div>
          )
        const lineAt = it.t === 'line' ? it.line : it.t === 'pair' ? (it.r ?? it.l) : null
        const cards = it.t === 'pair' && it.l && it.l !== it.r ? [...cardsAt(it.l), ...cardsAt(it.r)] : cardsAt(lineAt)
        return (
          <div key={k} className="dl-wrap" role="listitem">
            {row}
            {cards.map(({ c }) => (
              <div key={c.id} className="dl-card" role="note">
                <span className="dl-card-at">{lineLabel(c.from, c.to)}</span>
                <span className="dl-card-text">{c.text}</span>
                <span className="dl-card-state">{t(p.cards.get(c.id) === 'sent' ? 'diff.commentSent' : 'diff.commentQueued')}</span>
              </div>
            ))}
            {showBox && box === 'full' && <p className="dl-full" role="alert">{t('diff.commentFull')}</p>}
            {showBox && box === 'open' && <CommentBox lines={lineLabel(no(picked[0]!), no(picked.at(-1)!))} field={box0} onSave={save} onCancel={close} />}
          </div>
        )
      })}
    </div>
  )
})

/** The inline box: "Comentando em L12–L20", Comentar (Ctrl/⌘+Enter), Cancelar (Esc). */
export function CommentBox(p: { lines: string; field?: Ref<HTMLTextAreaElement>; onSave(text: string): void; onCancel(): void }) {
  const t = useT()
  const [text, setText] = useState('')
  const key = isMac() ? '⌘' : 'Ctrl'
  const over = new TextEncoder().encode(text).length > COMMENT.textBytes
  return (
    <div className="dl-box" data-testid="diff-comment-box">
      <label className="dl-box-at">
        {t('diff.commenting', { lines: p.lines })}
        <textarea ref={p.field} rows={3} value={text} placeholder={t('diff.commentHint')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') e.preventDefault(), e.stopPropagation(), p.onCancel()
            else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) e.preventDefault(), !over && p.onSave(text)
          }} />
      </label>
      <div className="dl-box-actions">
        <button type="button" className="btn" onClick={p.onCancel}>{t('common.cancel')}</button>
        <button type="button" className="btn primary" data-testid="diff-comment-save" disabled={!text.trim() || over}
          title={t('diff.commentKey', { key })} onClick={() => p.onSave(text)}>{t('diff.comment')}</button>
      </div>
    </div>
  )
}
