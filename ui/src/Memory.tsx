// Configurações → Dados → Memória: personal memory facts, valid in every project or only in the one they were learned in.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { EmptyState } from './EmptyState.js'
import { getJson, postJson, useEngineState } from './engine.js'
import { useT } from './i18n.js'
import { BrainIcon, PlusIcon, RotateCcwIcon, SearchIcon, StarIcon, XIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { errorKey } from './status.js'
import { onBrainChanged } from './store.js'

export interface MemoryFactView {
  id: number
  text: string
  author: { kind: 'user' | 'agent'; agentId?: string; conversationId?: string }
  agentId?: string
  projectId?: string
  createdAt: number
  essential: boolean
  updatedAt?: number
  mergedFrom: number
}

interface MemoryListResponse {
  facts: MemoryFactView[]
  cap: number
}

type MemoryFilter = 'all' | 'essential' | 'you' | 'agents'

/** Merges duplicate personal memories via the engine; shared by Settings → Memória and the command palette. */
export async function tidyMemory(): Promise<{ merged?: number; error?: string }> {
  const r = await postJson<{ merged: number }>('/api/memory/tidy', { fuzzy: true })
  if (!r.body) return { error: r.code ?? 'error' }
  return { merged: r.body.merged }
}

/** One owner's memories ('' is the personal one), always current: reloads whenever anything writes to the memory, and drops
 *  an answer a newer request has overtaken, so a fact just added never vanishes behind an older list. */
export function useMemoryFacts(agentId = ''): MemoryListResponse & { reload(): Promise<void> } {
  const [list, setList] = useState<MemoryListResponse>({ facts: [], cap: 200 })
  const asked = useRef(0)
  const reload = useCallback(async () => {
    const mine = ++asked.current
    const r = await getJson<MemoryListResponse>(`/api/memory?agent=${encodeURIComponent(agentId)}`)
    if (r.body && mine === asked.current) setList(r.body)
  }, [agentId])
  useEffect(() => {
    void reload()
    return onBrainChanged((scope) => scope === 'memory' && void reload())
  }, [reload])
  return { ...list, reload }
}

/** Where a fact counts: its project's name and the way to make it count in all of them; nothing for one that already does. */
export function MemoryScope({ fact, onError }: { fact: MemoryFactView; onError(code: string): void }) {
  const t = useT()
  const project = useEngineState()?.projects.find((p) => p.id === fact.projectId)
  if (!fact.projectId) return null
  const everywhere = async () => {
    const r = await postJson<MemoryFactView>('/api/memory/update', { id: fact.id, everywhere: true }) // the open lists reload by themselves
    if (!r.body) onError(r.code ?? 'error')
  }
  return (
    <span className="mem-scope" data-testid="memory-project">
      <span>{project ? t('memory.onlyIn', { name: project.name }) : fact.projectId === 'geral' ? t('memory.onlyLoose') : t('memory.onlyInGone')}</span>
      <button type="button" className="link-btn" data-testid="memory-everywhere" onClick={() => void everywhere()}>{t('memory.everywhere')}</button>
    </span>
  )
}

export function Memory() {
  const t = useT()
  const { lang } = usePrefs()
  const engine = useEngineState()
  const { facts, reload } = useMemoryFacts()
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<MemoryFilter>('all')
  const [lastForgot, setLastForgot] = useState<{ text: string; essential: boolean; projectId?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [tidying, setTidying] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  const add = async (e: FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    setErr(null)
    setNote(null)
    const r = await postJson<MemoryFactView>('/api/memory', { text })
    if (r.body) {
      setDraft('')
      await reload()
    } else setErr(r.code ?? 'error')
    setBusy(false)
  }

  const toggleEssential = async (f: MemoryFactView) => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const r = await postJson<MemoryFactView>('/api/memory/update', { id: f.id, essential: !f.essential })
    if (r.body) await reload()
    else setErr(r.code ?? 'error')
    setBusy(false)
  }

  const remove = async (fact: MemoryFactView) => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const r = await postJson<{ ok: boolean }>('/api/memory/remove', { id: fact.id })
    if (r.code) setErr(r.code)
    else {
      setLastForgot({ text: fact.text, essential: fact.essential, ...(fact.projectId && { projectId: fact.projectId }) })
      await reload()
    }
    setBusy(false)
  }

  const undoForgot = async () => {
    if (!lastForgot || busy) return
    setBusy(true)
    setErr(null)
    const r = await postJson<MemoryFactView>('/api/memory', lastForgot)
    if (r.body) {
      setLastForgot(null)
      await reload()
    } else setErr(r.code ?? 'error')
    setBusy(false)
  }

  const tidy = async () => {
    if (busy || tidying) return
    setTidying(true)
    setErr(null)
    setNote(null)
    const r = await tidyMemory()
    setTidying(false)
    if (r.merged === undefined) {
      setErr(r.error ?? 'error')
      return
    }
    setNote(r.merged > 0 ? t('memory.tidied', { n: r.merged }) : t('memory.tidyNone'))
    await reload()
  }

  const authorOf = (f: MemoryFactView): string => {
    if (f.author.kind === 'user') return t('memory.you')
    const id = f.author.agentId
    if (!id) return t('memory.agent')
    return engine?.agents.find((a) => a.id === id)?.name ?? id
  }

  const dateOf = (ms: number): string =>
    new Date(ms).toLocaleDateString(lang, { day: '2-digit', month: 'short', year: 'numeric' })

  const counts = useMemo(() => {
    let essential = 0
    let you = 0
    let agents = 0
    for (const f of facts) {
      if (f.essential) essential++
      if (f.author.kind === 'user') you++
      else agents++
    }
    return { all: facts.length, essential, you, agents }
  }, [facts])

  const qLower = query.trim().toLowerCase()
  const filtered = useMemo(() => {
    return facts.filter((f) => {
      if (filter === 'essential' && !f.essential) return false
      if (filter === 'you' && f.author.kind !== 'user') return false
      if (filter === 'agents' && f.author.kind === 'user') return false
      if (qLower && !f.text.toLowerCase().includes(qLower)) return false
      return true
    })
  }, [facts, filter, qLower])

  const isFiltered = filter !== 'all' || qLower.length > 0

  return (
    <section className="card mem-panel">
      <header className="mem-head">
        <div className="mem-head-left">
          <span className="mem-count-pill">{facts.length}</span>
        </div>
        <button
          className="btn mem-tidy-btn"
          type="button"
          data-testid="memory-tidy"
          disabled={busy || tidying || facts.length < 2}
          onClick={() => void tidy()}
        >
          {tidying ? t('memory.tidying') : t('memory.tidy')}
        </button>
      </header>

      <div className="mem-toolbar">
        <div className="mem-filters" role="group" aria-label={t('memory.title')}>
          {(['all', 'essential', 'you', 'agents'] as const).map((k) => (
            <button
              key={k}
              type="button"
              className="mem-filter"
              aria-pressed={filter === k}
              onClick={() => setFilter(k)}
            >
              <span>{t(`memory.filter.${k}`)}</span>
              <span className="mem-filter-n">{counts[k]}</span>
            </button>
          ))}
        </div>
        <label className="search-box mem-search">
          <SearchIcon size={14} />
          <input
            type="search"
            value={query}
            placeholder={t('memory.searchPh')}
            aria-label={t('memory.searchPh')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      {err && <p className="pop-error mem-msg" role="alert">{t(errorKey(err))}</p>}
      {note && <p className="muted mem-msg" role="status">{note}</p>}

      <div className="mem-list">
        {filtered.length > 0 ? (
          filtered.map((f) => (
            <div key={f.id} className="mem-row" data-testid="memory-item" data-essential={f.essential || undefined}>
              <button
                type="button"
                className="icon-btn mem-star"
                aria-pressed={f.essential}
                aria-label={t(f.essential ? 'memory.unstar' : 'memory.star')}
                title={t(f.essential ? 'memory.unstar' : 'memory.star')}
                disabled={busy}
                onClick={() => void toggleEssential(f)}
              >
                <StarIcon size={15} filled={f.essential} />
              </button>
              <div className="mem-body">
                <div className="mem-text">{f.text}</div>
                <div className="muted mem-meta">
                  <span>{authorOf(f)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{dateOf(f.createdAt)}</span>
                  {f.essential && <span className="mem-badge">{t('memory.essentialBadge')}</span>}
                  {f.projectId && <span aria-hidden="true">·</span>}
                  <MemoryScope fact={f} onError={setErr} />
                </div>
              </div>
              <button
                type="button"
                className="icon-btn mem-rm"
                aria-label={t('common.remove')}
                title={t('common.remove')}
                disabled={busy}
                onClick={() => void remove(f)}
              >
                <XIcon size={14} />
              </button>
            </div>
          ))
        ) : (
          <EmptyState
            bare
            compact
            icon={isFiltered ? <SearchIcon size={16} /> : <BrainIcon size={16} />}
            meta={isFiltered ? `0 / ${facts.length}` : undefined}
            title={isFiltered ? t('memory.noHits') : t('memory.empty')}
            variant={isFiltered ? 'no-results' : 'first-use'}
            actionLabel={isFiltered ? t('empty.clearFilters') : undefined}
            onAction={isFiltered ? () => { setFilter('all'); setQuery('') } : undefined}
          />
        )}
      </div>

      <form className="mem-add" onSubmit={add}>
        <span className="mem-add-icon" aria-hidden="true"><PlusIcon size={14} /></span>
        <input
          type="text"
          className="mem-input"
          data-testid="memory-add"
          maxLength={500}
          placeholder={t('memory.addPh')}
          aria-label={t('memory.addPh')}
          value={draft}
          onChange={(e) => (setDraft(e.target.value), setErr(null))}
        />
        <button className="btn primary mem-add-btn" type="submit" disabled={busy || !draft.trim()}>
          {t('memory.add')}
        </button>
      </form>

      {lastForgot && (
        <div className="mem-undo-tray" role="status" aria-live="polite">
          <span className="mem-undo-text">{t('memory.forgot', { text: lastForgot.text })}</span>
          <button type="button" className="btn mem-undo-btn" disabled={busy} onClick={() => void undoForgot()}>
            <RotateCcwIcon size={13} />
            <span>{t('common.undo')}</span>
          </button>
        </div>
      )}
    </section>
  )
}
