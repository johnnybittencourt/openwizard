// Guia: a tour of the change written by an agent, stop by stop, in reading order, with the one call a maintainer must make at each.
// The writing runs in the engine (a read-only agent over a scratch checkout of the head); this tab starts it, shows its progress
// and, once ready, the tour. A tour written before the latest push says so and offers a rewrite.
import { useEffect, useRef, useState } from 'react'
import { excerptLines, type Guide, type GuideStop, type PullDetail } from '../../shared/pulls.js'
import type { DiffLine } from '../../shared/chat/diff.js'
import type { Key } from '../../shared/i18n/index.js'
import { EmptyState } from './EmptyState.js'
import { Markdown } from './Markdown.js'
import { AlertIcon, BackIcon, ChevronRightIcon, PullRequestIcon } from './icons.js'
import { errKey, PullSkeleton, Spinner, usePullT as useT } from './PullBits.js'
import { usePatch, useGuideResult, write, type Ref } from './pullsApi.js'
import { toast } from './store.js'

export type GuideState = ReturnType<typeof useGuide>

/** Lives with the open pull request, not with the tab: the toast that says the tour is ready arrives wherever the person is. */
export function useGuide(ref: Ref, title: string | null) {
  const t = useT()
  const fast = useRef(false)
  const q = useGuideResult(ref, fast.current)
  const [starting, setStarting] = useState(false)
  const watch = useRef<{ at: string | null; failed: string | null } | null>(null)
  const data = q.data
  const running = starting || data?.run?.state === 'running'
  fast.current = running
  const readyAt = data?.guide?.generatedAt ?? null
  const failedAt = data?.run?.state === 'failed' ? data.run.failedAt : null
  useEffect(() => {
    const w = watch.current
    if (!w || running) return
    if (readyAt && readyAt !== w.at) (watch.current = null, toast({ text: t('pull.guide.ready', { title: title ?? `#${ref.number}` }) }))
    else if (failedAt && failedAt !== w.failed) (watch.current = null, toast({ text: t('pull.guide.failed') }))
  }, [readyAt, failedAt, running, t, title, ref.number])
  const start = async () => {
    if (running) return
    watch.current = { at: readyAt, failed: failedAt }
    setStarting(true)
    const f = await write('guide', ref)
    setStarting(false)
    if (f) {
      watch.current = null
      toast({ text: t(errKey(f.code)), ...(f.text ? { error: f.text } : {}) })
    }
    await q.refresh()
  }
  return { data, error: q.error, loading: data === null && q.busy, running, start }
}

export function PullGuide({ d, guide, onOpenFile }: { d: PullDetail; guide: GuideState; onOpenFile(path: string): void }) {
  const t = useT()
  const { data, running } = guide
  const g = data?.guide ?? null
  const run = data?.run ?? null
  const stale = g !== null && data?.currentHeadSha != null && data.currentHeadSha !== g.headSha
  const failure = run?.state === 'failed' && run.headSha === data?.currentHeadSha ? run.detail : null
  const writeButton = (label: Key, primary = true) => (
    <button type="button" className={`btn${primary ? ' pull-primary' : ' pull-secondary'}`} data-testid="pull-guide-write" disabled={running} onClick={() => void guide.start()}>
      {running ? <><Spinner />{t('pull.guide.reading')}</> : t(label)}
    </button>
  )
  if (!g) {
    if (guide.loading) return <PullSkeleton rows={3} label={t('common.loading')} />
    return (
      <div className="pull-guide-empty-wrap">
        <EmptyState
          icon={failure ? <AlertIcon size={20} /> : <PullRequestIcon size={20} />}
          title={running ? t('pull.guide.writing') : failure ? t('pull.guide.couldNot') : t('pull.guide.none')}
          hint={running ? t('pull.guide.writingDesc') : failure ? t('pull.guide.failHint') : guide.error ? t(errKey(guide.error.code)) : t('pull.guide.desc')}
          variant={failure ? 'error' : 'first-use'}
          testid="pull-guide-empty"
          action={writeButton(failure ? 'pull.guide.again' : 'pull.guide.write')}
        />
        {failure && !running && <details className="pull-error-details"><summary>{t('pull.details')}</summary><pre className="pull-pre">{failure}</pre></details>}
      </div>
    )
  }
  return (
    <div className="pull-guide" data-testid="pull-guide">
      {(stale || failure || running) && (
        <div className="pull-note">
          <span>{running ? t('pull.guide.rewriting') : failure ? t('pull.guide.rewriteFailed') : t('pull.guide.stale')}</span>
          {!running && writeButton('pull.guide.rewrite', false)}
        </div>
      )}
      {failure && !running && <details><summary>{t('pull.details')}</summary><pre className="pull-pre">{failure}</pre></details>}
      <Tour d={d} guide={g} onOpenFile={onOpenFile} />
    </div>
  )
}

function Tour({ d, guide, onOpenFile }: { d: PullDetail; guide: Guide; onOpenFile(path: string): void }) {
  const t = useT()
  const [i, setI] = useState(0)
  const ref: Ref = { repo: d.repo, number: d.number }
  const patch = usePatch(ref, null, d.headSha)
  const stop = guide.stops[Math.min(i, guide.stops.length - 1)]
  if (!stop) return <EmptyState icon={<PullRequestIcon size={18} />} title={t('pull.guide.empty')} variant="first-use" compact />
  const go = (n: number) => setI(Math.max(0, Math.min(guide.stops.length - 1, n)))
  return (
    <div className="pull-tour" tabIndex={-1} onKeyDown={(e) => { if (e.target instanceof HTMLTextAreaElement) return; if (e.key === 'ArrowRight' || e.key === 'j') go(i + 1); else if (e.key === 'ArrowLeft' || e.key === 'k') go(i - 1) }}>
      <ol className="pull-rail" aria-label={t('pull.guide.stops')}>
        {guide.stops.map((s, k) => (
          <li key={k}>
            <button type="button" className="pull-rail-stop" aria-current={k === i ? 'step' : undefined} data-attention={s.attention?.kind} title={s.title} onClick={() => go(k)}>
              <span className="pull-rail-n">{k + 1}</span><span className="pull-rail-title">{s.title}</span>
            </button>
          </li>
        ))}
      </ol>
      <StopView stop={stop} patch={patch.data?.files ?? null} onOpenFile={onOpenFile} />
      <nav className="pull-tour-nav">
        <button type="button" className="btn pull-secondary" disabled={i === 0} onClick={() => go(i - 1)}><BackIcon size={13} />{t('pull.guide.prev')}</button>
        <span className="muted pull-tour-of">{t('pull.guide.of', { n: i + 1, total: guide.stops.length })}</span>
        <button type="button" className="btn pull-primary" disabled={i >= guide.stops.length - 1} onClick={() => go(i + 1)}>{t('pull.guide.next')}<ChevronRightIcon size={13} /></button>
      </nav>
    </div>
  )
}

function StopView({ stop, patch, onOpenFile }: { stop: GuideStop; patch: { path: string; patch: string }[] | null; onOpenFile(path: string): void }) {
  const t = useT()
  return (
    <article className="pull-stop" data-testid="pull-guide-stop">
      <h3>{stop.title}</h3>
      <Markdown text={stop.summary} />
      {stop.attention && <p className="pull-attention" data-kind={stop.attention.kind}><strong>{t(`pull.guide.attention.${stop.attention.kind}` as Key)}</strong> {stop.attention.note}</p>}
      {stop.excerpts.map((x, k) => {
        const file = patch?.find((f) => f.path === x.path)
        const lines: DiffLine[] = file ? excerptLines(file.patch, x.side, x.start, x.end) : []
        const notes = stop.notes.filter((n) => n.path === x.path && n.line >= x.start && n.line <= x.end)
        return (
          <figure key={k} className="pull-excerpt">
            <figcaption>
              <button type="button" className="pull-thread-path" onClick={() => onOpenFile(x.path)} title={t('pull.guide.openFile')}>{x.path}:{x.start}–{x.end}</button>
              {x.caption && <span className="muted"> {x.caption}</span>}
            </figcaption>
            <div className="pull-excerpt-body">
              {!patch ? <p className="muted">{t('common.loading')}</p> : !lines.length ? <p className="muted">{t('pull.guide.noLines')}</p>
                : <div className="dl-lines" role="list">{lines.map((l, n) => {
                  const at = x.side === 'new' ? l.b : l.a
                  return (
                    <div key={n} role="listitem">
                      <div className="dl" data-k={l.k}><span className="dl-no">{l.a ?? ''}</span><span className="dl-no">{l.b ?? ''}</span><span className="dl-text">{l.text || ' '}</span></div>
                      {notes.filter((nt) => nt.line === at).map((nt, m) => <div key={m} className="pull-note-card"><strong>{nt.title}</strong> {nt.body}</div>)}
                    </div>
                  )
                })}</div>}
            </div>
          </figure>
        )
      })}
      {stop.files.length > 0 && (
        <ul className="pull-stop-files">
          {stop.files.map((f) => <li key={f.path}><button type="button" className="pull-thread-path" onClick={() => onOpenFile(f.path)}>{f.path}</button>{f.note && <span className="muted"> {f.note}</span>}</li>)}
        </ul>
      )}
      {stop.questions.length > 0 && <ul className="pull-questions">{stop.questions.map((q, k) => <li key={k}>{q}</li>)}</ul>}
    </article>
  )
}
