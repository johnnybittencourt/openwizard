// Pull requests (GitHub through the `gh` CLI, GitLab merge requests through `glab`, each with its own login; the token is never read):
// the list across the projects' repositories, one
// pull request in full (checks, conversation, review threads, commits), its patch, the files a reader marked as viewed, the actions
// (merge, ready, close...), comments and reviews, the review guide, and the sync that keeps a conversation's linked pull requests fresh.
// Every read is on the person's click or on the open tab, never on a timer except the sync of linked, still-open pull requests.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { classifyChecks, gitlabHost, gitlabPath, isRepo, parsePullUrl, pullUrl, REACTIONS, serviceOf, syncDue, splitPatch } from '../shared/pulls.js'
import type { Actor, CheckStatus, Guide, GuideResult, GuideRun, MergeMethod, PullAction, PullCheck, PullComment, PullCommit, PullDetail, PullEntry, PullLabel, PullList,
  PullMergeability, PullReview, PullReviewItem, PullStack, PullState, PullThread, Reaction, ReactionContent, ViewedState } from '../shared/pulls.js'
import type { Route, RouteCtx, RouteOut } from './api.js'
import { type Db, tx } from './db.js'
import { execBin, forget, githubRepo, gitlabRepo, gitOut, repoAt, say, tail } from './git.js'
import { type Fail, type Glab, glabOf, glabStatus, servicesView } from './glab.js'
import * as gl from './gitlabPulls.js'
import { parseClaudeHelperUsage, recordHelperUsage } from './helperUsage.js'
import { guidePrompt, normalizeGuide, parseGuideAnswer, parseGuideChange, settledReview } from './pullGuide.js'
import { CHEAPEST_HELPER_MODEL, HELPER_ARGS } from './textgen.js'
import { findCli } from './procs.js'
import { KV, MS, type Bin, type ConvPr, type Project, type Settings } from './model.js'
import { parseModelSelection, pick } from '../shared/settings.js'
import { conv as convStream, convPrs, emit, kvGet, many, one, run as sqlRun } from './rows.js'
import { observePr, prunePrWatch, setPrWatch, watchedUrls } from './prWatch.js'

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const obj = (v: unknown): Json => (isObj(v) ? v : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const nodes = (v: unknown): Json[] => arr(obj(v).nodes).filter(isObj)

const GH_ENV = { GH_PROMPT_DISABLED: '1' }
const SHA = /^[0-9a-f]{7,40}$/i
const FULL_SHA = /^[0-9a-f]{40}$/i

// --- gh ---------------------------------------------------------------------------------------------

export type Gh = { bin: Bin | null; cwd: string }
type GhOut = { ok: true; out: string } | Fail

/** What a failed `gh` said, as a refusal code the screen has a text for. */
export function ghError(code: number, err: string): Fail {
  const text = tail(err)
  if (code === -1 && !/timeout/.test(err)) return { ok: false, error: 'gh_missing', text }
  if (/gh auth login|not logged in|authentication required|bad credentials|HTTP 401/i.test(err)) return { ok: false, error: 'gh_login', text }
  if (/rate limit/i.test(err)) return { ok: false, error: 'rate_limited', text }
  if (/Could not resolve to a (PullRequest|Repository)|HTTP 404|no pull requests? found/i.test(err)) return { ok: false, error: 'not_found', text }
  if (/HTTP 403|must have (admin|write)|Resource not accessible|not permitted|FORBIDDEN/i.test(err)) return { ok: false, error: 'forbidden', text }
  if (/HTTP 406|too_large|diff exceeded|maximum number of/i.test(err)) return { ok: false, error: 'too_large', text }
  if (/Head branch was modified/i.test(err)) return { ok: false, error: 'changed', text }
  return { ok: false, error: 'other', text }
}

export async function gh(g: Gh, args: string[], o: { input?: string; timeoutMs?: number; maxOut?: number } = {}): Promise<GhOut> {
  if (!g.bin) return { ok: false, error: 'gh_missing', text: '' }
  const r = await execBin(g.bin, args, { cwd: g.cwd, env: GH_ENV, timeoutMs: o.timeoutMs ?? 30_000, ...(o.input === undefined ? {} : { input: o.input }), ...(o.maxOut ? { maxOut: o.maxOut } : {}) })
  return r.code === 0 ? { ok: true, out: r.out } : ghError(r.code, r.err || r.out)
}

/** One GraphQL call; the query and its variables travel as JSON on stdin (no quoting, no argument length limit). */
export async function gql(g: Gh, query: string, variables: Json = {}): Promise<{ ok: true; data: Json } | Fail> {
  const r = await gh(g, ['api', 'graphql', '--input', '-'], { input: JSON.stringify({ query, variables }), timeoutMs: 45_000 })
  if (!r.ok) return r
  try {
    const j = obj(JSON.parse(r.out))
    const errors = arr(j.errors).filter(isObj)
    if (errors.length && !isObj(j.data)) return ghError(1, errors.map((e) => str(e.message) ?? '').join('; '))
    return { ok: true, data: obj(j.data) }
  } catch {
    return { ok: false, error: 'other', text: 'gh answered with something that is not JSON' }
  }
}

const ghOf = (c: Pick<RouteCtx, 'bins' | 'dirs'>): Gh => ({ bin: c.bins.gh, cwd: c.dirs.data })
const fail = (e: Fail): RouteOut => say(e.error === 'gh_missing' || e.error === 'gh_login' || e.error === 'glab_missing' || e.error === 'glab_login' || e.error === 'changed' ? 409 : e.error === 'not_found' ? 404 : 502, { error: e.error, text: e.text })

// --- shapes -------------------------------------------------------------------------------------------

const actor = (v: unknown): Actor | null => {
  const o = obj(v)
  const login = str(o.login)
  return login ? { login, name: str(o.name), avatar: str(o.avatarUrl) } : null
}
const label = (o: Json): PullLabel => ({ name: str(o.name) ?? '', color: str(o.color), description: str(o.description) })
const lowerState = (s: unknown): PullState => (s === 'MERGED' ? 'merged' : s === 'CLOSED' ? 'closed' : 'open')
const mergeability = (s: unknown): PullMergeability => (s === 'MERGEABLE' ? 'mergeable' : s === 'CONFLICTING' ? 'conflicting' : 'unknown')
const reviewOf = (s: unknown): PullReview | undefined => (s === 'APPROVED' ? 'approved' : s === 'CHANGES_REQUESTED' ? 'changes-requested' : s === 'REVIEW_REQUIRED' ? 'review-required' : undefined)

/** A check run or status context, as GraphQL names them or as `gh pr view --json statusCheckRollup` does. */
export function checkOf(o: Json): PullCheck | null {
  const name = str(o.name) ?? str(o.context)
  if (!name) return null
  const state = str(o.state)
  let status: CheckStatus
  if (state !== null && str(o.status) === null) status = state === 'SUCCESS' ? 'success' : state === 'PENDING' || state === 'EXPECTED' ? 'pending' : 'failure'
  else if (o.status !== 'COMPLETED') status = 'pending'
  else {
    const k = str(o.conclusion)
    status = k === 'SUCCESS' ? 'success' : k === 'CANCELLED' ? 'cancelled' : k === 'SKIPPED' ? 'skipped' : k === 'ACTION_REQUIRED' ? 'action-required'
      : k === 'FAILURE' || k === 'TIMED_OUT' || k === 'STARTUP_FAILURE' ? 'failure' : 'neutral'
  }
  const url = str(o.detailsUrl) ?? str(o.targetUrl)
  return { name, status, description: str(o.description), url: url && /^https:\/\//.test(url) ? url : null, ...(typeof o.isRequired === 'boolean' ? { required: o.isRequired } : {}) }
}
export const checksOf = (list: unknown): PullCheck[] => arr(list).filter(isObj).flatMap((o) => { const c = checkOf(o); return c ? [c] : [] })

/** GitHub's one-word roll-up of the head commit's checks, as a row of the list shows it. */
export const rollupState = (s: unknown): PullEntry['checks'] => (s === 'SUCCESS' ? 'passing' : s === 'FAILURE' || s === 'ERROR' ? 'failing' : s === 'PENDING' || s === 'EXPECTED' ? 'pending' : undefined)

export function entryOf(n: Json, viewer: string | null): PullEntry | null {
  const repo = str(obj(n.repository).nameWithOwner)
  const number = num(n.number)
  if (!repo || !number) return null
  const requested = nodes(n.reviewRequests).map((r) => str(obj(r.requestedReviewer).login)?.toLowerCase())
  const review = reviewOf(n.reviewDecision)
  const checks = rollupState(obj(obj(obj(nodes(n.commits)[0]).commit).statusCheckRollup).state)
  return { repo, number, title: str(n.title) ?? '', url: str(n.url) ?? '', author: actor(n.author), headBranch: str(n.headRefName) ?? '', baseBranch: str(n.baseRefName) ?? '',
    state: lowerState(n.state), draft: n.isDraft === true, mergeability: mergeability(n.mergeable), additions: 0, deletions: 0, createdAt: str(n.createdAt) ?? '', updatedAt: str(n.updatedAt) ?? '',
    viewerReviewRequested: !!viewer && requested.includes(viewer.toLowerCase()), labels: nodes(n.labels).map(label), ...(review ? { review } : {}), ...(checks ? { checks } : {}),
    ...(num(obj(n.stack).number) && num(obj(n.stackEntry).position) ? { stack: { number: num(obj(n.stack).number), position: num(obj(n.stackEntry).position), size: num(obj(n.stack).size) } } : {}) }
}

const ACTOR = 'login avatarUrl ... on User { name }'
const REACTIONS_Q = 'viewerCanReact reactionGroups { content viewerHasReacted reactors(first: 10) { totalCount nodes { ... on User { login } ... on Bot { login } ... on Organization { login } ... on Mannequin { login } } } }'
const CONTEXTS = `... on StatusContext { context state targetUrl description isRequired(pullRequestNumber: $number) }
  ... on CheckRun { name status conclusion detailsUrl isRequired(pullRequestNumber: $number) }`

// `stack` and `stackEntry` exist on github.com only: an answer that refuses them is asked again without, and remembered.
const STACK_FIELDS = 'stack { number size } stackEntry { position }'
const listQuery = (stacks: boolean): string => `query($q: String!, $first: Int!, $after: String) { viewer { login }
  search(query: $q, type: ISSUE, first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on PullRequest {
    ${stacks ? STACK_FIELDS : ''} number title url author { ${ACTOR} } headRefName baseRefName state isDraft mergeable reviewDecision createdAt updatedAt repository { nameWithOwner }
    reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } } labels(first: 20) { nodes { name color description } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } }`
let noStacks = false

export type ListQuery = { state: 'all' | PullState; involvement: 'all' | 'reviewing' | 'authored'; q: string; draft?: 'only' | 'hide'; review?: PullReview | 'none'
  checks?: 'passing' | 'failing'; labels: string[]; author?: string; repos: string[]; pages: number }

const quoted = (s: string): string => `"${s.replace(/["\\]/g, '')}"`
/** The search GitHub is asked: one repository qualifier per repo (they are ORed), then the person's own filters. */
export function searchString(f: Omit<ListQuery, 'repos' | 'pages'>, repos: readonly string[]): string {
  const parts = ['is:pr', ...repos.map((r) => `repo:${r}`), 'sort:updated-desc']
  if (f.state !== 'all') parts.push(f.state === 'merged' ? 'is:merged' : `is:${f.state}`)
  if (f.involvement === 'reviewing') parts.push('review-requested:@me')
  if (f.involvement === 'authored') parts.push('author:@me')
  if (f.draft) parts.push(`draft:${f.draft === 'only'}`)
  if (f.review) parts.push(f.review === 'changes-requested' ? 'review:changes_requested' : f.review === 'review-required' ? 'review:required' : `review:${f.review}`)
  if (f.checks) parts.push(`status:${f.checks === 'passing' ? 'success' : 'failure'}`)
  for (const l of f.labels) parts.push(`label:${quoted(l)}`)
  if (f.author) parts.push(`author:${/^@?me$/i.test(f.author) ? '@me' : f.author.replace(/[^\w.-]/g, '')}`)
  const text = f.q.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
  if (text) parts.push(text)
  return parts.join(' ')
}

// --- repositories -------------------------------------------------------------------------------------

let reposCache: { at: number; key: string; v: Map<string, string> } | null = null
const remoteOf = async (c: RouteCtx, folder: string): Promise<string | null> => {
  const r = await gitOut(c, folder, ['config', '--get', 'remote.origin.url'])
  return r.code === 0 ? r.out.trim() : null
}
/** GitHub `owner/name` or GitLab `host/group/project` of a remote URL; GitLab also on the hosts the CLI is signed in to. */
const repoOfRemote = (url: string, hosts: ReadonlySet<string>): string | null => githubRepo(url) ?? gitlabRepo(url, hosts)
const gitlabHosts = async (c: RouteCtx): Promise<Set<string>> => new Set((await glabStatus(c)).hosts.map((h) => h.host))
/** The repositories of the projects (lowercase repo -> folder) from each project's `origin`, GitHub's and GitLab's. */
export async function projectRepos(c: RouteCtx): Promise<Map<string, string>> {
  const projects = many<Project>(c.db, 'SELECT * FROM projects WHERE archived_at IS NULL ORDER BY created_at')
  const key = projects.map((p) => p.folder).join('\0')
  if (reposCache && reposCache.key === key && c.now() - reposCache.at < 60_000) return reposCache.v
  const hosts = await gitlabHosts(c)
  const found = await Promise.all(projects.map(async (p) => {
    const url = await remoteOf(c, p.folder)
    const repo = url ? repoOfRemote(url, hosts) : null
    return repo ? ([repo, p.folder] as const) : null
  }))
  const v = new Map<string, string>()
  for (const f of found) if (f && !v.has(f[0].toLowerCase())) v.set(f[0].toLowerCase(), f[1])
  reposCache = { at: c.now(), key, v }
  return v
}

async function repoCasing(c: RouteCtx, folders: Map<string, string>): Promise<string[]> {
  // The link says which service and host (the stored `repo` of an older GitLab row has no host).
  const linked = many<{ url: string }>(c.db, 'SELECT DISTINCT url FROM conv_prs').flatMap((r) => parsePullUrl(r.url)?.repo ?? [])
  const names = new Map<string, string>()
  for (const r of linked) names.set(r.toLowerCase(), r)
  const hosts = await gitlabHosts(c)
  for (const [lower, folder] of folders) {
    const url = await remoteOf(c, folder)
    names.set(lower, (url ? repoOfRemote(url, hosts) : null) ?? lower)
  }
  return [...names.values()]
}

async function list(c: RouteCtx, f: ListQuery): Promise<RouteOut> {
  const g = ghOf(c)
  const all = f.repos.length ? f.repos.filter(isRepo) : await repoCasing(c, await projectRepos(c))
  const svc = await servicesView(c)
  const connected = { github: svc.github === 'ok', gitlab: svc.gitlab.state === 'ok' }
  // Only a connected service shows. A repository whose service is not connected hides, unless that leaves nothing to show.
  const repos = all.filter((r) => connected[serviceOf(r)])
  if (!all.length) return say(200, { viewer: null, entries: [], errors: [], truncated: false, repos: [], connected } satisfies PullList)
  if (!repos.length) return fail(serviceOf(all[0]!) === 'gitlab' ? { ok: false, error: svc.gitlab.state === 'missing' ? 'glab_missing' : 'glab_login', text: '' } : { ok: false, error: svc.github === 'missing' ? 'gh_missing' : 'gh_login', text: '' })
  const hub = repos.filter((r) => serviceOf(r) === 'github')
  const chunks: string[][] = []
  for (let i = 0; i < hub.length; i += 6) chunks.push(hub.slice(i, i + 6))
  let viewer: string | null = null
  let truncated = false
  let fatal: Fail | null = null
  const errors: PullList['errors'] = []
  const entries = new Map<string, PullEntry>()
  const lab = repos.filter((r) => serviceOf(r) === 'gitlab')
  const labDone = lab.length ? gl.glList(c, f, lab) : null
  await Promise.all(chunks.map(async (chunk) => {
    let after: string | null = null
    for (let page = 0; page < f.pages; page++) {
      let r = await gql(g, listQuery(!noStacks), { q: searchString(f, chunk), first: 50, after })
      if (!r.ok && !noStacks && r.error === 'other' && /stack/i.test(r.text)) {
        noStacks = true
        r = await gql(g, listQuery(false), { q: searchString(f, chunk), first: 50, after })
      }
      if (!r.ok) {
        if (r.error === 'gh_missing' || r.error === 'gh_login') fatal = r
        else errors.push(...chunk.map((repo) => ({ repo, message: r.error })))
        return
      }
      viewer = str(obj(r.data.viewer).login) ?? viewer
      const s = obj(r.data.search)
      for (const n of nodes(s)) {
        const e = entryOf(n, viewer)
        if (e) entries.set(`${e.repo.toLowerCase()}#${e.number}`, e)
      }
      const more = obj(s.pageInfo)
      if (more.hasNextPage !== true) return
      after = str(more.endCursor)
      if (page === f.pages - 1) truncated = true
    }
  }))
  const lr = labDone ? await labDone : null
  if (lr && !lr.ok) fatal ??= lr
  else if (lr) {
    for (const e of lr.v.entries) entries.set(`${e.repo.toLowerCase()}#${e.number}`, e)
    errors.push(...lr.v.errors)
    truncated ||= lr.v.truncated
    viewer ??= lr.v.viewer
  }
  if (fatal) return fail(fatal)
  const v: string | null = viewer
  // viewerReviewRequested was read against the login of the page that answered first: set it again against the final one.
  const rows = [...entries.values()].map((e) => ({ ...e, viewerReviewRequested: !!v && e.viewerReviewRequested }))
  return say(200, { viewer: v, entries: rows, errors, truncated, repos, connected } satisfies PullList)
}

/** Line counts, which the search leaves out (asking for them there slows it by about half): read for the rows on screen. */
async function stats(c: RouteCtx, items: { repo: string; number: number }[]): Promise<RouteOut> {
  const ok = items.filter((i) => isRepo(i.repo) && Number.isInteger(i.number) && i.number > 0).slice(0, 50)
  if (!ok.length) return say(200, { stats: [] })
  const hub = ok.filter((i) => serviceOf(i.repo) === 'github')
  const lab = ok.filter((i) => serviceOf(i.repo) === 'gitlab')
  const out: { repo: string; number: number; additions: number; deletions: number }[] = lab.length ? await gl.glStats(c, lab) : []
  if (hub.length) {
    const q = `query { ${hub.map((i, k) => { const [o, n] = i.repo.split('/'); return `p${k}: repository(owner: "${o}", name: "${n}") { pullRequest(number: ${i.number}) { additions deletions } }` }).join(' ')} }`
    const r = await gql(ghOf(c), q)
    if (!r.ok) return fail(r)
    out.push(...hub.map((i, k) => { const p = obj(obj(r.data[`p${k}`]).pullRequest); return { repo: i.repo, number: i.number, additions: num(p.additions), deletions: num(p.deletions) } }))
  }
  return say(200, { stats: out })
}

// --- one pull request ---------------------------------------------------------------------------------

const DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $headRef: String!) { viewer { login }
  repository(owner: $owner, name: $name) { viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed defaultBranchRef { name }
    pullRequest(number: $number) { id ${REACTIONS_Q} number title url body state isDraft locked mergeable reviewDecision additions deletions changedFiles createdAt updatedAt mergedAt closedAt
      headRefName baseRefName headRefOid isCrossRepository headRepository { nameWithOwner viewerPermission } headRef { id }
      author { ${ACTOR} } autoMergeRequest { mergeMethod } viewerCanUpdate viewerDidAuthor viewerCanUpdateBranch
      baseRef { compare(headRef: $headRef) { behindBy } }
      reviewRequests(first: 50) { nodes { requestedReviewer { ... on User { login name avatarUrl } ... on Bot { login avatarUrl } ... on Team { slug teamName: name teamAvatarUrl: avatarUrl } } } }
      labels(first: 100) { nodes { name color description } }
      head: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { ${CONTEXTS} } } } } } }
      commits(last: 100) { nodes { commit { oid messageHeadline committedDate authors(first: 3) { nodes { name user { login avatarUrl } } } } } }
      comments(first: 100) { totalCount nodes { id body createdAt lastEditedAt url isMinimized ${REACTIONS_Q} author { ${ACTOR} } } }
      reviews(first: 100) { nodes { id body state submittedAt lastEditedAt url isMinimized ${REACTIONS_Q} author { ${ACTOR} } } }
      reviewThreads(first: 100) { nodes { id isResolved isOutdated path line diffSide viewerCanResolve
        comments(first: 30) { nodes { id body createdAt lastEditedAt url isMinimized ${REACTIONS_Q} author { ${ACTOR} } } } } } } } }`

/** GitHub's reaction groups, in the app's order; the viewer is counted but not named. */
export function reactionsOf(groups: unknown): Reaction[] {
  const by = new Map(arr(groups).filter(isObj).map((g) => [str(g.content) ?? '', g] as const))
  return REACTIONS.flatMap((content): Reaction[] => {
    const g = by.get(content.toUpperCase().replace('-', '_'))
    const r = obj(g?.reactors)
    const count = num(r.totalCount)
    const me = g?.viewerHasReacted === true
    return g && count > 0 ? [{ content, count, viewerHasReacted: me, actors: me ? [] : nodes(r).flatMap((n) => str(n.login) ?? []).slice(0, 10) }] : []
  })
}
const commentOf = (n: Json): PullComment | null => {
  if (n.isMinimized === true) return null
  const reactions = reactionsOf(n.reactionGroups)
  return { id: str(n.id) ?? '', author: actor(n.author), body: str(n.body) ?? '', createdAt: str(n.createdAt) ?? str(n.submittedAt) ?? '', editedAt: str(n.lastEditedAt), url: str(n.url), ...(reactions.length ? { reactions } : {}) }
}

export function detailOf(data: Json, repo: string, number: number, now: number): PullDetail | null {
  const r = obj(data.repository)
  const p = obj(r.pullRequest)
  if (!str(p.url)) return null
  const viewer = str(obj(data.viewer).login)
  const perm = str(r.viewerPermission) ?? 'READ'
  const write = perm === 'ADMIN' || perm === 'MAINTAIN' || perm === 'WRITE'
  const state = lowerState(p.state)
  const draft = p.isDraft === true
  const behind = num(obj(obj(p.baseRef).compare).behindBy)
  const mergeMethods: Record<MergeMethod, boolean> = { merge: r.mergeCommitAllowed === true, squash: r.squashMergeAllowed === true, rebase: r.rebaseMergeAllowed === true }
  const autoRaw = str(obj(p.autoMergeRequest).mergeMethod)
  const autoMerge: MergeMethod | null = autoRaw === 'SQUASH' ? 'squash' : autoRaw === 'REBASE' ? 'rebase' : autoRaw === 'MERGE' ? 'merge' : null
  const canUpdate = p.viewerCanUpdate === true
  const headWrite = ['ADMIN', 'MAINTAIN', 'WRITE'].includes(str(obj(p.headRepository).viewerPermission) ?? '')
  const defaultBranch = str(obj(r.defaultBranchRef).name)
  const actions: PullAction[] = []
  const open = state === 'open'
  if (open && !draft && write && Object.values(mergeMethods).some(Boolean)) actions.push('merge')
  if (open && draft && canUpdate) actions.push('ready')
  if (open && !draft && canUpdate) actions.push('draft')
  if (open && canUpdate) actions.push('close')
  if (state === 'closed' && canUpdate) actions.push('reopen')
  if (open && p.viewerCanUpdateBranch === true && behind > 0) actions.push('update-branch')
  if (open && !draft && write && r.autoMergeAllowed === true && !autoMerge) actions.push('enable-auto-merge')
  if (open && write && autoMerge) actions.push('disable-auto-merge')
  if (!open && headWrite && obj(p.headRef).id !== undefined && obj(p.headRef).id !== null && str(p.headRefName) !== defaultBranch) actions.push('delete-branch')
  const own = p.viewerDidAuthor === true
  const reviewers = nodes(p.reviewRequests).flatMap((n): Actor[] => {
    const q = obj(n.requestedReviewer)
    const a = actor(q)
    return a ? [a] : str(q.slug) ? [{ login: str(q.slug)!, name: str(q.teamName), avatar: str(q.teamAvatarUrl) }] : []
  })
  const checks = checksOf(nodes(obj(obj(obj(nodes(p.head)[0]).commit).statusCheckRollup).contexts))
  const threads: PullThread[] = nodes(p.reviewThreads).map((t) => ({ id: str(t.id) ?? '', path: str(t.path) ?? '', line: num(t.line) || null, side: t.diffSide === 'LEFT' ? ('left' as const) : ('right' as const),
    resolved: t.isResolved === true, outdated: t.isOutdated === true, canResolve: t.viewerCanResolve === true,
    comments: nodes(t.comments).flatMap((n) => { const c = commentOf(n); return c ? [c] : [] }) })).filter((t) => t.comments.length > 0)
  const commits: PullCommit[] = nodes(p.commits).map((n) => obj(n.commit)).map((cm) => ({ oid: str(cm.oid) ?? '', headline: str(cm.messageHeadline) ?? '', date: str(cm.committedDate) ?? '',
    authors: nodes(cm.authors).flatMap((a) => { const u = actor(a.user); return u ? [{ ...u, name: str(a.name) ?? u.name }] : [] }) }))
  const reviews: PullReviewItem[] = nodes(p.reviews).flatMap((n) => { const c = commentOf(n); return c ? [{ ...c, state: str(n.state) ?? 'COMMENTED' }] : [] })
  const issue = obj(p.comments)
  return { repo, number, title: str(p.title) ?? '', body: str(p.body) ?? '', url: str(p.url) ?? '', author: actor(p.author), state, draft, mergeability: mergeability(p.mergeable),
    additions: num(p.additions), deletions: num(p.deletions), changedFiles: num(p.changedFiles), headBranch: str(p.headRefName) ?? '', headSha: str(p.headRefOid), baseBranch: str(p.baseRefName) ?? '',
    headRepo: str(obj(p.headRepository).nameWithOwner), createdAt: str(p.createdAt) ?? '', updatedAt: str(p.updatedAt) ?? '', mergedAt: str(p.mergedAt), closedAt: str(p.closedAt),
    reviewers, labels: nodes(p.labels).map(label), checks, review: reviewOf(p.reviewDecision) ?? null, mergeMethods, autoMerge, behindBy: p.baseRef ? behind : null, viewer, actions,
    canComment: p.locked !== true || write, canEdit: canUpdate, canRequestReviewers: write || own, ownPull: own, observedAt: now,
    comments: nodes(issue).flatMap((n) => { const c = commentOf(n); return c ? [c] : [] }), reviews, threads, commits,
    commentsTruncated: num(issue.totalCount) > 100, reactions: reactionsOf(p.reactionGroups), subjectId: str(p.id), canReact: p.viewerCanReact === true, stack: null }
}

/** GitHub's native stack this pull request sits in (github.com only: a 404 or any other refusal is "none"), with its place in it. */
export function stackOf(raw: unknown, number: number): PullStack | null {
  const st = obj(arr(raw).filter(isObj)[0])
  const layers = arr(st.pull_requests).filter(isObj).map((l) => {
    const merged = str(l.merged_at) !== null
    return { number: num(l.number), title: str(l.title), draft: l.draft === true, headBranch: str(obj(l.head).ref) ?? '', state: (merged ? 'merged' : str(l.state) === 'closed' ? 'closed' : 'open') as PullState }
  }).filter((l) => l.number > 0)
  const at = layers.findIndex((l) => l.number === number)
  const base = typeof st.base === 'string' ? st.base : str(obj(st.base).ref)
  return at < 0 || num(st.number) <= 0 || !base ? null : { number: num(st.number), url: str(st.html_url) ?? str(st.url) ?? '', base, position: at + 1, layers }
}

async function detail(c: RouteCtx, repo: string, number: number): Promise<{ ok: true; d: PullDetail } | Fail> {
  if (serviceOf(repo) === 'gitlab') {
    const r = await gl.glDetail(c, repo, number)
    return r.ok ? { ok: true, d: r.v } : r
  }
  const [owner, name] = repo.split('/')
  const [r, st] = await Promise.all([gql(ghOf(c), DETAIL_QUERY, { owner, name, number, headRef: `refs/pull/${number}/head` }),
    gh(ghOf(c), ['api', `repos/${repo}/stacks?pull_request=${number}`], { timeoutMs: 15_000 })])
  if (!r.ok) return r
  const d = detailOf(r.data, repo, number, c.now())
  if (!d) return { ok: false, error: 'not_found', text: '' }
  if (st.ok) { try { d.stack = stackOf(JSON.parse(st.out), number) } catch { /* not a stack answer: none */ } }
  return { ok: true, d }
}

// --- files viewed -----------------------------------------------------------------------------------------

const VIEWED_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  id files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path viewerViewedState } } } } }`
export const viewedState = (s: unknown): ViewedState => (s === 'VIEWED' ? 'viewed' : s === 'DISMISSED' ? 'dismissed' : 'unviewed')

/** Only the files the host has a state for; a file missing from the answer is unviewed. */
async function viewed(c: RouteCtx, repo: string, number: number): Promise<{ ok: true; id: string; files: { path: string; state: ViewedState }[]; truncated: boolean } | Fail> {
  // GitLab keeps no viewed marks of its own: the app does, per merge request.
  if (serviceOf(repo) === 'gitlab') return { ok: true, id: '', files: gl.viewedFiles(c.db, repo, number).map((path) => ({ path, state: 'viewed' as const })), truncated: false }
  const [owner, name] = repo.split('/')
  const files: { path: string; state: ViewedState }[] = []
  let id = ''
  let after: string | null = null
  for (let page = 0; page < 10; page++) {
    const r = await gql(ghOf(c), VIEWED_QUERY, { owner, name, number, after })
    if (!r.ok) return r
    const pr = obj(obj(r.data.repository).pullRequest)
    id = str(pr.id) ?? id
    const f = obj(pr.files)
    for (const n of nodes(f)) { const s = viewedState(n.viewerViewedState); if (s !== 'unviewed') files.push({ path: str(n.path) ?? '', state: s }) }
    const more = obj(f.pageInfo)
    if (more.hasNextPage !== true) return { ok: true, id, files, truncated: false }
    after = str(more.endCursor)
  }
  return { ok: true, id, files, truncated: true }
}

/** GitHub has no bulk form of either mutation: one alias per file makes a burst of presses one request. */
export function viewedMutation(files: readonly { viewed: boolean }[]): string {
  return `mutation($id: ID!${files.map((_, i) => `, $p${i}: String!`).join('')}) { ${files.map((f, i) =>
    `m${i}: ${f.viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed'}(input: { pullRequestId: $id, path: $p${i} }) { clientMutationId }`).join(' ')} }`
}

// --- actions ----------------------------------------------------------------------------------------------

const METHOD_FLAG: Record<MergeMethod, string> = { merge: '--merge', squash: '--squash', rebase: '--rebase' }
const isMethod = (v: unknown): v is MergeMethod => v === 'merge' || v === 'squash' || v === 'rebase'

const sent = (r: { ok: true } | Fail | GhOut): RouteOut => (r.ok ? say(200, { ok: true }) : fail(r))

async function act(c: RouteCtx, repo: string, number: number, action: PullAction, b: Json): Promise<RouteOut> {
  let headSha: string | null = null
  if (b.headSha !== undefined && b.headSha !== null) {
    if (typeof b.headSha !== 'string' || !FULL_SHA.test(b.headSha)) return bad()
    headSha = b.headSha
  }
  if (serviceOf(repo) === 'gitlab') {
    const r = await gl.glAct(c, repo, number, action, { mergeMethod: isMethod(b.mergeMethod) ? b.mergeMethod : null, updateMethod: b.updateMethod, headSha }, async () => { const d = await detail(c, repo, number); return d.ok ? { ok: true, v: d.d } : d })
    forget()
    return sent(r)
  }
  const g = ghOf(c)
  const n = String(number)
  const base = ['-R', repo]
  const method = isMethod(b.mergeMethod) ? b.mergeMethod : null
  const match = headSha ? ['--match-head-commit', headSha] : []
  let r: GhOut
  switch (action) {
    case 'merge': r = await gh(g, ['pr', 'merge', n, ...base, METHOD_FLAG[method ?? 'merge'], ...match], { timeoutMs: 60_000 }); break
    case 'enable-auto-merge': r = await gh(g, ['pr', 'merge', n, ...base, '--auto', METHOD_FLAG[method ?? 'merge'], ...match], { timeoutMs: 60_000 }); break
    case 'disable-auto-merge': r = await gh(g, ['pr', 'merge', n, ...base, '--disable-auto']); break
    case 'ready': r = await gh(g, ['pr', 'ready', n, ...base]); break
    case 'draft': r = await gh(g, ['pr', 'ready', n, ...base, '--undo']); break
    case 'close': r = await gh(g, ['pr', 'close', n, ...base]); break
    case 'reopen': r = await gh(g, ['pr', 'reopen', n, ...base]); break
    case 'update-branch': r = await gh(g, ['pr', 'update-branch', n, ...base, ...(b.updateMethod === 'rebase' ? ['--rebase'] : [])], { timeoutMs: 60_000 }); break
    case 'delete-branch': {
      const d = await detail(c, repo, number)
      if (!d.ok) return fail(d)
      if (!d.d.actions.includes('delete-branch') || !d.d.headRepo) return say(409, { error: 'forbidden', text: '' })
      r = await gh(g, ['api', '-X', 'DELETE', `repos/${d.d.headRepo}/git/refs/heads/${d.d.headBranch.split('/').map(encodeURIComponent).join('/')}`])
      break
    }
  }
  forget()
  return r.ok ? say(200, { ok: true }) : fail(r)
}

const body = (v: unknown): string | null => (typeof v === 'string' && v.trim() && v.length <= 65_536 ? v : null)

async function comment(c: RouteCtx, repo: string, number: number, text: string): Promise<RouteOut> {
  if (serviceOf(repo) === 'gitlab') return sent(await gl.glComment(c, repo, number, text))
  const r = await gh(ghOf(c), ['pr', 'comment', String(number), '-R', repo, '--body-file', '-'], { input: text })
  return r.ok ? say(200, { ok: true }) : fail(r)
}

async function edit(c: RouteCtx, repo: string, number: number, b: Json): Promise<RouteOut> {
  const title = typeof b.title === 'string' ? b.title.trim() : null
  const text = typeof b.body === 'string' && b.body.length <= 65_536 ? b.body : null
  if (title === null && text === null) return say(400, { error: 'bad_request' })
  if (title !== null && (!title || title.length > 1024)) return say(400, { error: 'bad_request' })
  if (serviceOf(repo) === 'gitlab') return sent(await gl.glEdit(c, repo, number, { title, body: text }))
  const r = await gh(ghOf(c), ['pr', 'edit', String(number), '-R', repo, ...(title === null ? [] : ['--title', title]), ...(text === null ? [] : ['--body-file', '-'])], { ...(text === null ? {} : { input: text }) })
  return r.ok ? say(200, { ok: true }) : fail(r)
}

const VERDICT = { comment: 'COMMENT', approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES' } as const
async function review(c: RouteCtx, repo: string, number: number, b: Json): Promise<RouteOut> {
  const verdict = typeof b.verdict === 'string' && b.verdict in VERDICT ? VERDICT[b.verdict as keyof typeof VERDICT] : null
  const text = typeof b.body === 'string' && b.body.length <= 65_536 ? b.body : null
  if (!verdict || text === null) return say(400, { error: 'bad_request' })
  const drafts = arr(b.comments).filter(isObj).slice(0, 200).flatMap((d) => {
    const line = num(d.line)
    const t = body(d.body)
    const p = str(d.path)
    if (!p || !line || !t) return []
    const side = d.side === 'left' ? 'LEFT' : 'RIGHT'
    const start = num(d.startLine)
    return [{ path: p, line, side, body: t, ...(start && start < line ? { start_line: start, start_side: side } : {}) }]
  })
  if (verdict === 'COMMENT' && !text.trim() && !drafts.length) return say(400, { error: 'bad_request' })
  if (serviceOf(repo) === 'gitlab') {
    return sent(await gl.glReview(c, repo, number, { verdict: b.verdict as 'comment' | 'approve' | 'request-changes', body: text, comments: drafts.map((d) => ({ path: d.path, line: d.line, side: d.side === 'LEFT' ? 'left' : 'right', body: d.body })) }))
  }
  const commit = typeof b.headSha === 'string' && SHA.test(b.headSha) ? b.headSha : null
  const r = await gh(ghOf(c), ['api', '-X', 'POST', `repos/${repo}/pulls/${number}/reviews`, '--input', '-'],
    { input: JSON.stringify({ event: verdict, body: text, comments: drafts, ...(commit ? { commit_id: commit } : {}) }) })
  return r.ok ? say(200, { ok: true }) : fail(r)
}

async function threadWrite(c: RouteCtx, b: Json, kind: 'reply' | 'resolve'): Promise<RouteOut> {
  const id = str(b.threadId)
  if (!id || !/^[\w=+/-]{4,200}$/.test(id)) return say(400, { error: 'bad_request' })
  const at = ref(b)
  if (at && serviceOf(at.repo) === 'gitlab') {
    if (kind === 'resolve') return sent(await gl.glThreadResolve(c, at.repo, at.number, id, b.resolved === true))
    const t = body(b.body)
    return t ? sent(await gl.glThreadReply(c, at.repo, at.number, id, t)) : say(400, { error: 'bad_request' })
  }
  if (kind === 'reply') {
    const t = body(b.body)
    if (!t) return say(400, { error: 'bad_request' })
    const r = await gql(ghOf(c), 'mutation($t: ID!, $b: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $t, body: $b }) { comment { id } } }', { t: id, b: t })
    return r.ok ? say(200, { ok: true }) : fail(r)
  }
  const resolved = b.resolved === true
  const r = await gql(ghOf(c), `mutation($t: ID!) { ${resolved ? 'resolveReviewThread' : 'unresolveReviewThread'}(input: { threadId: $t }) { thread { isResolved } } }`, { t: id })
  return r.ok ? say(200, { ok: true }) : fail(r)
}

const CONTENT = new Map<ReactionContent, string>(REACTIONS.map((x) => [x, x.toUpperCase().replace('-', '_')]))
/** React to the description (GitLab: no `subjectId`; GitHub: the pull request's own id) or to a comment, and take it back. */
async function reaction(c: RouteCtx, repo: string, number: number, b: Json): Promise<RouteOut> {
  const content = REACTIONS.find((x) => x === b.content)
  const subject = b.subjectId === undefined || b.subjectId === null ? null : str(b.subjectId)
  if (!content || typeof b.reacted !== 'boolean' || (subject !== null && !/^[\w=+/:-]{1,200}$/.test(subject))) return say(400, { error: 'bad_request' })
  if (serviceOf(repo) === 'gitlab') return sent(await gl.glReaction(c, repo, number, subject, content, b.reacted))
  if (subject === null) return say(400, { error: 'bad_request' })
  const r = await gql(ghOf(c), `mutation($s: ID!, $c: ReactionContent!) { ${b.reacted ? 'addReaction' : 'removeReaction'}(input: { subjectId: $s, content: $c }) { reaction { content } } }`, { s: subject, c: CONTENT.get(content) })
  return r.ok ? say(200, { ok: true }) : fail(r)
}

async function reviewers(c: RouteCtx, repo: string, number: number, b: Json): Promise<RouteOut> {
  const logins = arr(b.logins).filter((x): x is string => typeof x === 'string' && /^[\w.-]+$/.test(x)).slice(0, 25)
  if (!logins.length) return say(400, { error: 'bad_request' })
  if (serviceOf(repo) === 'gitlab') return sent(await gl.glReviewers(c, repo, number, logins, b.requested !== false))
  const r = await gh(ghOf(c), ['api', '-X', b.requested === false ? 'DELETE' : 'POST', `repos/${repo}/pulls/${number}/requested_reviewers`, '--input', '-'], { input: JSON.stringify({ reviewers: logins }) })
  return r.ok ? say(200, { ok: true }) : fail(r)
}

async function reviewerCandidates(c: RouteCtx, repo: string, q: string): Promise<RouteOut> {
  if (serviceOf(repo) === 'gitlab') { const r = await gl.glReviewerCandidates(c, repo, q); return r.ok ? say(200, { users: r.v }) : fail(r) }
  const [owner, name] = repo.split('/')
  const r = await gql(ghOf(c), 'query($owner: String!, $name: String!, $q: String) { repository(owner: $owner, name: $name) { assignableUsers(first: 50, query: $q) { nodes { login name avatarUrl } } } }', { owner, name, q: q.trim() || null })
  if (!r.ok) return fail(r)
  return say(200, { users: nodes(obj(obj(r.data.repository).assignableUsers)).flatMap((n) => { const a = actor(n); return a ? [a] : [] }) })
}

async function labelCandidates(c: RouteCtx, repo: string): Promise<RouteOut> {
  if (serviceOf(repo) === 'gitlab') { const r = await gl.glLabelCandidates(c, repo); return r.ok ? say(200, { labels: r.v }) : fail(r) }
  const [owner, name] = repo.split('/')
  const r = await gql(ghOf(c), 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { labels(first: 100, orderBy: { field: NAME, direction: ASC }) { nodes { name color description } } } }', { owner, name })
  return r.ok ? say(200, { labels: nodes(obj(obj(r.data.repository).labels)).map(label) }) : fail(r)
}

async function labels(c: RouteCtx, repo: string, number: number, b: Json): Promise<RouteOut> {
  const names = arr(b.labels).filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 100).slice(0, 25)
  if (!names.length) return say(400, { error: 'bad_request' })
  if (serviceOf(repo) === 'gitlab') return sent(await gl.glLabels(c, repo, number, names, b.applied !== false))
  if (b.applied !== false) {
    const r = await gh(ghOf(c), ['api', '-X', 'POST', `repos/${repo}/issues/${number}/labels`, '--input', '-'], { input: JSON.stringify({ labels: names }) })
    return r.ok ? say(200, { ok: true }) : fail(r)
  }
  for (const l of names) {
    const r = await gh(ghOf(c), ['api', '-X', 'DELETE', `repos/${repo}/issues/${number}/labels/${encodeURIComponent(l)}`])
    if (!r.ok && r.error !== 'not_found') return fail(r)
  }
  return say(200, { ok: true })
}

// --- the patch --------------------------------------------------------------------------------------------

const PATCH_MAX = 8 * 1024 * 1024
/** The whole change (or one commit of it) as a unified diff; GitHub refuses past 300 files or 20,000 lines. */
async function patch(c: RouteCtx, repo: string, number: number, commit: string | null): Promise<RouteOut> {
  if (serviceOf(repo) === 'gitlab') {
    const g = await gl.glPatch(c, repo, number, commit)
    return g.ok ? say(200, g.v) : fail(g)
  }
  const r = await gh(ghOf(c), ['api', '-H', 'Accept: application/vnd.github.v3.diff', commit ? `repos/${repo}/commits/${commit}` : `repos/${repo}/pulls/${number}`], { timeoutMs: 60_000, maxOut: PATCH_MAX })
  if (!r.ok) return r.error === 'too_large' ? say(200, { patch: '', files: [], tooLarge: true }) : fail(r)
  let text = r.out
  const truncated = text.length >= PATCH_MAX
  if (truncated) text = text.slice(0, Math.max(0, text.lastIndexOf('\ndiff --git ')) + 1)
  const files = splitPatch(text).map(({ patch: p, ...f }) => ({ ...f, patch: p }))
  return say(200, { files, truncated, tooLarge: false })
}

// --- the review guide -------------------------------------------------------------------------------------

const runs = new Map<string, GuideRun>()
const guideKey = (repo: string, n: number): string => `${repo.toLowerCase()}#${n}`
const storedGuide = (db: Db, repo: string, n: number): Guide | null => {
  const row = one<{ guide: string }>(db, 'SELECT guide FROM pr_review_guides WHERE repo = ? AND number = ?', repo.toLowerCase(), n)
  try { return row ? (JSON.parse(row.guide) as Guide) : null } catch { return null }
}

async function guideRead(c: RouteCtx, repo: string, number: number): Promise<RouteOut> {
  const d = await detail(c, repo, number)
  return say(200, { guide: storedGuide(c.db, repo, number), run: runs.get(guideKey(repo, number)) ?? null, currentHeadSha: d.ok ? d.d.headSha : null } satisfies GuideResult)
}

async function guideWrite(c: RouteCtx, repo: string, number: number): Promise<RouteOut> {
  const d = await detail(c, repo, number)
  if (!d.ok) return fail(d)
  const head = d.d.headSha
  if (!head) return say(409, { error: 'no_head' })
  const key = guideKey(repo, number)
  const going = runs.get(key)
  if (going?.state === 'running' && going.headSha === head) return say(200, { started: false })
  if (pick(guideSettings(c), 'reviewGuidesEnabled') !== true) return say(409, { error: 'guides_off' })
  const folder = (await projectRepos(c)).get(repo.toLowerCase())
  if (!folder) return say(409, { error: 'no_checkout' })
  const bin = findCli('claude')
  const env = c.helperLogin ? c.helperLogin({ cwd: folder }) : {}
  if (!bin || !env) return say(409, { error: 'no_writer' })
  const mine: GuideRun = { state: 'running', headSha: head, startedAt: new Date(c.now()).toISOString() }
  runs.set(key, mine)
  void (async () => {
    try {
      await writeGuide(c, folder, { ...bin, env: { ...bin.env, ...env } }, d.d, head)
      if (runs.get(key) === mine) runs.delete(key)
    } catch (e) {
      if (runs.get(key) === mine) runs.set(key, { state: 'failed', headSha: head, failedAt: new Date(c.now()).toISOString(), detail: tail(e instanceof Error ? e.message : String(e)) || 'The review guide could not be written.' })
    }
  })()
  return say(200, { started: true })
}

/** "Guias de revisão": the settings that decide whether a guide is written, by which model and with which extra instructions. */
const guideSettings = (c: RouteCtx): Partial<Settings>['prefs'] => kvGet<Partial<Settings>>(c.db, KV.settings)?.prefs

/** The `--model` of the guide's run: only the Claude CLI writes guides, defaulting to the cheapest Claude model when none is set. */
export function guideModelArgs(prefs: Partial<Settings>['prefs']): string[] {
  const chosen = parseModelSelection(String(pick(prefs, 'reviewGuideModel')))
  const model = chosen?.provider === 'claude' && chosen.model ? chosen.model : CHEAPEST_HELPER_MODEL.claude!
  return ['--model', model]
}

/** The headless run that reads someone else's code: their settings never load, there is no shell, and no permission is
 *  given ahead: what would ask (a file outside the checkout and the person's own allowed folders) is refused. */
export const guideArgs = (prefs: Partial<Settings>['prefs']): string[] =>
  [...HELPER_ARGS, ...guideModelArgs(prefs), '--permission-mode', 'manual', '--tools', 'Read,Grep,Glob']

async function writeGuide(c: RouteCtx, folder: string, claude: Bin, d: PullDetail, head: string): Promise<void> {
  const repo = await repoAt(c, folder)
  if (!repo || repo.shadow) throw new Error('This project has no Git checkout.')
  const root = repo.root
  const id = randomUUID().slice(0, 8)
  const headRef = `refs/openwizard/guide/${id}/head`
  const baseRef = `refs/openwizard/guide/${id}/base`
  const dir = path.join(c.dirs.worktrees, `guide-${id}`)
  const git = async (cwd: string, args: string[], timeoutMs = 60_000): Promise<string> => {
    const r = await gitOut(c, cwd, args, { timeoutMs, noFilters: repo })
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.err}`)
    return r.out
  }
  try {
    if (d.baseBranch.startsWith('+') || d.baseBranch.includes(':') || d.baseBranch.startsWith('-')) throw new Error("The pull request's base branch name is not one git can fetch.")
    await git(root, ['check-ref-format', '--branch', d.baseBranch])
    const remoteHead = serviceOf(d.repo) === 'gitlab' ? `refs/merge-requests/${d.number}/head` : `refs/pull/${d.number}/head`
    await git(root, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', 'origin', `+${remoteHead}:${headRef}`, `+refs/heads/${d.baseBranch}:${baseRef}`], 5 * 60_000)
    const sha = (await git(root, ['rev-parse', '--verify', `${headRef}^{commit}`])).trim()
    if (!sha.startsWith(head.slice(0, 7))) throw new Error('The pull request changed while the guide was starting. Try again.')
    await git(root, ['worktree', 'add', '--detach', '--quiet', dir, sha], 5 * 60_000)
    const baseCommit = (await git(dir, ['merge-base', baseRef, 'HEAD'])).trim()
    const diff = (extra: string[]) => git(dir, ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', ...extra, `${baseCommit}...HEAD`], 120_000)
    const [stat, log, patch] = await Promise.all([diff(['--stat']), git(dir, ['log', '--no-color', '--oneline', `${baseCommit}..HEAD`]), diff([])])
    const prompt = guidePrompt({ stat, log, diff: patch, number: d.number, title: d.title, description: d.body, baseBranch: d.baseBranch, baseCommit, settledReview: settledReview(d.threads), instructions: String(pick(guideSettings(c), 'reviewGuideInstructions')) })
    const modelArgs = guideModelArgs(guideSettings(c))
    const [change, answer] = await Promise.all([
      Promise.all([diff(['--name-only', '-z']), diff(['--unified=0'])]).then(([names, p]) => parseGuideChange(names, p)),
      execBin(claude, guideArgs(guideSettings(c)),
        { cwd: dir, env: GH_ENV, timeoutMs: 20 * 60_000, input: prompt, maxOut: 4 * 1024 * 1024, claude: true }),
    ])
    if (answer.code !== 0) throw new Error(answer.err || answer.out || 'The agent that reads the change did not answer.')
    let text = answer.out
    try { const j = obj(JSON.parse(answer.out)); text = str(j.result) ?? text } catch { /* plain text answer */ }
    const usage = parseClaudeHelperUsage(answer.out, prompt, text)
    recordHelperUsage(c.db, { kind: 'review_guide', provider: 'claude', model: modelArgs[1] ?? null, ...usage, at: c.now() })
    const stops = parseGuideAnswer(text)
    if (!stops) throw new Error('The agent did not answer with a tour.')
    const guide: Guide = { headSha: head, generatedAt: new Date(c.now()).toISOString(), stops: normalizeGuide(stops, change) }
    sqlRun(c.db, 'INSERT INTO pr_review_guides (repo, number, guide) VALUES (?, ?, ?) ON CONFLICT (repo, number) DO UPDATE SET guide = excluded.guide', d.repo.toLowerCase(), d.number, JSON.stringify(guide))
  } finally {
    await gitOut(c, root, ['worktree', 'remove', '--force', dir]).catch(() => undefined)
    fs.rmSync(dir, { recursive: true, force: true })
    await gitOut(c, root, ['update-ref', '-d', headRef]).catch(() => undefined)
    await gitOut(c, root, ['update-ref', '-d', baseRef]).catch(() => undefined)
  }
}

// --- sync: a conversation's linked pull requests -------------------------------------------------------------

const PR_VIEW = 'title,state,isDraft,reviewDecision,statusCheckRollup,headRefOid,updatedAt'
export type PrRead = { title: string | null; state: 'open' | 'closed' | 'merged' | null; draft: boolean; review: string | null; checks: string | null; headSha: string | null; updatedAt: number | null }

/** `gh pr view --json` of a linked pull request, as the columns the sync keeps. */
export function readOf(j: Json): PrRead {
  const raw = (str(j.state) ?? '').toLowerCase()
  const checks = classifyChecks(checksOf(j.statusCheckRollup))
  const at = Date.parse(str(j.updatedAt) ?? '')
  return { title: str(j.title)?.trim() || null, state: raw === 'open' || raw === 'merged' || raw === 'closed' ? raw : null, draft: j.isDraft === true, review: reviewOf(j.reviewDecision) ?? null,
    checks: checks === 'none' ? null : checks, headSha: str(j.headRefOid), updatedAt: Number.isFinite(at) ? at : null }
}

const failedAt = new Map<string, number>()
/** Reads each given linked pull request and stores the answer; returns the conversations whose list changed. */
export async function syncRows(db: Db, g: Gh, rows: readonly ConvPr[], now: number, lab: Glab = { bin: null, cwd: g.cwd }): Promise<Set<string>> {
  const changed = new Set<string>()
  const watched = watchedUrls(db)
  for (let i = 0; i < rows.length; i += 4) {
    await Promise.all(rows.slice(i, i + 4).map(async (row) => {
      const ref = parsePullUrl(row.url)
      if (!ref) return
      let read: PrRead
      let full: PullDetail | undefined
      if (watched.has(row.url)) { // a chat wakes by it: its checks by name, conflict and reviews, in the place of the short read
        const r = await detail({ db, bins: { gh: g.bin, glab: lab.bin }, dirs: { data: g.cwd }, now: () => now } as unknown as RouteCtx, ref.repo, ref.number)
        if (!r.ok) return void failedAt.set(row.url, now)
        full = r.d
        const checks = classifyChecks(full.checks), at = Date.parse(full.updatedAt)
        read = { title: full.title || null, state: full.state, draft: full.draft, review: full.review, checks: checks === 'none' ? null : checks, headSha: full.headSha, updatedAt: Number.isFinite(at) ? at : null }
      } else if (serviceOf(ref.repo) === 'gitlab') {
        const r = await gl.glRead(lab, ref.repo, ref.number)
        if (!r.ok) return void failedAt.set(row.url, now)
        read = r.v
      } else {
        const r = await gh(g, ['pr', 'view', row.url, '--json', PR_VIEW], { timeoutMs: 20_000 })
        if (!r.ok) return void failedAt.set(row.url, now)
        try { read = readOf(obj(JSON.parse(r.out))) } catch { return }
      }
      failedAt.delete(row.url)
      tx(db, () => {
        sqlRun(db, `UPDATE conv_prs SET title = COALESCE(?, title), state = COALESCE(?, state), draft = ?, review = ?, checks = ?, head_sha = ?, updated_at = ?, synced_at = ?
          WHERE url = ?`, read.title, read.state, read.draft ? 1 : 0, read.review, read.checks, read.headSha, read.updatedAt, now, row.url)
        if (full) observePr(db, row.url, full)
        for (const cid of new Set(many<{ conversation_id: string }>(db, 'SELECT conversation_id FROM conv_prs WHERE url = ?', row.url).map((x) => x.conversation_id))) {
          changed.add(cid)
          prunePrWatch(db, cid)
        }
        for (const cid of changed) emit({ db, clock: { now: () => now, random: Math.random }, now }, convStream(cid), 'conversation.prs', { conversationId: cid, prs: convPrs(db, cid) })
      })
    }))
  }
  return changed
}

/** Linked pull requests the sweep reads now: the rule is shared/pulls.ts's syncDue, with a short pause after a failed read. */
export function dueRows(db: Db, now: number, only?: ReadonlySet<string>): ConvPr[] {
  return many<ConvPr>(db, 'SELECT * FROM conv_prs ORDER BY coalesce(synced_at, 0)')
    .filter((r) => (!only || only.has(r.url)) && parsePullUrl(r.url) && syncDue({ state: r.state, syncedAt: r.synced_at, updatedAt: r.updated_at }, now) && now - (failedAt.get(r.url) ?? 0) >= 5 * 60_000).slice(0, 12)
}

/** Starts the sweep: every minute while a window is visible, the linked pull requests that are due; with none, only those a chat wakes by. Returns the stop. */
export function startPrSync(k: { db: Db; gh(): Bin | null; glab?(): Bin | null; dataDir: string; now(): number; isVisible?(): boolean; news(): void }): () => void {
  let busy = false
  const t = setInterval(() => {
    const only = k.isVisible && !k.isVisible() ? watchedUrls(k.db) : undefined
    if (only && !only.size) return
    k.news() // what waited for the chat to be idle
    const bin = k.gh()
    const labBin = k.glab?.() ?? null
    if (busy || (!bin && !labBin)) return
    busy = true
    const now = k.now()
    void syncRows(k.db, { bin, cwd: k.dataDir }, dueRows(k.db, now, only).filter((r) => (serviceOf(r.repo) === 'gitlab' ? !!labBin : !!bin)), now, { bin: labBin, cwd: k.dataDir }).then(k.news).catch(() => undefined).finally(() => { busy = false })
  }, MS.prSync)
  t.unref()
  return () => clearInterval(t)
}

// --- routes -----------------------------------------------------------------------------------------------

const ref = (v: Json): { repo: string; number: number } | null => {
  const repo = str(v.repo)
  const number = Number(v.number)
  return repo && isRepo(repo) && Number.isInteger(number) && number > 0 ? { repo, number } : null
}
const query = (url: URL): Json => Object.fromEntries(url.searchParams)
const bad = (): RouteOut => ({ status: 400, body: { error: 'bad_request' } })

const get = (sub: string, fn: (c: RouteCtx, q: Json, url: URL) => Promise<RouteOut>): Route => ({ method: 'GET', path: new RegExp(`^/api/pulls/${sub}$`), run: (c, _r, url) => fn(c, query(url), url) })
const post = (sub: string, fn: (c: RouteCtx, b: Json) => Promise<RouteOut>): Route => ({ method: 'POST', path: new RegExp(`^/api/pulls/${sub}$`), run: (c, _r, _u, _m, b) => fn(c, obj(b)) })
const withRef = (fn: (c: RouteCtx, r: { repo: string; number: number }, b: Json) => Promise<RouteOut>) => (c: RouteCtx, b: Json): Promise<RouteOut> => {
  const r = ref(b)
  return r ? fn(c, r, b) : Promise.resolve(bad())
}
const ACTIONS: readonly PullAction[] = ['merge', 'ready', 'draft', 'close', 'reopen', 'delete-branch', 'update-branch', 'enable-auto-merge', 'disable-auto-merge']

export const pullRoutes: Route[] = [
  get('list', async (c, q) => {
    const filters = (k: string): string[] => (typeof q[k] === 'string' && q[k] ? String(q[k]).split(',').filter(Boolean).slice(0, 10) : [])
    const pick = <T extends string>(v: unknown, ok: readonly T[]): T | undefined => ok.find((x) => x === v)
    const state = pick(q.state, ['all', 'open', 'closed', 'merged'] as const) ?? 'open'
    const involvement = pick(q.involvement, ['all', 'reviewing', 'authored'] as const) ?? 'all'
    const draft = pick(q.draft, ['only', 'hide'] as const)
    const review = pick(q.review, ['approved', 'changes-requested', 'review-required', 'none'] as const)
    const checks = pick(q.checks, ['passing', 'failing'] as const)
    return list(c, { state, involvement, q: str(q.q) ?? '', labels: filters('labels'), repos: filters('repos'), pages: Math.min(4, Math.max(1, Number(q.pages) || 1)),
      ...(draft ? { draft } : {}), ...(review ? { review } : {}), ...(checks ? { checks } : {}), ...(str(q.author) ? { author: str(q.author)!.slice(0, 100) } : {}) })
  }),
  post('stats', (c, b) => stats(c, arr(b.items).filter(isObj).map((i) => ({ repo: str(i.repo) ?? '', number: Number(i.number) })))),
  get('detail', async (c, q) => {
    const r = ref(q)
    if (!r) return bad()
    const d = await detail(c, r.repo, r.number)
    return d.ok ? say(200, d.d) : fail(d)
  }),
  get('patch', async (c, q) => {
    const r = ref(q)
    const commit = typeof q.commit === 'string' && q.commit ? q.commit : null
    if (!r || (commit && !SHA.test(commit))) return bad()
    return patch(c, r.repo, r.number, commit)
  }),
  get('viewed', async (c, q) => {
    const r = ref(q)
    if (!r) return bad()
    const v = await viewed(c, r.repo, r.number)
    return v.ok ? say(200, { files: v.files, truncated: v.truncated }) : fail(v)
  }),
  post('viewed', withRef(async (c, r, b) => {
    const files = arr(b.files).filter(isObj).slice(0, 500).flatMap((f) => (str(f.path) && typeof f.viewed === 'boolean' ? [{ path: str(f.path)!, viewed: f.viewed }] : []))
    if (!files.length) return bad()
    if (serviceOf(r.repo) === 'gitlab') return gl.setViewed(c.db, r.repo, r.number, files), say(200, { ok: true })
    const v = await viewed(c, r.repo, r.number)
    if (!v.ok) return fail(v)
    const variables: Json = { id: v.id }
    files.forEach((f, i) => (variables[`p${i}`] = f.path))
    const w = await gql(ghOf(c), viewedMutation(files), variables)
    return w.ok ? say(200, { ok: true }) : fail(w)
  })),
  post('action', withRef((c, r, b) => (ACTIONS.some((a) => a === b.action) ? act(c, r.repo, r.number, b.action as PullAction, b) : Promise.resolve(bad())))),
  post('comment', withRef((c, r, b) => { const t = body(b.body); return t ? comment(c, r.repo, r.number, t) : Promise.resolve(bad()) })),
  post('edit', withRef((c, r, b) => edit(c, r.repo, r.number, b))),
  post('review', withRef((c, r, b) => review(c, r.repo, r.number, b))),
  post('thread-reply', (c, b) => threadWrite(c, b, 'reply')),
  post('thread-resolve', (c, b) => threadWrite(c, b, 'resolve')),
  post('reaction', withRef((c, r, b) => reaction(c, r.repo, r.number, b))),
  post('reviewers', withRef((c, r, b) => reviewers(c, r.repo, r.number, b))),
  get('reviewer-candidates', async (c, q) => { const r = ref({ ...q, number: 1 }); return r ? reviewerCandidates(c, r.repo, str(q.q) ?? '') : bad() }),
  get('label-candidates', async (c, q) => { const r = ref({ ...q, number: 1 }); return r ? labelCandidates(c, r.repo) : bad() }),
  post('labels', withRef((c, r, b) => labels(c, r.repo, r.number, b))),
  get('guide', async (c, q) => { const r = ref(q); return r ? guideRead(c, r.repo, r.number) : bad() }),
  post('guide', withRef((c, r) => guideWrite(c, r.repo, r.number))),
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/prs\/link$/, async run(c, _req, _url, m, b) {
    const convId = m[1]!
    const url = str(obj(b).url)
    const p = url ? parsePullUrl(url) : null
    if (!p || !one(c.db, 'SELECT 1 FROM conversations WHERE id = ?', convId)) return bad()
    const canonical = pullUrl(p)
    const lab = serviceOf(p.repo) === 'gitlab'
    const r = lab ? await gl.glRead(glabOf(c), p.repo, p.number) : await gh(ghOf(c), ['pr', 'view', canonical, '--json', 'number'], { timeoutMs: 20_000 })
    if (!r.ok) return fail(r)
    const now = c.now()
    const row: ConvPr = { conversation_id: convId, url: canonical, number: p.number, repo: p.repo, title: null, state: null, created_at: now, draft: null, review: null, checks: null, head_sha: null, updated_at: null, synced_at: null }
    tx(c.db, () => {
      sqlRun(c.db, 'INSERT OR IGNORE INTO conv_prs (conversation_id, url, number, repo, title, state, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)', convId, canonical, p.number, p.repo, now)
      emit({ db: c.db, clock: { now: c.now, random: Math.random }, now }, convStream(convId), 'conversation.prs', { conversationId: convId, prs: convPrs(c.db, convId) })
    })
    await syncRows(c.db, ghOf(c), [row], now, glabOf(c))
    return say(200, convPrs(c.db, convId))
  } },
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/prs\/unlink$/, async run(c, _req, _url, m, b) {
    const convId = m[1]!
    const url = str(obj(b).url)
    if (!url) return bad()
    const now = c.now()
    tx(c.db, () => {
      sqlRun(c.db, 'DELETE FROM conv_prs WHERE conversation_id = ? AND url = ?', convId, url)
      prunePrWatch(c.db, convId)
      emit({ db: c.db, clock: { now: c.now, random: Math.random }, now }, convStream(convId), 'conversation.prs', { conversationId: convId, prs: convPrs(c.db, convId) })
    })
    return say(200, convPrs(c.db, convId))
  } },
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/prs\/wake$/, async run(c, _req, _url, m, b) {
    const convId = m[1]!, on = obj(b).on
    if (typeof on !== 'boolean' || !one(c.db, 'SELECT 1 FROM conversations WHERE id = ? AND deleted_at IS NULL', convId)) return bad()
    const now = c.now()
    const set = tx(c.db, () => {
      const ok = setPrWatch(c.db, convId, on, now)
      if (ok) emit({ db: c.db, clock: { now: c.now, random: Math.random }, now }, convStream(convId), 'conversation.prs', { conversationId: convId, prs: convPrs(c.db, convId) })
      return ok
    })
    if (!set) return say(409, { error: 'pr_not_open' })
    // What they say right now is where it starts from.
    if (on) await syncRows(c.db, ghOf(c), many<ConvPr>(c.db, 'SELECT * FROM conv_prs WHERE conversation_id = ?', convId).filter((r) => r.state === null || r.state === 'open'), now, glabOf(c))
    return say(200, convPrs(c.db, convId))
  } },
]
