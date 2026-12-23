// The agent's questions, answered in the composer: one question at a time (1 de N), options by click or keys 1–9,
// a free answer in the composer field (with attachments), a review step when there is more than one question.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { optionKey } from '../../shared/chat/keys.js'
import { optionLetter, orderOptions, recommendedOf } from '../../shared/chat/question.js'
import { guestMustWait } from '../../shared/share.js'
import type { AnswerView, AttachmentView, AttentionView, Level, QuestionView } from '../../shared/views.js'
import { useT } from './i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from './icons.js'
import { answerQuestion, type ConvMeta, useStore } from './store.js'

const ADVANCE_MS = 200
const isEditable = (el: EventTarget | null): boolean => el instanceof HTMLElement && !!el.closest('input, textarea, select, [contenteditable="true"]')

/** The oldest pending question of the conversation that came with structured questions. */
export const pendingQuestion = (c: ConvMeta | undefined): AttentionView | null =>
  Object.values(c?.attention ?? {}).filter((a) => a.kind === 'question' && a.state === 'pending' && a.questions?.length)
    .sort((a, b) => a.expiresAt - b.expiresAt)[0] ?? null

/** This person is a guest who only watches this request: the project's owner decides it (the engine refuses anyone else). */
export const useWaitsOwner = (agentId: string | undefined, kind: AttentionView['kind'], level: Level | undefined): boolean => useStore((s) => {
  const g = s.state?.caller?.guest
  return !!g && guestMustWait(g, s.state?.agents.find((a) => a.id === agentId)?.peer?.personId, kind, level)
})

type Local = { id: string; i: number; choices: Record<string, string[]>; texts: Record<string, string>; collapsed: boolean
  files: AttachmentView[]; sending: boolean }
const fresh = (id: string): Local => ({ id, i: 0, choices: {}, texts: {}, collapsed: false, files: [], sending: false })

/** Half-written answers, by request: leaving the chat or reloading the window keeps them. */
const HALF = 'openwizard.asks'
const half = new Map<string, Local>((() => {
  try {
    return JSON.parse(sessionStorage.getItem(HALF) ?? '[]') as [string, Local][]
  } catch {
    return []
  }
})())
function keepHalf(x: Local, done = false): void {
  half.delete(x.id)
  if (!done) half.set(x.id, { ...x, sending: false })
  if (half.size > 20) half.delete(half.keys().next().value!) // requests that closed elsewhere
  try {
    sessionStorage.setItem(HALF, JSON.stringify([...half]))
  } catch {
    // storage blocked: this page remembers them
  }
}
const begin = (id: string): Local => half.get(id) ?? fresh(id)

export type Ask = ReturnType<typeof useAsk>

/** State and actions of the question panel; the composer routes its field, keys and attachments here while it waits. */
export function useAsk(a: AttentionView | null, focus: () => void) {
  const [st, setSt] = useState<Local>(() => begin(a?.id ?? ''))
  const s = st.id === (a?.id ?? '') ? st : begin(a?.id ?? '') // a new question starts clean
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const latest = useRef(s)
  latest.current = s
  useEffect(() => () => clearTimeout(timer.current), [])
  const qs: QuestionView[] = a?.questions ?? []
  const n = qs.length
  const review = n > 1 && s.i >= n
  const q = review ? null : (qs[s.i] ?? null)
  const set = (fn: (x: Local) => Local) => { // synchronous: a timer or a quick second key reads the newest state
    latest.current = fn(latest.current)
    setSt(latest.current)
    if (latest.current.id) keepHalf(latest.current)
  }
  const answersOf = (x: Local): AnswerView[] => qs.map((qq) => ({ id: qq.id, choices: x.choices[qq.id] ?? [],
    ...(x.texts[qq.id]?.trim() ? { text: x.texts[qq.id]!.trim() } : {}) }))
  const answered = (x: Local, qq: QuestionView) => !!x.choices[qq.id]?.length || !!x.texts[qq.id]?.trim()

  async function submit() {
    const x = latest.current
    if (!a || x.sending || !qs.some((qq) => answered(x, qq))) return
    set((y) => ({ ...y, sending: true }))
    // Only the answered ones: the engine refuses an empty entry, and each adapter treats a missing question as skipped.
    const r = await answerQuestion(a.id, 'allow', answersOf(x).filter((y) => y.choices.length || y.text), x.files.map((f) => f.id))
    if (latest.current.id === a.id) set((y) => ({ ...y, sending: false }))
    if (r?.ok) keepHalf(x, true)
    focus()
  }
  /** Próxima pergunta, the review step, or send (one question, or on the review step). */
  function next() {
    clearTimeout(timer.current)
    const x = latest.current
    if (n === 1 || x.i >= n) return void submit()
    set((y) => ({ ...y, i: y.i + 1 }))
    focus()
  }
  function pick(k: number) { // k: 0-based displayed option index of the current question
    const x = latest.current
    const cur = qs[x.i]
    const label = cur ? orderOptions(cur.options)[k]?.rawLabel : undefined
    if (!cur || label === undefined) return
    clearTimeout(timer.current)
    const had = x.choices[cur.id] ?? []
    const choices = cur.multi ? (had.includes(label) ? had.filter((l) => l !== label) : [...had, label]) : [label]
    set((y) => ({ ...y, choices: { ...y.choices, [cur.id]: choices } }))
    if (!cur.multi) timer.current = setTimeout(next, ADVANCE_MS)
  }
  return {
    a, qs, n, q, review, i: s.i, st: s,
    active: !!a, // a question waits (collapsed or not): the field answers it, never steers
    open: !!a && !s.collapsed,
    text: q ? (s.texts[q.id] ?? '') : '',
    setText: (v: string) => q && set((y) => ({ ...y, texts: { ...y.texts, [q.id]: v } })),
    files: s.files,
    setFiles: (fn: (l: AttachmentView[]) => AttachmentView[]) => set((y) => ({ ...y, files: fn(y.files) })),
    go: (i: number) => (clearTimeout(timer.current), set((y) => ({ ...y, i: Math.max(0, Math.min(i, n > 1 ? n : 0)) })), focus()),
    collapse: (on: boolean) => (set((y) => ({ ...y, collapsed: on })), focus()),
    canSend: qs.some((qq) => answered(s, qq)),
    isLast: n === 1 || review,
    pick, next, submit,
    focusInput: focus,
    skip: async () => {
      if (!a) return
      if ((await answerQuestion(a.id, 'deny'))?.ok) keepHalf(s, true)
      focus()
    },
  }
}

export function Questions({ ask }: { ask: Ask }) {
  const t = useT()
  const [said, setSaid] = useState('')
  const seen = useRef(new Set<string>())
  const askRef = useRef(ask)
  askRef.current = ask
  const first = ask.qs[0]?.text ?? ''
  useEffect(() => { // "Resposta necessária. {pergunta}" once per request
    if (!ask.a || seen.current.has(ask.a.id)) return
    seen.current.add(ask.a.id)
    setSaid(t('ask.announce', { question: first }))
  }, [ask.a?.id])
  useEffect(() => { // A..Z and 1..9 pick the nth displayed option (last letter focuses free-text) when focus is outside editable fields
    if (!ask.open || !ask.q) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || isEditable(e.target) || document.querySelector('dialog[open]')) return
      const cur = askRef.current
      if (!cur.open || !cur.q) return
      const k = optionKey(e, true)
      if (k && k <= cur.q.options.length) {
        e.preventDefault()
        cur.pick(k - 1)
        return
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[a-z]$/i.test(e.key)) {
        const idx = e.key.toUpperCase().charCodeAt(0) - 65
        if (idx >= 0 && idx < cur.q.options.length) {
          e.preventDefault()
          cur.pick(idx)
        } else if (idx === cur.q.options.length) {
          e.preventDefault()
          cur.focusInput()
        }
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [ask.open, ask.q?.id])
  if (!ask.a) return null
  const live = <span className="tl-sr" aria-live="assertive">{said}</span>
  if (ask.st.collapsed)
    return (
      <div className="qa qa-collapsed" data-testid="question">
        {live}
        <button type="button" className="qa-chip" onClick={() => ask.collapse(false)}>
          <span className="qa-dot" aria-hidden="true" />{t('ask.chip')}
        </button>
      </div>
    )
  const { q, n, i } = ask
  const chosen = q ? (ask.st.choices[q.id] ?? []) : []
  const ordered = q ? orderOptions(q.options) : []
  const textId = `qa-text-${ask.a.id}`
  const onOpts = (e: KeyboardEvent<HTMLDivElement>) => { // arrows move between options
    const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
    if (!dir) return
    e.preventDefault()
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-testid=question-option], [data-testid=question-other]')]
    const at = all.indexOf(document.activeElement as HTMLElement)
    all[(at + (dir > 0 ? 1 : all.length - 1)) % all.length]?.focus()
  }
  return (
    <div className="qa" data-testid="question" role="group" aria-labelledby={q ? textId : undefined} aria-label={q ? undefined : t('ask.review')}>
      {live}
      <div className="qa-head">
        <span className="qa-dot" aria-hidden="true" />
        <span className="qa-needed">{t('ask.needed')}</span>
        {n > 1 && <span className="qa-of">{ask.review ? t('ask.reviewStep') : t('ask.of', { i: i + 1, n })}</span>}
        <span className="cmp-gap" />
        {n > 1 && <>
          <button type="button" className="icon-btn qa-nav qa-prev" aria-label={t('ask.prev')} title={t('ask.prev')} disabled={i === 0} onClick={() => ask.go(i - 1)}>
            <ChevronRightIcon size={14} />
          </button>
          <button type="button" className="icon-btn qa-nav" aria-label={t('ask.next')} title={t('ask.next')} disabled={ask.review} onClick={() => ask.go(i + 1)}>
            <ChevronRightIcon size={14} />
          </button>
        </>}
        <button type="button" className="icon-btn qa-nav" aria-label={t('ask.collapse')} title={t('ask.collapse')} onClick={() => ask.collapse(true)}>
          <ChevronDownIcon size={14} />
        </button>
      </div>
      {q ? (<>
        {q.header && <span className="qa-pill">{q.header}</span>}
        <p className="qa-text" id={textId}>{q.text}</p>
        <div className="qa-opts" role={q.multi ? 'group' : 'radiogroup'} aria-labelledby={textId} onKeyDown={onOpts}>
          {ordered.map((o, k) => {
            const on = chosen.includes(o.rawLabel)
            return (
              <button key={k} type="button" className="qa-opt" data-testid="question-option"
                data-recommended={o.recommended ? '' : undefined} data-danger={o.destructive ? '' : undefined}
                role={q.multi ? 'checkbox' : 'radio'} aria-checked={on} onClick={() => ask.pick(k)}>
                <kbd className="qa-num" aria-hidden="true">{optionLetter(k)}</kbd>
                <span className="qa-label">
                  <span className="qa-label-row">
                    <span>{o.label}</span>
                    {o.recommended && <span className="qa-rec" data-testid="q-recommended">{t('ask.recommended')}</span>}
                  </span>
                  {o.option.description && <span className="qa-desc">{o.option.description}</span>}
                </span>
                {on && <CheckIcon size={14} />}
              </button>
            )
          })}
          <button type="button" className="qa-opt qa-opt-other" data-testid="question-other" onClick={() => ask.focusInput()}>
            <kbd className="qa-num" aria-hidden="true">{optionLetter(ordered.length)}</kbd>
            <span className="qa-label"><span>{t('ask.other')}</span></span>
          </button>
        </div>
      </>) : (
        <div className="qa-review" data-testid="question-review">
          <p className="qa-text">{t('ask.review')}</p>
          <ul>
            {ask.qs.map((qq, k) => {
              const ans = [...(ask.st.choices[qq.id] ?? []).map((c) => recommendedOf(c).label), ask.st.texts[qq.id]?.trim()].filter(Boolean).join(', ')
              return (
                <li key={qq.id}>
                  <button type="button" className="qa-rev" aria-label={t('ask.change', { question: qq.text })} onClick={() => ask.go(k)}>
                    <span className="qa-rev-q">{qq.text}</span>
                    <span className={ans ? 'qa-rev-a' : 'qa-rev-a qa-none'}>{ans || t('ask.none')}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <div className="qa-foot">
        <button type="button" className="link-btn qa-skip" data-testid="question-skip" onClick={() => void ask.skip()}>{t('ask.skip')}</button>
        <button type="button" className="btn primary qa-next" data-testid="question-next" aria-disabled={(ask.isLast && !ask.canSend) || ask.st.sending}
          onClick={ask.next}>
          {ask.isLast ? t(n > 1 ? 'ask.sendAll' : 'ask.sendOne') : t('ask.next')}
        </button>
      </div>
    </div>
  )
}
