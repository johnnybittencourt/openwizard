// "Wake this chat": a chat whose linked pull request got a failed check, a conflict or a new review goes on by itself. Only where
// the person turned it on. What each read of the pull request said is kept (kv 'pr.watch:<chat>'), so a restart neither repeats
// nor loses anything; what was there when it was turned on is never news. Text of the pull request reaches the AI as data.
import { format } from '../shared/i18n/index.js'
import { PR_WAKES, pullUrl, type PullDetail } from '../shared/pulls.js'
import { type Db, tx } from './db.js'
import { convPrs, conv, emit, getConv, HANDED, kvGet, kvSet, many, notice, one, type PrLook, type PrWatch, prWatches, prWatchKey, run } from './rows.js'
import { fenced, type StoreCtx, wakeChat } from './store.js'

const NEW = 10 // failed checks, and remarks, told at once per pull request
const TEXT = 500
const cut = (s: string) => [...s.trim()].slice(0, TEXT).join('')

/** Every pull request a wake of an open chat waits on. */
export const watchedUrls = (db: Db): Set<string> => {
  const on = [...prWatches(db).keys()].filter((id) => { const c = getConv(db, id); return c && !c.archived_at && !c.deleted_at })
  return new Set(on.flatMap((id) => many<{ url: string }>(db, 'SELECT url FROM conv_prs WHERE conversation_id = ?', id).map((r) => r.url)))
}

/** Turns it on (what the linked pull requests say at their next read is the start) or off. False: no open pull request here. */
export function setPrWatch(db: Db, conversationId: string, on: boolean, now: number): boolean {
  const open = many<{ url: string }>(db, `SELECT url FROM conv_prs WHERE conversation_id = ? AND ${OPEN}`, conversationId).map((r) => r.url)
  if (on && !open.length) return false
  if (on) kvSet(db, prWatchKey(conversationId), { since: now, wakes: 0, at: now, base: open, told: {}, look: {} } satisfies PrWatch)
  else run(db, 'DELETE FROM kv WHERE key = ?', prWatchKey(conversationId))
  return true
}
const OPEN = `(state IS NULL OR state = 'open')`

/** After a pull request was read or unlinked: what is not open and linked is forgotten, and a watch with nothing left to wait for ends. */
export function prunePrWatch(db: Db, conversationId: string): void {
  const w = kvGet<PrWatch>(db, prWatchKey(conversationId))
  if (!w) return
  const open = new Set(many<{ url: string }>(db, `SELECT url FROM conv_prs WHERE conversation_id = ? AND ${OPEN}`, conversationId).map((r) => r.url))
  const left = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).filter(([url]) => open.has(url)))
  if (open.size) kvSet(db, prWatchKey(conversationId), { ...w, base: w.base.filter((u) => open.has(u)), told: left(w.told), look: left(w.look) })
  else run(db, 'DELETE FROM kv WHERE key = ?', prWatchKey(conversationId))
}

/** Keeps what a read of `url` said for every chat that waits on it (inside the sync's transaction). */
export function observePr(db: Db, url: string, d: PullDetail): void {
  if (d.state !== 'open') return // prunePrWatch ends it
  // The AI writes with the person's own login, so neither its remarks nor the person's are news.
  const me = (d.viewer ?? d.author?.login ?? '').toLowerCase()
  // ponytail: a read brings the first 100 reviews and threads; past that a new one wakes nobody. Ask for the last ones if it matters.
  const said = [
    ...d.reviews.filter((r) => !['PENDING', 'DISMISSED'].includes(r.state.toUpperCase()) && (r.state.toUpperCase() !== 'COMMENTED' || r.body.trim()))
      .map((r) => ({ id: r.id.replace(/^approval-\d+-/, 'approval-') /* the number is only its place in the list */, by: r.author?.login ?? '', at: r.createdAt, review: r.state.toLowerCase(), text: cut(r.body) })),
    ...d.threads.flatMap((t) => t.comments.map((c) => ({ id: c.id, by: c.author?.login ?? '', at: c.createdAt, file: t.path, ...(t.line && { line: t.line }), text: cut(c.body) }))),
  ].filter((r) => r.id && r.by.toLowerCase() !== me)
  for (const [cid, w] of prWatches(db)) {
    if (!one(db, 'SELECT 1 FROM conv_prs WHERE conversation_id = ? AND url = ?', cid, url)) continue
    const { [url]: was, ...look } = w.look, { [url]: told, ...tolds } = w.told
    const moved = !!was && !!was.head && !!d.headSha && was.head !== d.headSha
    const names = new Set(d.checks.map((c) => c.name))
    // A check that is not in the answer keeps what it last said (a read may bring none), until there are new commits.
    const failed = [...new Set([...d.checks.filter((c) => c.status === 'failure').map((c) => c.name), ...(was && !moved ? was.failed.filter((n) => !names.has(n)) : [])])]
    const first = w.base.includes(url)
    // What is older than the switch is never news, even when the first read came without it (a host may answer in part).
    const known = new Set([...(told?.ids ?? []), ...said.filter((r) => first || Date.parse(r.at) <= w.since).map((r) => r.id)])
    const next: PrLook = { head: d.headSha ?? was?.head ?? null, number: d.number, title: cut(d.title), url: pullUrl(d), failed,
      conflict: d.mergeability === 'unknown' ? !!was?.conflict && !moved : d.mergeability === 'conflicting',
      remarks: said.filter((r) => !known.has(r.id)) }
    // Told is per commit: new commits, or a conflict that was solved, make the same trouble news again.
    const mark = { head: next.head, failed: first ? failed : told && !moved ? told.failed : [],
      conflict: first ? next.conflict : !!told?.conflict && !moved && d.mergeability !== 'mergeable', ids: [...known] }
    kvSet(db, prWatchKey(cid), { ...w, base: w.base.filter((u) => u !== url), look: { ...look, [url]: next }, told: { ...tolds, [url]: mark } })
  }
}

/** Wakes each chat that has news and is idle, in one transaction with what it was told: never twice, and never lost. */
export function wakeByPr(ctx: StoreCtx): void {
  const { db } = ctx
  for (const [cid, w] of prWatches(db)) {
    const c = getConv(db, cid)
    if (!c) { tx(db, () => run(db, 'DELETE FROM kv WHERE key = ?', prWatchKey(cid))); continue }
    const news = Object.entries(w.look).flatMap(([url, l]) => {
      const told = w.told[url]
      const failed = l.failed.filter((n) => !told?.failed.includes(n)), conflict = l.conflict && !told?.conflict
      return failed.length || conflict || l.remarks.length ? [{ url, l, failed, conflict }] : []
    })
    if ((!news.length && !w.paused) || c.archived_at || c.deleted_at) continue
    // The person wrote since the last wake: they are here, so the count starts again.
    const back = one(db, `SELECT 1 FROM messages m WHERE m.conversation_id = ? AND m.author = 'person' AND m.created_at > ? AND NOT ${HANDED} AND m.id NOT LIKE 'worker:%'
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.origin IN ('routine', 'agent'))`, cid, w.at)
    const wakes = back ? 0 : w.wakes
    const now = ctx.clock.now()
    const changed = () => emit({ db, clock: ctx.clock, now }, conv(cid), 'conversation.prs', { conversationId: cid, prs: convPrs(db, cid) })
    if (w.paused && back) {
      tx(db, () => (kvSet(db, prWatchKey(cid), { ...w, paused: undefined, wakes: 0, at: now }), changed()))
      continue // the news go with the next look
    }
    if (!news.length) continue
    if (wakes >= PR_WAKES) {
      if (!w.paused) tx(db, () => {
        kvSet(db, prWatchKey(cid), { ...w, paused: true })
        notice({ db, clock: ctx.clock, now }, cid, { code: 'prPaused', params: { n: PR_WAKES } })
        changed()
      })
      continue
    }
    const data = news.map(({ l, failed, conflict }) => ({ pullRequest: l.url, title: l.title, ...(failed.length && { failedChecks: failed.slice(0, NEW).map(cut) }), ...(conflict && { conflictWithBase: true }),
      ...(l.remarks.length && { reviews: l.remarks.slice(-NEW).map(({ id: _, ...r }) => r) }) }))
    const text = `${format(ctx.settings().lang, 'say.pr.wake')}\n${fenced(JSON.stringify(data, null, 1), 'json')}`
    wakeChat(ctx, cid, text, { code: 'prWake', params: { pr: news.map((x) => `#${x.l.number}`).join(', ') } }, () => {
      const told = { ...w.told }, look = { ...w.look }
      for (const { url, l } of news) {
        told[url] = { head: l.head, failed: l.failed, conflict: l.conflict, ids: [...(told[url]?.ids ?? []), ...l.remarks.map((r) => r.id)] }
        look[url] = { ...l, remarks: [] }
      }
      kvSet(db, prWatchKey(cid), { ...w, told, look, wakes: wakes + 1, at: now })
    })
  }
}
