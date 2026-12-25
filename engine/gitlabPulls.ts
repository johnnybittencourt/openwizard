// Merge requests (GitLab, through `glab api` and its login): the same reads and writes as pulls.ts does for GitHub, answered in the same
// shapes, so the list, the detail, the code tab and the conversation's linked ones do not care which service a repository is on.
// A repository here is `host/group/.../project` (see shared/pulls.ts), the host picking the self-hosted instance. Every call is the
// person's click, the open tab, or the sync of a linked, still-open merge request: nothing runs on a timer of its own.
import { parsePatch } from '../shared/chat/diff.js'
import { gitlabHost, gitlabPath, labelColor, REACTIONS, splitPatch } from '../shared/pulls.js'
import type { Actor, CheckStatus, MergeMethod, PullAction, PullCheck, PullComment, PullCommit, PullDetail, PullEntry, PullLabel, PullMergeability, PullReview, PullState, PullThread,
  Reaction, ReactionContent } from '../shared/pulls.js'
import type { RouteCtx } from './api.js'
import { type Db } from './db.js'
import { type Fail, type Glab, glabApi, glabOf } from './glab.js'
import { many, run as sqlRun } from './rows.js'
import type { ListQuery, PrRead } from './pulls.js'

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const obj = (v: unknown): Json => (isObj(v) ? v : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : 0)
const objs = (v: unknown): Json[] => arr(v).filter(isObj)

export type Ok = { ok: true }
export type Out<T> = { ok: true; v: T } | Fail

const proj = (repo: string): string => `projects/${encodeURIComponent(gitlabPath(repo))}`
const mr = (repo: string, n: number): string => `${proj(repo)}/merge_requests/${n}`
const api = (c: Pick<RouteCtx, 'bins' | 'dirs'>, repo: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, o?: { timeoutMs?: number; maxOut?: number }) =>
  glabApi(glabOf(c), gitlabHost(repo), method, path, body, o)
const apiHost = (c: Pick<RouteCtx, 'bins' | 'dirs'>, host: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) => glabApi(glabOf(c), host, method, path, body)
/** One GraphQL call: errors with no data are a failure, errors beside data are tolerated (a field the instance lacks). */
async function gql(c: Pick<RouteCtx, 'bins' | 'dirs'>, host: string, query: string, variables: Json): Promise<Out<Json>> {
  const r = await apiHost(c, host, 'POST', 'graphql', { query, variables })
  if (!r.ok) return r
  const j = obj(r.data)
  return isObj(j.data) ? { ok: true, v: j.data } : { ok: false, error: 'other', text: arr(j.errors).filter(isObj).map((e) => str(e.message) ?? '').join('; ') }
}

// --- shapes ---------------------------------------------------------------------------------------------

const actor = (v: unknown): Actor | null => {
  const o = obj(v)
  const login = str(o.username)
  return login ? { login, name: str(o.name), avatar: str(o.avatar_url) } : null
}
const stateOf = (s: unknown): PullState => (s === 'merged' ? 'merged' : s === 'closed' ? 'closed' : 'open')
export function mergeabilityOf(m: Json): PullMergeability {
  if (m.has_conflicts === true || m.detailed_merge_status === 'conflict') return 'conflicting'
  const s = str(m.detailed_merge_status)
  return s === null || s === 'checking' || s === 'unchecked' || s === 'preparing' || s === 'approvals_syncing' ? 'unknown' : 'mergeable'
}
const labelOf = (v: unknown): PullLabel => {
  if (typeof v === 'string') return { name: v, color: null, description: null }
  const o = obj(v)
  const color = str(o.color)?.replace(/^#/, '') ?? null
  return { name: str(o.name) ?? '', color: color && labelColor(color) ? color : null, description: str(o.description) }
}
/** A pipeline's or job's status as the one word a row shows. */
export function pipelineState(s: unknown): PullEntry['checks'] {
  const v = String(s ?? '').toLowerCase()
  return v === 'success' ? 'passing' : v === 'failed' ? 'failing' : v === 'canceled' || v === 'cancelled' || v === 'skipped' || v === '' || v === 'manual' ? undefined : 'pending'
}
export function checkOfJob(j: Json): PullCheck | null {
  const name = str(j.name)
  if (!name) return null
  const s = String(j.status ?? '').toLowerCase()
  const status: CheckStatus = s === 'success' ? 'success' : s === 'failed' ? (j.allow_failure === true ? 'neutral' : 'failure') : s === 'canceled' || s === 'canceling' ? 'cancelled' : s === 'skipped' ? 'skipped'
    : s === 'manual' ? 'action-required' : 'pending'
  const url = str(j.web_url)
  return { name, status, description: str(j.stage), url: url && /^https:\/\//.test(url) ? url : null, ...(j.allow_failure === true ? { required: false } : {}) }
}

// GitLab's award names and the reactions the app knows.
const AWARD: Record<ReactionContent, string> = { 'thumbs-up': 'thumbsup', 'thumbs-down': 'thumbsdown', laugh: 'laughing', hooray: 'tada', confused: 'confused', heart: 'heart', rocket: 'rocket', eyes: 'eyes' }
const BY_AWARD = new Map(Object.entries(AWARD).map(([k, v]) => [v, k as ReactionContent]))
/** Award emoji (`name`, `user.username`) grouped per reaction, in the app's order; the viewer is counted but not named. */
export function reactionsOf(nodes: unknown, viewer: string | null): Reaction[] {
  const by = new Map<ReactionContent, { count: number; actors: string[]; me: boolean }>()
  for (const n of objs(nodes)) {
    const content = BY_AWARD.get(String(n.name ?? '').toLowerCase())
    if (!content) continue
    const who = str(obj(n.user).username)
    const g = by.get(content) ?? { count: 0, actors: [], me: false }
    g.count++
    if (who && viewer && who.toLowerCase() === viewer.toLowerCase()) g.me = true
    else if (who) g.actors.push(who)
    by.set(content, g)
  }
  return REACTIONS.flatMap((content) => { const g = by.get(content); return g ? [{ content, count: g.count, actors: g.actors.slice(0, 10), viewerHasReacted: g.me }] : [] })
}

// --- the list ---------------------------------------------------------------------------------------------

const STATE_PARAM = { open: 'opened', closed: 'closed', merged: 'merged', all: 'all' } as const
const q = (pairs: [string, string | number | undefined][]): string => pairs.flatMap(([k, v]) => (v === undefined || v === '' ? [] : [`${k}=${encodeURIComponent(String(v))}`])).join('&')

async function viewerOf(c: Pick<RouteCtx, 'bins' | 'dirs'>, host: string): Promise<Out<string>> {
  const r = await apiHost(c, host, 'GET', 'user')
  const name = r.ok ? str(obj(r.data).username) : null
  return r.ok ? (name ? { ok: true, v: name } : { ok: false, error: 'glab_login', text: '' }) : r
}

/** What the list's rows lack (review, checks, line counts): one GraphQL read per repository, best effort. */
async function enrich(c: Pick<RouteCtx, 'bins' | 'dirs'>, repo: string, iids: number[]): Promise<Map<number, { review?: PullReview; checks?: PullEntry['checks']; additions: number; deletions: number }>> {
  const out = new Map<number, { review?: PullReview; checks?: PullEntry['checks']; additions: number; deletions: number }>()
  if (!iids.length) return out
  const r = await gql(c, gitlabHost(repo), `query($path: ID!, $iids: [String!]) { project(fullPath: $path) { mergeRequests(iids: $iids, first: 100) { nodes { iid approved approvalsLeft approvalsRequired
    headPipeline { status } diffStatsSummary { additions deletions } } } } }`, { path: gitlabPath(repo), iids: iids.map(String) })
  if (!r.ok) return out
  for (const n of objs(obj(obj(r.v.project).mergeRequests).nodes)) {
    const iid = num(n.iid)
    const left = num(n.approvalsLeft)
    const review: PullReview | undefined = n.approved === true ? 'approved' : num(n.approvalsRequired) > 0 && left > 0 ? 'review-required' : undefined
    const checks = pipelineState(obj(n.headPipeline).status)
    const s = obj(n.diffStatsSummary)
    if (iid) out.set(iid, { ...(review ? { review } : {}), ...(checks ? { checks } : {}), additions: num(s.additions), deletions: num(s.deletions) })
  }
  return out
}

export async function glList(c: RouteCtx, f: ListQuery, repos: readonly string[]): Promise<Out<{ viewer: string | null; entries: PullEntry[]; errors: { repo: string; message: string }[]; truncated: boolean }>> {
  const viewers = new Map<string, Promise<Out<string>>>()
  const viewer = (host: string) => viewers.get(host) ?? (viewers.set(host, viewerOf(c, host)), viewers.get(host)!)
  const entries: PullEntry[] = []
  const errors: { repo: string; message: string }[] = []
  let truncated = false
  let fatal: Fail | null = null
  let first: string | null = null
  const author = f.author ? (/^@?me$/i.test(f.author) ? '@me' : f.author) : ''
  await Promise.all(repos.map(async (repo) => {
    const v = await viewer(gitlabHost(repo))
    if (!v.ok) {
      if (v.error === 'glab_missing' || v.error === 'glab_login') fatal = v
      else errors.push({ repo, message: v.error })
      return
    }
    first ??= v.v
    for (let page = 1; page <= f.pages; page++) {
      const r = await api(c, repo, 'GET', `${proj(repo)}/merge_requests?${q([['state', STATE_PARAM[f.state]], ['order_by', 'updated_at'], ['sort', 'desc'], ['per_page', 50], ['page', page], ['with_labels_details', 'true'],
        ['reviewer_username', f.involvement === 'reviewing' ? v.v : undefined], ['author_username', f.involvement === 'authored' ? v.v : author === '@me' ? v.v : author || undefined],
        ['wip', f.draft ? (f.draft === 'only' ? 'yes' : 'no') : undefined], ['labels', f.labels.join(',') || undefined], ['search', f.q.replace(/\s+/g, ' ').trim().slice(0, 200) || undefined]])}`)
      if (!r.ok) {
        if (r.error === 'glab_missing' || r.error === 'glab_login') fatal = r
        else errors.push({ repo, message: r.error })
        return
      }
      const rows = objs(r.data)
      const extra = await enrich(c, repo, rows.map((m) => num(m.iid)).filter(Boolean))
      for (const m of rows) {
        const number = num(m.iid)
        if (!number) continue
        const e = extra.get(number)
        const requested = objs(m.reviewers).map((u) => str(u.username)?.toLowerCase())
        entries.push({ repo, number, title: str(m.title) ?? '', url: str(m.web_url) ?? '', author: actor(m.author), headBranch: str(m.source_branch) ?? '', baseBranch: str(m.target_branch) ?? '',
          state: stateOf(m.state), draft: m.draft === true || m.work_in_progress === true, mergeability: mergeabilityOf(m), additions: e?.additions ?? 0, deletions: e?.deletions ?? 0,
          createdAt: str(m.created_at) ?? '', updatedAt: str(m.updated_at) ?? '', viewerReviewRequested: requested.includes(v.v.toLowerCase()), mine: str(obj(m.author).username)?.toLowerCase() === v.v.toLowerCase(),
          labels: arr(m.labels).map(labelOf), ...(e?.review ? { review: e.review } : {}), ...(e?.checks ? { checks: e.checks } : {}) })
      }
      if (rows.length < 50) return
      if (page === f.pages) truncated = true
    }
  }))
  return fatal ?? { ok: true, v: { viewer: first, entries, errors, truncated } }
}

export async function glStats(c: RouteCtx, items: { repo: string; number: number }[]): Promise<{ repo: string; number: number; additions: number; deletions: number }[]> {
  const by = new Map<string, number[]>()
  for (const i of items) by.set(i.repo, [...(by.get(i.repo) ?? []), i.number])
  const out: { repo: string; number: number; additions: number; deletions: number }[] = []
  await Promise.all([...by].map(async ([repo, iids]) => {
    const e = await enrich(c, repo, iids)
    for (const n of iids) out.push({ repo, number: n, additions: e.get(n)?.additions ?? 0, deletions: e.get(n)?.deletions ?? 0 })
  }))
  return out
}

// --- one merge request ------------------------------------------------------------------------------------

const EXTRAS = `query($path: ID!, $iid: String!) { project(fullPath: $path) { mergeRequest(iid: $iid) { id diffStatsSummary { additions deletions fileCount }
  awardEmoji { nodes { name user { username } } } notes(first: 100) { nodes { id awardEmoji { nodes { name user { username } } } } } } } }`
const noteNumber = (id: unknown): string => String(id ?? '').replace(/^.*\//, '')

type Extras = { additions: number; deletions: number; files: number; description: Reaction[]; notes: Map<string, Reaction[]> }
async function extras(c: RouteCtx, repo: string, number: number, viewer: string | null): Promise<Extras | null> {
  const r = await gql(c, gitlabHost(repo), EXTRAS, { path: gitlabPath(repo), iid: String(number) })
  if (!r.ok) return null
  const m = obj(obj(r.v.project).mergeRequest)
  const s = obj(m.diffStatsSummary)
  const notes = new Map<string, Reaction[]>()
  for (const n of objs(obj(m.notes).nodes)) { const rs = reactionsOf(obj(n.awardEmoji).nodes, viewer); if (rs.length) notes.set(noteNumber(n.id), rs) }
  return { additions: num(s.additions), deletions: num(s.deletions), files: num(s.fileCount), description: reactionsOf(obj(m.awardEmoji).nodes, viewer), notes }
}

const access = (p: Json): number => Math.max(num(obj(obj(p.permissions).project_access).access_level), num(obj(obj(p.permissions).group_access).access_level))
const noteComment = (n: Json, rs: Map<string, Reaction[]> | null): PullComment => {
  const id = String(n.id ?? '')
  const edited = str(n.updated_at) && str(n.updated_at) !== str(n.created_at) ? str(n.updated_at) : null
  return { id, author: actor(n.author), body: str(n.body) ?? '', createdAt: str(n.created_at) ?? '', editedAt: edited, url: null, ...(rs?.get(id) ? { reactions: rs.get(id)! } : {}) }
}

/** Discussions as the detail shows them: a diff discussion is a thread, a plain note a comment (system notes are left out). */
export function discussionsOf(list: unknown, o: { canResolve: boolean; reactions: Map<string, Reaction[]> | null }): { comments: PullComment[]; threads: PullThread[] } {
  const comments: PullComment[] = []
  const threads: PullThread[] = []
  for (const d of objs(list)) {
    const notes = objs(d.notes).filter((n) => n.system !== true)
    const head = notes[0]
    if (!head) continue
    const pos = obj(head.position)
    if (d.individual_note !== true && str(pos.new_path ?? pos.old_path)) {
      const resolvable = notes.filter((n) => n.resolvable === true)
      threads.push({ id: str(d.id) ?? '', path: str(pos.new_path) ?? str(pos.old_path) ?? '', line: num(pos.new_line) || num(pos.old_line) || null, side: num(pos.new_line) ? 'right' : 'left',
        resolved: resolvable.length > 0 && resolvable.every((n) => n.resolved === true), outdated: false, canResolve: resolvable.length > 0 && o.canResolve, comments: notes.map((n) => noteComment(n, o.reactions)) })
    } else for (const n of notes) comments.push(noteComment(n, o.reactions))
  }
  return { comments, threads }
}

export async function glDetail(c: RouteCtx, repo: string, number: number): Promise<Out<PullDetail>> {
  const host = gitlabHost(repo)
  const [m, p, viewerR] = await Promise.all([api(c, repo, 'GET', mr(repo, number)), api(c, repo, 'GET', `${proj(repo)}?license=false`), viewerOf(c, host)])
  if (!m.ok) return m
  const o = obj(m.data)
  if (!str(o.web_url)) return { ok: false, error: 'not_found', text: '' }
  const viewer = viewerR.ok ? viewerR.v : null
  const proj0 = p.ok ? obj(p.data) : {}
  const pipeline = obj(o.head_pipeline)
  const pid = num(pipeline.id)
  const [disc, appr, commitsR, jobs, labelsR, ex] = await Promise.all([
    api(c, repo, 'GET', `${mr(repo, number)}/discussions?per_page=100`),
    api(c, repo, 'GET', `${mr(repo, number)}/approvals`),
    api(c, repo, 'GET', `${mr(repo, number)}/commits?per_page=100`),
    pid ? api(c, repo, 'GET', `${proj(repo)}/pipelines/${pid}/jobs?per_page=100`) : Promise.resolve(null),
    api(c, repo, 'GET', `${proj(repo)}/labels?per_page=100&include_ancestor_groups=true`),
    extras(c, repo, number, viewer),
  ])
  const state = stateOf(o.state)
  const open = state === 'open'
  const draft = o.draft === true || o.work_in_progress === true
  const level = access(proj0)
  const write = level >= 30
  const author = actor(o.author)
  const own = !!viewer && author?.login.toLowerCase() === viewer.toLowerCase()
  const canUpdate = write || own
  const method = str(proj0.merge_method) ?? 'merge'
  const squash = str(proj0.squash_option) ?? 'default_off'
  const mergeMethods: Record<MergeMethod, boolean> = { merge: method === 'merge', rebase: method === 'rebase_merge' || method === 'ff', squash: squash === 'always' || squash === 'default_on' || squash === 'default_off' }
  const autoMerge: MergeMethod | null = o.merge_when_pipeline_succeeds === true ? (o.squash === true ? 'squash' : 'merge') : null
  const behind = num(o.diverged_commits_count)
  const sameProject = num(o.source_project_id) === num(o.target_project_id)
  const defaultBranch = str(proj0.default_branch)
  const sourceBranch = str(o.source_branch) ?? ''
  const canMerge = obj(o.user).can_merge === true
  let branchExists = false
  if (!open && sameProject && canUpdate && sourceBranch && sourceBranch !== defaultBranch) branchExists = (await api(c, repo, 'GET', `${proj(repo)}/repository/branches/${encodeURIComponent(sourceBranch)}`)).ok
  const actions: PullAction[] = []
  if (open && !draft && canMerge && Object.values(mergeMethods).some(Boolean)) actions.push('merge')
  if (open && draft && canUpdate) actions.push('ready')
  if (open && !draft && canUpdate) actions.push('draft')
  if (open && canUpdate) actions.push('close')
  if (state === 'closed' && canUpdate) actions.push('reopen')
  if (open && write && behind > 0) actions.push('update-branch')
  if (open && !draft && canMerge && !autoMerge && pid && pipelineState(pipeline.status) !== 'passing') actions.push('enable-auto-merge')
  if (open && write && autoMerge) actions.push('disable-auto-merge')
  if (branchExists) actions.push('delete-branch')
  const approvals = appr.ok ? obj(appr.data) : {}
  const approvedBy = objs(approvals.approved_by)
  const review: PullReview | null = approvals.approved === true && approvedBy.length > 0 ? 'approved' : num(approvals.approvals_required) > 0 && num(approvals.approvals_left) > 0 ? 'review-required' : null
  const checks: PullCheck[] = jobs?.ok ? objs(jobs.data).flatMap((j) => { const k = checkOfJob(j); return k ? [k] : [] })
    : pid ? [{ name: 'Pipeline', status: ((): CheckStatus => { const s = pipelineState(pipeline.status); return s === 'passing' ? 'success' : s === 'failing' ? 'failure' : s === 'pending' ? 'pending' : 'neutral' })(), description: null, url: str(pipeline.web_url)?.startsWith('https://') ? str(pipeline.web_url) : null }] : []
  const known = new Map(labelsR.ok ? objs(labelsR.data).map((l) => [str(l.name) ?? '', labelOf(l)] as const) : [])
  const { comments, threads } = discussionsOf(disc.ok ? disc.data : [], { canResolve: canUpdate, reactions: ex?.notes ?? null })
  const commits: PullCommit[] = commitsR.ok ? objs(commitsR.data).map((x) => ({ oid: str(x.id) ?? '', headline: str(x.title) ?? '', date: str(x.committed_date) ?? str(x.created_at) ?? '',
    authors: str(x.author_name) ? [{ login: str(x.author_name)!, name: null, avatar: null }] : [] })).reverse() : []
  const files = ex?.files || num(o.changes_count)
  const d: PullDetail = { repo, number, title: str(o.title) ?? '', body: str(o.description) ?? '', url: str(o.web_url)!, author, state, draft, mergeability: mergeabilityOf(o), additions: ex?.additions ?? 0, deletions: ex?.deletions ?? 0,
    changedFiles: files, headBranch: sourceBranch, headSha: str(o.sha), baseBranch: str(o.target_branch) ?? '', headRepo: sameProject ? repo : null, createdAt: str(o.created_at) ?? '', updatedAt: str(o.updated_at) ?? '',
    mergedAt: str(o.merged_at), closedAt: str(o.closed_at), reviewers: objs(o.reviewers).flatMap((u) => { const a = actor(u); return a ? [a] : [] }), labels: arr(o.labels).map((l) => known.get(String(l)) ?? labelOf(l)), checks, review,
    mergeMethods, autoMerge, behindBy: o.diverged_commits_count === undefined ? null : behind, viewer, actions, canComment: o.discussion_locked !== true || write, canEdit: canUpdate, canRequestReviewers: canUpdate, ownPull: false /* GitLab's own rule on approving one's own change is the project's: the host answers */, observedAt: c.now(),
    comments, reviews: approvedBy.flatMap((a, i) => { const u = actor(a.user); return u ? [{ id: `approval-${i}-${u.login}`, author: u, body: '', createdAt: str(o.updated_at) ?? '', editedAt: null, url: null, state: 'APPROVED' }] : [] }),
    threads: threads.filter((t) => t.comments.length > 0), commits, commentsTruncated: arr(disc.ok ? disc.data : []).length >= 100, canReact: true, subjectId: null, ...(ex ? { reactions: ex.description } : {}), stack: null }
  return { ok: true, v: d }
}

// --- the code ---------------------------------------------------------------------------------------------

const PAGES = 5
/** The merge request's (or one commit's) files as git-style patches, built from GitLab's per-file diffs. */
export function patchOf(files: unknown): string {
  return objs(files).map((f) => {
    const a = str(f.old_path) ?? str(f.new_path) ?? ''
    const b = str(f.new_path) ?? a
    const diff = str(f.diff) ?? ''
    const head = [`diff --git a/${a} b/${b}`, ...(f.new_file === true ? ['new file mode 100644'] : f.deleted_file === true ? ['deleted file mode 100644'] : f.renamed_file === true ? [`rename from ${a}`, `rename to ${b}`] : [])]
    const body = diff ? [`--- ${f.new_file === true ? '/dev/null' : `a/${a}`}`, `+++ ${f.deleted_file === true ? '/dev/null' : `b/${b}`}`, diff.replace(/\n$/, '')].join('\n') : (f.new_file === true || f.deleted_file === true || f.renamed_file === true ? '' : `Binary files a/${a} and b/${b} differ`)
    return [...head, ...(body ? [body] : [])].join('\n') + '\n'
  }).join('')
}

async function diffPages(c: RouteCtx, repo: string, base: string): Promise<Out<{ files: Json[]; cut: boolean }>> {
  const files: Json[] = []
  for (let page = 1; page <= PAGES; page++) {
    const r = await api(c, repo, 'GET', `${base}?per_page=100&page=${page}`, undefined, { timeoutMs: 60_000, maxOut: 8 * 1024 * 1024 })
    if (!r.ok) return r
    const got = objs(r.data)
    files.push(...got)
    if (got.length < 100) return { ok: true, v: { files, cut: false } }
  }
  return { ok: true, v: { files, cut: true } }
}

export async function glPatch(c: RouteCtx, repo: string, number: number, commit: string | null): Promise<Out<{ files: ReturnType<typeof splitPatch>; truncated: boolean; tooLarge: boolean }>> {
  const r = await diffPages(c, repo, commit ? `${proj(repo)}/repository/commits/${commit}/diff` : `${mr(repo, number)}/diffs`)
  if (!r.ok) return r.error === 'too_large' ? { ok: true, v: { files: [], truncated: false, tooLarge: true } } : r
  return { ok: true, v: { files: splitPatch(patchOf(r.v.files)), truncated: r.v.cut, tooLarge: false } }
}

// --- files viewed: GitLab keeps none, so the app does ----------------------------------------------------------

export const viewedFiles = (db: Db, repo: string, number: number): string[] =>
  many<{ path: string }>(db, 'SELECT path FROM pr_viewed WHERE repo = ? AND number = ? ORDER BY path', repo.toLowerCase(), number).map((r) => r.path)
export function setViewed(db: Db, repo: string, number: number, files: readonly { path: string; viewed: boolean }[]): void {
  for (const f of files) {
    if (f.viewed) sqlRun(db, 'INSERT OR IGNORE INTO pr_viewed (repo, number, path) VALUES (?, ?, ?)', repo.toLowerCase(), number, f.path)
    else sqlRun(db, 'DELETE FROM pr_viewed WHERE repo = ? AND number = ? AND path = ?', repo.toLowerCase(), number, f.path)
  }
}

// --- writes --------------------------------------------------------------------------------------------------

const DRAFT_PREFIX = /^\s*(?:\[draft\]|\(draft\)|draft:|wip:)\s*/i
const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms))
const done = (r: { ok: boolean } | Fail): Ok | Fail => (r.ok ? { ok: true } : (r as Fail))

async function current(c: RouteCtx, repo: string, number: number): Promise<Out<Json>> {
  const r = await api(c, repo, 'GET', mr(repo, number))
  return r.ok ? { ok: true, v: obj(r.data) } : r
}

/** A rebase is asked and then runs on GitLab's side: wait (bounded) for it, as a merge or the next push needs the new head. */
async function rebase(c: RouteCtx, repo: string, number: number): Promise<Ok | Fail> {
  const r = await api(c, repo, 'PUT', `${mr(repo, number)}/rebase`)
  if (!r.ok) return r
  for (let i = 0; i < 30; i++) {
    const m = await current(c, repo, number)
    if (!m.ok) return m
    if (m.v.rebase_in_progress !== true) return str(m.v.merge_error) ? { ok: false, error: 'other', text: str(m.v.merge_error)! } : { ok: true }
    await sleep(1_000)
  }
  return { ok: false, error: 'other', text: 'The rebase is still running on GitLab.' }
}

export async function glAct(c: RouteCtx, repo: string, number: number, action: PullAction, b: { mergeMethod: MergeMethod | null; updateMethod: unknown; headSha?: string | null }, d: () => Promise<Out<PullDetail>>): Promise<Ok | Fail> {
  const url = mr(repo, number)
  switch (action) {
    case 'merge':
    case 'enable-auto-merge': {
      const before = await current(c, repo, number)
      if (!before.ok) return before
      const curSha = str(before.v.sha)
      if (b.headSha && curSha && curSha.toLowerCase() !== b.headSha.toLowerCase()) return { ok: false, error: 'changed', text: '' }
      let sha = b.headSha ?? curSha
      if (b.mergeMethod === 'rebase') {
        const r = await rebase(c, repo, number)
        if (!r.ok) return r
        const after = await current(c, repo, number)
        if (!after.ok) return after
        sha = str(after.v.sha)
      }
      return done(await api(c, repo, 'PUT', `${url}/merge`, { ...(sha ? { sha } : {}), ...(b.mergeMethod === 'squash' ? { squash: true } : {}), ...(action === 'enable-auto-merge' ? { merge_when_pipeline_succeeds: true } : {}) }, { timeoutMs: 60_000 }))
    }
    case 'disable-auto-merge': return done(await api(c, repo, 'POST', `${url}/cancel_merge_when_pipeline_succeeds`))
    case 'ready':
    case 'draft': {
      const m = await current(c, repo, number)
      if (!m.ok) return m
      const title = (str(m.v.title) ?? '').replace(DRAFT_PREFIX, '')
      return done(await api(c, repo, 'PUT', url, { title: action === 'draft' ? `Draft: ${title}` : title }))
    }
    case 'close': return done(await api(c, repo, 'PUT', url, { state_event: 'close' }))
    case 'reopen': return done(await api(c, repo, 'PUT', url, { state_event: 'reopen' }))
    case 'update-branch': return rebase(c, repo, number)
    case 'delete-branch': {
      const got = await d()
      if (!got.ok) return got
      if (!got.v.actions.includes('delete-branch')) return { ok: false, error: 'forbidden', text: '' }
      return done(await api(c, repo, 'DELETE', `${proj(repo)}/repository/branches/${encodeURIComponent(got.v.headBranch)}`))
    }
  }
}

export const glComment = async (c: RouteCtx, repo: string, number: number, body: string): Promise<Ok | Fail> => done(await api(c, repo, 'POST', `${mr(repo, number)}/notes`, { body }))
export const glEdit = async (c: RouteCtx, repo: string, number: number, e: { title: string | null; body: string | null }): Promise<Ok | Fail> =>
  done(await api(c, repo, 'PUT', mr(repo, number), { ...(e.title === null ? {} : { title: e.title }), ...(e.body === null ? {} : { description: e.body }) }))
export const glThreadReply = async (c: RouteCtx, repo: string, number: number, id: string, body: string): Promise<Ok | Fail> => done(await api(c, repo, 'POST', `${mr(repo, number)}/discussions/${encodeURIComponent(id)}/notes`, { body }))
export const glThreadResolve = async (c: RouteCtx, repo: string, number: number, id: string, resolved: boolean): Promise<Ok | Fail> => done(await api(c, repo, 'PUT', `${mr(repo, number)}/discussions/${encodeURIComponent(id)}`, { resolved }))

export type ReviewInput = { verdict: 'comment' | 'approve' | 'request-changes'; body: string; comments: { path: string; line: number; side: 'left' | 'right'; body: string }[] }
/** GitLab has no pending review: the comments, the summary and the verdict go out as separate requests, the approval last, so a half-sent review never approves. */
export async function glReview(c: RouteCtx, repo: string, number: number, r: ReviewInput): Promise<Ok | Fail> {
  const url = mr(repo, number)
  if (r.verdict === 'request-changes') {
    const v = await viewerOf(c, gitlabHost(repo))
    if (!v.ok) return v
    const target = { projectPath: gitlabPath(repo), iid: String(number) }
    const a = await gql(c, gitlabHost(repo), 'mutation($projectPath: ID!, $iid: String!, $reviewers: [String!]!) { mergeRequestSetReviewers(input: { projectPath: $projectPath, iid: $iid, reviewerUsernames: $reviewers, operationMode: APPEND }) { errors } }', { ...target, reviewers: [v.v] })
    if (!a.ok) return a
    const b = await gql(c, gitlabHost(repo), 'mutation($projectPath: ID!, $iid: String!) { mergeRequestRequestChanges(input: { projectPath: $projectPath, iid: $iid }) { errors } }', target)
    if (!b.ok) return b
  }
  if (r.comments.length) {
    const m = await current(c, repo, number)
    if (!m.ok) return m
    const refs = obj(m.v.diff_refs)
    const files = await diffPages(c, repo, `${url}/diffs`)
    if (!files.ok) return files
    for (const k of r.comments) {
      const entry = files.v.files.find((f) => f.new_path === k.path || f.old_path === k.path)
      const lines = entry ? parsePatch(patchOf([entry])).hunks.flatMap((h) => h.lines) : []
      const at = lines.find((l) => (k.side === 'right' ? l.b : l.a) === k.line)
      const position = { base_sha: refs.base_sha, head_sha: refs.head_sha, start_sha: refs.start_sha, position_type: 'text', old_path: str(entry?.old_path) ?? k.path, new_path: str(entry?.new_path) ?? k.path,
        ...(at ? (at.k === '+' ? { new_line: at.b } : at.k === '-' ? { old_line: at.a } : { old_line: at.a, new_line: at.b }) : k.side === 'right' ? { new_line: k.line } : { old_line: k.line }) }
      const w = await api(c, repo, 'POST', `${url}/discussions`, { body: k.body, position })
      if (!w.ok) return w
    }
  }
  if (r.body.trim()) { const w = await api(c, repo, 'POST', `${url}/notes`, { body: r.body }); if (!w.ok) return w }
  if (r.verdict === 'approve') return done(await api(c, repo, 'POST', `${url}/approve`))
  return { ok: true }
}

export async function glReviewers(c: RouteCtx, repo: string, number: number, logins: string[], requested: boolean): Promise<Ok | Fail> {
  const m = await current(c, repo, number)
  if (!m.ok) return m
  // GitLab replaces reviewer_ids wholesale.
  const ids = new Set(objs(m.v.reviewers).map((u) => num(u.id)).filter(Boolean))
  for (const login of logins) {
    const u = await api(c, repo, 'GET', `users?username=${encodeURIComponent(login)}`)
    if (!u.ok) return u
    const id = num(obj(objs(u.data)[0]).id)
    if (!id) return { ok: false, error: 'not_found', text: login }
    if (requested) ids.add(id)
    else ids.delete(id)
  }
  return done(await api(c, repo, 'PUT', mr(repo, number), { reviewer_ids: [...ids] }))
}
export async function glReviewerCandidates(c: RouteCtx, repo: string, query: string): Promise<Out<Actor[]>> {
  const r = await api(c, repo, 'GET', `${proj(repo)}/users?${q([['per_page', 50], ['search', query.trim() || undefined]])}`)
  return r.ok ? { ok: true, v: objs(r.data).flatMap((u) => { const a = actor(u); return a ? [a] : [] }) } : r
}
export async function glLabelCandidates(c: RouteCtx, repo: string): Promise<Out<PullLabel[]>> {
  const r = await api(c, repo, 'GET', `${proj(repo)}/labels?per_page=100&include_ancestor_groups=true`)
  return r.ok ? { ok: true, v: objs(r.data).map(labelOf) } : r
}
export async function glLabels(c: RouteCtx, repo: string, number: number, names: string[], applied: boolean): Promise<Ok | Fail> {
  return done(await api(c, repo, 'PUT', mr(repo, number), applied ? { add_labels: names.join(',') } : { remove_labels: names.join(',') }))
}

/** Reacts (or takes the reaction back) on the merge request (no `subjectId`) or on one of its notes. */
export async function glReaction(c: RouteCtx, repo: string, number: number, subject: string | null, content: ReactionContent, reacted: boolean): Promise<Ok | Fail> {
  const base = subject === null ? `${mr(repo, number)}/award_emoji` : `${mr(repo, number)}/notes/${encodeURIComponent(subject)}/award_emoji`
  if (reacted) return done(await api(c, repo, 'POST', base, { name: AWARD[content] }))
  const v = await viewerOf(c, gitlabHost(repo))
  if (!v.ok) return v
  const list = await api(c, repo, 'GET', `${base}?per_page=100`)
  if (!list.ok) return list
  const mine = objs(list.data).find((a) => a.name === AWARD[content] && str(obj(a.user).username)?.toLowerCase() === v.v.toLowerCase())
  return mine ? done(await api(c, repo, 'DELETE', `${base}/${num(mine.id)}`)) : { ok: true }
}

// --- the sync of a linked merge request -----------------------------------------------------------------------

/** What the sync keeps of a linked merge request, as pulls.ts's `readOf` does for a GitHub one. */
export async function glRead(g: Glab, repo: string, number: number): Promise<Out<PrRead>> {
  const m = await glabApi(g, gitlabHost(repo), 'GET', mr(repo, number))
  if (!m.ok) return m
  const o = obj(m.data)
  const appr = await glabApi(g, gitlabHost(repo), 'GET', `${mr(repo, number)}/approvals`)
  const a = appr.ok ? obj(appr.data) : {}
  const at = Date.parse(str(o.updated_at) ?? '')
  const checks = pipelineState(obj(o.head_pipeline).status)
  return { ok: true, v: { title: str(o.title)?.trim() || null, state: str(o.state) ? stateOf(o.state) : null, draft: o.draft === true || o.work_in_progress === true,
    review: a.approved === true && objs(a.approved_by).length > 0 ? 'approved' : num(a.approvals_required) > 0 && num(a.approvals_left) > 0 ? 'review-required' : null, checks: checks ?? null, headSha: str(o.sha), updatedAt: Number.isFinite(at) ? at : null } }
}
