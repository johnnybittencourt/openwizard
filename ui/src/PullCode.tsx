// Código: the change file by file, in the order to read it (what a file imports first, tests beside their source, generated files
// last), each with a "visto" mark that GitHub keeps for the signed-in account, the review threads on their lines, and inline comments
// that wait here until the review is sent with its verdict.
import { useEffect, useMemo, useRef, useState } from 'react'
import { isViewed, orderFiles, settleViewed, type PullDetail, type PullThread, type Verdict, type ViewedState } from '../../shared/pulls.js'
import { lineLabel as label, parsePatch, type DiffLine, type Hunk } from '../../shared/chat/diff.js'
import { CommentBox } from './Diff.js'
import { EmptyState } from './EmptyState.js'
import { AlertIcon, CheckIcon, ChevronRightIcon, CopyIcon, FileDiffIcon, SearchIcon, XIcon } from './icons.js'
import { openExternal, PullSkeleton, usePullT as useT } from './PullBits.js'
import { ThreadCard } from './PullDetail.js'
import { addPending, clearPending, removePending, usePatch, usePending, useViewed, write, type FilePatchView, type PendingComment, type Ref } from './pullsApi.js'
import { SelectMenu } from './SelectMenu.js'
import { Switch } from './Settings.js'
import { copyText, toast } from './store.js'

type Mark = Map<string, boolean>

/** Presses show at once; they are sent together after a short pause, and stay until GitHub's own answer has caught up. */
function useViewedMarks(ref: Ref, files: readonly { path: string; state: ViewedState }[] | null, refresh: () => Promise<void>) {
  const t = useT()
  const [overlay, setOverlay] = useState<ReadonlyMap<string, boolean>>(new Map())
  const queued = useRef<Mark>(new Map())
  const flying = useRef(new Set<string>())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const states = useMemo(() => new Map((files ?? []).map((f) => [f.path, f.state] as const)), [files])
  // GitHub's answer arrives from outside and retires the presses it already agrees with
  useEffect(() => { setOverlay((o) => settleViewed(o, states, new Set([...queued.current.keys(), ...flying.current]))) }, [states])
  const flush = async () => {
    timer.current = null
    const batch = [...queued.current].map(([path, viewed]) => ({ path, viewed }))
    if (!batch.length) return
    queued.current = new Map()
    batch.forEach((b) => flying.current.add(b.path))
    const f = await write('viewed', { ...ref, files: batch })
    batch.forEach((b) => flying.current.delete(b.path))
    if (f) toast({ text: t('pull.viewedFailed') })
    await refresh()
    // The write is over and the answer after it is in: a press that is still the last word on its file has done its job.
    setOverlay((o) => { const n = new Map(o); for (const b of batch) if (!queued.current.has(b.path) && n.get(b.path) === b.viewed) n.delete(b.path); return n })
  }
  useEffect(() => () => { if (timer.current) { clearTimeout(timer.current); void flush() } }, [])
  return {
    states,
    viewed: (path: string) => isViewed(path, states, overlay),
    press(list: readonly { path: string; viewed: boolean }[]) {
      for (const p of list) queued.current.set(p.path, p.viewed)
      setOverlay((o) => { const n = new Map(o); for (const p of list) n.set(p.path, p.viewed); return n })
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => void flush(), 400)
    },
  }
}

const changedLines = (patch: string): string[] => patch.split('\n').filter((l) => (l[0] === '+' || l[0] === '-') && !l.startsWith('+++') && !l.startsWith('---')).map((l) => l.slice(1))
const side = (l: DiffLine): 'left' | 'right' => (l.k === '-' ? 'left' : 'right')
const lineNo = (l: DiffLine): number => (l.k === '-' ? l.a : l.b) ?? 0

export function PullCode({ d, file, onFile, onChanged }: { d: PullDetail; file: string | null; onFile(p: string | null): void; onChanged(): void }) {
  const t = useT()
  const ref: Ref = { repo: d.repo, number: d.number }
  const [commit, setCommit] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [hideViewed, setHideViewed] = useState(false)
  const [open, setOpen] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [reviewing, setReviewing] = useState(false)
  const patch = usePatch(ref, commit, d.headSha)
  const viewedQ = useViewed(ref)
  const marks = useViewedMarks(ref, viewedQ.data?.files ?? null, viewedQ.refresh)
  const pending = usePending(ref)
  const whole = commit === null
  const list = patch.data?.files ?? null
  const ordered = useMemo(() => {
    if (!list) return []
    const by = new Map(list.map((f) => [f.path, f] as const))
    return orderFiles(list.map((f) => ({ path: f.path, lines: changedLines(f.patch) }))).flatMap((p) => by.get(p) ?? [])
  }, [list])
  const needle = q.trim().toLowerCase()
  const shown = ordered.filter((f) => (!needle || f.path.toLowerCase().includes(needle)) && !(hideViewed && whole && marks.viewed(f.path)))
  const seen = whole ? ordered.filter((f) => marks.viewed(f.path)).length : 0
  const isOpen = (f: FilePatchView) => open.get(f.path) ?? !(whole && marks.viewed(f.path))
  const setFileOpen = (path: string, v: boolean) => setOpen((o) => new Map(o).set(path, v))
  const roots = useRef(new Map<string, HTMLElement | null>())
  useEffect(() => {
    if (!file || !list) return
    setOpen((o) => (o.get(file) === true ? o : new Map(o).set(file, true)))
    requestAnimationFrame(() => roots.current.get(file)?.scrollIntoView({ block: 'start' }))
  }, [file, list])
  const commitOptions = useMemo(() => [
    { value: '', label: t('pull.allChanges') },
    ...[...d.commits].reverse().map((c) => ({ value: c.oid, label: `${c.oid.slice(0, 7)} ${c.headline.slice(0, 48)}` })),
  ], [d.commits, t])
  if (patch.error && !list) {
    return (
      <div className="pull-code-empty">
        <EmptyState
          icon={<AlertIcon size={20} />}
          title={t(patch.error.code === 'too_large' ? 'pull.err.too_large' : 'pull.err.other')}
          variant="error"
          onAction={() => void patch.refresh()}
          compact
        />
      </div>
    )
  }
  if (!list) return <PullSkeleton rows={3} label={t('common.loading')} />
  if (patch.data?.tooLarge) {
    return (
      <div className="pull-code-empty">
        <EmptyState
          icon={<AlertIcon size={20} />}
          title={t('pull.err.too_large')}
          variant="error"
          actionLabel={t('pull.openGithub')}
          onAction={() => openExternal(`${d.url}/files`)}
          compact
        />
      </div>
    )
  }
  return (
    <div className="pull-code" data-testid="pull-code">
      <div className="pull-code-toolbar">
        <div className="pull-code-row1">
          <SelectMenu<string>
            value={commit ?? ''}
            options={commitOptions}
            onChange={(v) => setCommit(v || null)}
            label={t('pull.commitPick')}
            testid="pull-commit"
            className="pull-commit-select"
            align="left"
            width={280}
          />
          <label className="pull-code-filter">
            <SearchIcon size={13} />
            <input type="search" value={q} placeholder={t('pull.filterFiles')} aria-label={t('pull.filterFiles')} onChange={(e) => setQ(e.target.value)} />
          </label>
          {whole && (
            <label className="pull-switch-wrap">
              <Switch testid="pull-hide-viewed" label={t('pull.hideViewed')} on={hideViewed} onChange={setHideViewed} />
              <span>{t('pull.hideViewed')}</span>
            </label>
          )}
        </div>
        {whole && (ordered.length > 0 || d.canComment) && (
          <div className="pull-code-row2">
            {ordered.length > 0 && (
              <div className="pull-progress" data-testid="pull-progress">
                <span className="pull-progress-bar" aria-hidden="true"><span style={{ width: `${(seen / ordered.length) * 100}%` }} /></span>
                <span className="muted pull-progress-text">{t('pull.viewedOf', { seen, total: ordered.length })}</span>
              </div>
            )}
            <div className="pull-code-actions">
              {ordered.length > 0 && (
                seen < ordered.length ? (
                  <button type="button" className="link-btn pull-mark-btn" onClick={() => marks.press(ordered.filter((f) => !marks.viewed(f.path)).map((f) => ({ path: f.path, viewed: true })))}>{t('pull.markAll')}</button>
                ) : (
                  <button type="button" className="link-btn pull-mark-btn" onClick={() => marks.press(ordered.filter((f) => marks.viewed(f.path)).map((f) => ({ path: f.path, viewed: false })))}>{t('pull.unmarkAll')}</button>
                )
              )}
              {d.canComment && (
                <button type="button" className="btn pull-primary pull-review-btn" data-testid="pull-review-open" aria-expanded={reviewing} onClick={() => setReviewing(!reviewing)}>
                  {t('pull.finishReview', { n: pending.length })}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      {patch.data?.truncated && <p className="pull-note">{t('pull.patchCut')} <button type="button" className="link-btn" onClick={() => openExternal(`${d.url}/files`)}>{t('pull.openGithub')}</button></p>}
      {reviewing && <ReviewForm d={d} pending={pending} onDone={() => (setReviewing(false), onChanged())} onCancel={() => setReviewing(false)} />}
      {!ordered.length && <EmptyState icon={<FileDiffIcon size={18} />} title={t('pull.noFiles')} variant="first-use" compact />}
      {ordered.length > 0 && !shown.length && <EmptyState icon={<SearchIcon size={18} />} title={t('panel.noMatch')} variant="no-results" compact />}
      {shown.map((f) => (
        <FileBlock key={f.path} f={f} d={d} ref0={ref} whole={whole} open={isOpen(f)} viewed={whole && marks.viewed(f.path)} changedSince={whole && marks.states.get(f.path) === 'dismissed'}
          pending={pending} anchor={(el) => void roots.current.set(f.path, el)} active={file === f.path}
          onToggle={() => { setFileOpen(f.path, !isOpen(f)); if (file === f.path) onFile(null) }}
          onViewed={(v) => { marks.press([{ path: f.path, viewed: v }]); setFileOpen(f.path, !v) }} onChanged={onChanged} />
      ))}
    </div>
  )
}

function FileBlock({ f, d, ref0, whole, open, viewed, changedSince, pending, anchor, active, onToggle, onViewed, onChanged }: { f: FilePatchView; d: PullDetail; ref0: Ref; whole: boolean
  open: boolean; viewed: boolean; changedSince: boolean; pending: PendingComment[]; anchor(el: HTMLElement | null): void; active: boolean; onToggle(): void; onViewed(v: boolean): void; onChanged(): void }) {
  const t = useT()
  const slash = f.path.lastIndexOf('/')
  const parsed = useMemo(() => (open ? parsePatch(f.patch) : null), [open, f.patch])
  return (
    <section className="fb" ref={anchor} data-reviewed={viewed || undefined} data-active={active || undefined} data-testid="pull-file">
      <header className="fb-head">
        <button type="button" className="fb-toggle" aria-expanded={open} onClick={onToggle} title={f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path}>
          <ChevronRightIcon size={14} />
          <span className="pull-file-status" data-status={f.status} title={t(`pull.file.${f.status}` as 'pull.file.added')}>{f.status === 'added' ? 'A' : f.status === 'deleted' ? 'D' : f.status === 'renamed' ? 'R' : 'M'}</span>
          <span className="fb-path">{slash > 0 && <span className="fb-dir">{f.path.slice(0, slash + 1)}</span>}<span className="fb-name">{f.path.slice(slash + 1)}</span></span>
        </button>
        <span className="pull-stat muted"><span className="add">+{f.additions}</span> <span className="del">−{f.deletions}</span></span>
        {changedSince && <span className="badge pull-since" title={t('pull.changedSinceTip')}>{t('pull.changedSince')}</span>}
        <button type="button" className="icon-btn fb-copy" aria-label={t('panel.copyPath')} title={t('panel.copyPath')} onClick={() => copyText(f.path, 'common.pathCopied')}><CopyIcon size={14} /></button>
        {whole && (
          <button
            type="button"
            role="checkbox"
            aria-checked={viewed}
            data-testid="pull-viewed"
            className="pull-viewed-btn"
            aria-label={t('pull.viewed')}
            title={t('pull.viewed')}
            onClick={() => onViewed(!viewed)}
          >
            <span className="pull-check-box" aria-hidden="true">{viewed && <CheckIcon size={11} />}</span>
            {viewed && <span className="pull-viewed-text">{t('pull.viewed')}</span>}
          </button>
        )}
      </header>
      {open && (
        <div className="fb-body">
          {f.binary ? <p className="fb-note">{t('diff.binary')}</p> : !parsed?.hunks.length ? <p className="fb-note">{t('pull.noChanges')}</p>
            : <Hunks f={f} d={d} ref0={ref0} hunks={parsed.hunks} whole={whole} pending={pending} onChanged={onChanged} />}
        </div>
      )}
    </section>
  )
}

function Hunks({ f, d, ref0, hunks, whole, pending, onChanged }: { f: FilePatchView; d: PullDetail; ref0: Ref; hunks: Hunk[]; whole: boolean; pending: PendingComment[]; onChanged(): void }) {
  const t = useT()
  const [sel, setSel] = useState<{ anchor: DiffLine; line: DiffLine } | null>(null)
  const canComment = whole && d.canComment
  const threads = d.threads.filter((x) => x.path === f.path)
  const at = (l: DiffLine): PullThread[] => threads.filter((x) => x.line !== null && ((x.side === 'right' && l.k !== '-' && x.line === l.b) || (x.side === 'left' && l.k !== '+' && x.line === l.a)))
  const placed = new Set(hunks.flatMap((h) => h.lines).flatMap((l) => at(l).map((x) => x.id)))
  const stray = threads.filter((x) => !placed.has(x.id))
  const mine = pending.filter((c) => c.path === f.path)
  const choose = (l: DiffLine, extend: boolean) => setSel((s) => (extend && s && side(s.anchor) === side(l) ? { anchor: s.anchor, line: l } : { anchor: l, line: l }))
  const save = (body: string) => {
    if (!sel || !body.trim()) return
    const a = lineNo(sel.anchor)
    const b = lineNo(sel.line)
    addPending(ref0, { path: f.path, side: side(sel.line), line: Math.max(a, b), ...(a !== b ? { startLine: Math.min(a, b) } : {}), body: body.trim() })
    setSel(null)
  }
  const inRange = (l: DiffLine) => !!sel && side(l) === side(sel.line) && lineNo(l) >= Math.min(lineNo(sel.anchor), lineNo(sel.line)) && lineNo(l) <= Math.max(lineNo(sel.anchor), lineNo(sel.line))
  return (
    <div className="dl-lines" role="list">
      {stray.map((x) => <ThreadCard key={x.id} d={d} thread={x} onChanged={onChanged} compact />)}
      {hunks.map((h, k) => (
        <div key={k} role="presentation">
          <div className="pull-hunk" role="presentation">@@ -{h.a} +{h.b} @@ {h.section}</div>
          {h.lines.map((l, n) => {
            const here = at(l)
            const drafts = mine.filter((c) => c.side === side(l) && c.line === lineNo(l))
            return (
              <div key={n} className="dl-wrap" role="listitem">
                <div className="dl" data-k={l.k} data-sel={inRange(l) || undefined} data-testid="diff-line">
                  <button type="button" className="dl-no" tabIndex={-1} disabled={!canComment} aria-label={t('diff.addComment', { n: lineNo(l) })} onClick={(e) => choose(l, e.shiftKey)}>{l.a ?? ''}</button>
                  <button type="button" className="dl-no" tabIndex={-1} disabled={!canComment} aria-label={t('diff.addComment', { n: lineNo(l) })} onClick={(e) => choose(l, e.shiftKey)}>{l.b ?? ''}</button>
                  {canComment && <button type="button" className="dl-add" tabIndex={-1} aria-label={t('diff.addComment', { n: lineNo(l) })} onClick={(e) => choose(l, e.shiftKey)}>+</button>}
                  <span className="dl-text">{l.k === '+' && <span className="dl-sr">{t('diff.added')}: </span>}{l.k === '-' && <span className="dl-sr">{t('diff.removed')}: </span>}{l.text || ' '}</span>
                </div>
                {here.map((x) => <ThreadCard key={x.id} d={d} thread={x} onChanged={onChanged} compact />)}
                {drafts.map((c) => (
                  <div key={c.id} className="dl-card" role="note">
                    <span className="dl-card-at">{c.startLine ? label(c.startLine, c.line) : label(c.line, c.line)}</span>
                    <span className="dl-card-text">{c.body}</span>
                    <button type="button" className="link-btn" onClick={() => removePending(ref0, c.id)}>{t('common.remove')}</button>
                  </div>
                ))}
                {sel && sel.line === l && <CommentBox lines={label(Math.min(lineNo(sel.anchor), lineNo(sel.line)), Math.max(lineNo(sel.anchor), lineNo(sel.line)))} onSave={save} onCancel={() => setSel(null)} />}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

function ReviewForm({ d, pending, onDone, onCancel }: { d: PullDetail; pending: PendingComment[]; onDone(): void; onCancel(): void }) {
  const t = useT()
  const ref: Ref = { repo: d.repo, number: d.number }
  const [verdict, setVerdict] = useState<Verdict>('comment')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const empty = verdict === 'comment' && !body.trim() && !pending.length
  const submit = async () => {
    setBusy(true)
    const f = await write('review', { ...ref, verdict, body, headSha: d.headSha, comments: pending.map(({ id: _id, ...c }) => c) })
    setBusy(false)
    if (f) return toast({ text: t(`pull.err.${f.code}` as 'pull.err.other'), ...(f.text ? { error: f.text } : {}) })
    clearPending(ref)
    toast({ text: t('pull.reviewSent') })
    onDone()
  }
  const options: Verdict[] = ['comment', 'approve', 'request-changes']
  return (
    <div className="pull-review-form" data-testid="pull-review-form">
      <textarea rows={4} value={body} placeholder={t('pull.reviewHint')} aria-label={t('pull.reviewHint')} autoFocus onChange={(e) => setBody(e.target.value)} />
      {pending.length > 0 && (
        <ul className="pull-pending">
          {pending.map((c) => <li key={c.id}><code>{c.path}:{c.line}</code> {c.body}<button type="button" className="icon-btn" aria-label={t('common.remove')} onClick={() => removePending(ref, c.id)}><XIcon size={12} /></button></li>)}
        </ul>
      )}
      <div className="seg" role="radiogroup" aria-label={t('pull.verdict')}>
        {options.map((v) => (
          <label key={v} className="seg-opt" title={d.ownPull && v !== 'comment' ? t('pull.ownVerdict') : undefined}>
            <input type="radio" name="verdict" checked={verdict === v} disabled={d.ownPull && v !== 'comment'} onChange={() => setVerdict(v)} />
            <span>{t(`pull.verdict.${v}` as 'pull.verdict.comment')}</span>
          </label>
        ))}
      </div>
      <div className="pull-editor-actions">
        <button type="button" className="btn pull-secondary" onClick={onCancel}>{t('common.cancel')}</button>
        <button type="button" className="btn pull-primary" data-testid="pull-review-send" disabled={busy || empty} onClick={() => void submit()}>{t('pull.sendReview')}</button>
      </div>
    </div>
  )
}
