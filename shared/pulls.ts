// Pull requests: the shapes the engine sends and the pure rules the list, the detail and the panel tab share
// (checks roll-up, merge readiness, grouping and sorting, which controls show, the order files are read in).
import { parsePatch, type DiffLine } from './chat/diff.js'

export type PullState = 'open' | 'closed' | 'merged'
export type PullReview = 'approved' | 'changes-requested' | 'review-required'
/** How many times in a row a chat goes on by itself for its pull requests with no word from the person. */
export const PR_WAKES = 5
export type PullChecksState = 'passing' | 'failing' | 'pending'
export type PullMergeability = 'mergeable' | 'conflicting' | 'unknown'
export type MergeMethod = 'merge' | 'squash' | 'rebase'
export type PullAction = 'merge' | 'ready' | 'draft' | 'close' | 'reopen' | 'delete-branch' | 'update-branch' | 'enable-auto-merge' | 'disable-auto-merge'
export type CheckStatus = 'pending' | 'action-required' | 'success' | 'failure' | 'skipped' | 'neutral' | 'cancelled'
export type Verdict = 'comment' | 'approve' | 'request-changes'

export type Actor = { login: string; name: string | null; avatar: string | null }
export type PullLabel = { name: string; color: string | null; description: string | null }
export type PullCheck = { name: string; status: CheckStatus; description: string | null; url: string | null; required?: boolean }

/** Where this one sits in a GitHub stack (listed with the row). */
export type StackSlot = { number: number; position: number; size: number }
export type PullEntry = { stack?: StackSlot; /** Written by the viewer, on the account of its own service. */ mine?: boolean; repo: string; number: number; title: string; url: string; author: Actor | null; headBranch: string; baseBranch: string
  state: PullState; draft: boolean; mergeability: PullMergeability; additions: number; deletions: number; createdAt: string; updatedAt: string
  viewerReviewRequested: boolean; labels: PullLabel[]; review?: PullReview; checks?: PullChecksState }
export type PullList = { viewer: string | null; entries: PullEntry[]; errors: { repo: string; message: string }[]; truncated: boolean; repos: string[]
  /** Which services are signed in: only those show, and the page says how to connect when neither does. */
  connected: { github: boolean; gitlab: boolean } }

export const REACTIONS = ['thumbs-up', 'thumbs-down', 'laugh', 'hooray', 'confused', 'heart', 'rocket', 'eyes'] as const
export type ReactionContent = (typeof REACTIONS)[number]
/** `actors` leaves out the viewer when `viewerHasReacted`; `count` still includes them. */
export type Reaction = { content: ReactionContent; count: number; actors: string[]; viewerHasReacted: boolean }
export const REACTION_EMOJI: Record<ReactionContent, string> = { 'thumbs-up': '👍', 'thumbs-down': '👎', laugh: '😄', hooray: '🎉', confused: '😕', heart: '❤️', rocket: '🚀', eyes: '👀' }
/** A press shown at once on top of what the host last said: the counts the reaction would give. */
export function applyPendingReactions(reactions: readonly Reaction[], pending: ReadonlyMap<ReactionContent, boolean>): Reaction[] {
  if (!pending.size) return [...reactions]
  const by = new Map(reactions.map((r) => [r.content, r] as const))
  for (const [content, reacted] of pending) {
    const cur = by.get(content)
    if (!cur) { if (reacted) by.set(content, { content, count: 1, actors: [], viewerHasReacted: true }); continue }
    if (cur.viewerHasReacted === reacted) continue
    const count = cur.count + (reacted ? 1 : -1)
    if (count <= 0) by.delete(content)
    else by.set(content, { ...cur, count, viewerHasReacted: reacted })
  }
  return REACTIONS.flatMap((c) => by.get(c) ?? [])
}

export type PullComment = { id: string; author: Actor | null; body: string; createdAt: string; editedAt: string | null; url: string | null; reactions?: Reaction[] }
export type PullReviewItem = PullComment & { state: string }
export type ThreadComment = PullComment
export type PullThread = { id: string; path: string; line: number | null; side: 'left' | 'right'; resolved: boolean; outdated: boolean; comments: ThreadComment[]
  canResolve: boolean }
export type PullCommit = { oid: string; headline: string; date: string; authors: Actor[] }
/** A GitHub stack of pull requests: the layers from the bottom (closest to `base`) up, and where this one sits. */
export type PullStack = { number: number; url: string; base: string; position: number
  layers: { number: number; title: string | null; draft: boolean; headBranch: string; state: PullState }[] }
export type PullDetail = { repo: string; number: number; title: string; body: string; url: string; author: Actor | null; state: PullState; draft: boolean
  mergeability: PullMergeability; additions: number; deletions: number; changedFiles: number; headBranch: string; headSha: string | null; baseBranch: string
  headRepo: string | null; createdAt: string; updatedAt: string; mergedAt: string | null; closedAt: string | null; reviewers: Actor[]; labels: PullLabel[]
  checks: PullCheck[]; review: PullReview | null; mergeMethods: Record<MergeMethod, boolean>; autoMerge: MergeMethod | null; behindBy: number | null
  viewer: string | null; actions: PullAction[]; canComment: boolean; canEdit: boolean; canRequestReviewers: boolean
  /** The viewer wrote it: GitHub refuses a verdict of approval or changes on one's own change. */
  ownPull: boolean; observedAt: number
  comments: PullComment[]; reviews: PullReviewItem[]; threads: PullThread[]; commits: PullCommit[]; commentsTruncated: boolean
  /** What the description's reactions are, the host's id to react to it, and whether the viewer may. */
  reactions?: Reaction[]; subjectId?: string | null; canReact?: boolean; stack?: PullStack | null }

export type ViewedState = 'viewed' | 'dismissed' | 'unviewed'
export type ReviewDraft = { path: string; line: number; side: 'left' | 'right'; startLine?: number; body: string }

// --- the guide --------------------------------------------------------------------------------------

export type GuideAttention = { kind: 'tradeoff' | 'contract' | 'product' | 'risk' | 'accessibility'; note: string }
export type GuideExcerpt = { path: string; side: 'new' | 'old'; start: number; end: number; caption: string }
export type GuideNote = { path: string; line: number; title: string; body: string }
export type GuideStop = { title: string; summary: string; attention: GuideAttention | null; excerpts: GuideExcerpt[]; files: { path: string; note?: string }[]
  notes: GuideNote[]; questions: string[] }
export type Guide = { headSha: string; generatedAt: string; stops: GuideStop[] }
export type GuideRun = { state: 'running'; headSha: string; startedAt: string } | { state: 'failed'; headSha: string; failedAt: string; detail: string }
export type GuideResult = { guide: Guide | null; run: GuideRun | null; currentHeadSha: string | null }

// --- identity ---------------------------------------------------------------------------------------

export type Service = 'github' | 'gitlab'
/** A pull request's repository is `owner/name` on GitHub and `host/group/.../project` on GitLab (host first, so a self-hosted one is its own). */
export const serviceOf = (repo: string): Service => (repo.split('/').length >= 3 ? 'gitlab' : 'github')
export const gitlabHost = (repo: string): string => repo.split('/')[0]!
export const gitlabPath = (repo: string): string => repo.split('/').slice(1).join('/')
/** The repository as a person reads it: GitLab's without `gitlab.com/`. */
export const repoLabel = (repo: string): string => (serviceOf(repo) === 'gitlab' && gitlabHost(repo) === 'gitlab.com' ? gitlabPath(repo) : repo)
export const SERVICE_NAME: Record<Service, string> = { github: 'GitHub', gitlab: 'GitLab' }
const REPO_RE = /^(?:[\w.-]+\/[\w.-]+|[\w.-]+(?::\d+)?(?:\/[\w.-]+){2,})$/
export const isRepo = (v: string): boolean => REPO_RE.test(v) && !v.split('/').some((x) => /^\.+$/.test(x))

const PULL_URL = /^https:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i
const MR_URL = /^https:\/\/([\w.-]+(?::\d+)?)\/((?:[\w.-]+\/)+[\w.-]+)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i
/** The repository and number of a GitHub pull request or GitLab merge request link; null for anything else. */
export function parsePullUrl(url: string): { repo: string; number: number } | null {
  const m = PULL_URL.exec(url.trim())
  if (m) return { repo: m[1]!, number: Number(m[2]) }
  const g = MR_URL.exec(url.trim())
  return g ? { repo: `${g[1]!.toLowerCase()}/${g[2]}`, number: Number(g[3]) } : null
}
/** The canonical link of a pull request or merge request. */
export const pullUrl = (p: { repo: string; number: number }): string =>
  serviceOf(p.repo) === 'gitlab' ? `https://${gitlabHost(p.repo)}/${gitlabPath(p.repo)}/-/merge_requests/${p.number}` : `https://github.com/${p.repo}/pull/${p.number}`
export const pullKey = (p: { repo: string; number: number }): string => `${p.repo.toLowerCase()}#${p.number}`
/** The location hash of a pull request's page. */
export const pullHash = (p: { repo: string; number: number }): string => `#/prs/${p.repo}/${p.number}`
export function parsePullHash(hash: string): { repo: string; number: number } | null {
  const m = /^#\/prs\/(.+)\/(\d+)$/.exec(hash)
  return m && isRepo(m[1]!) ? { repo: m[1]!, number: Number(m[2]) } : null
}
/** The command that checks a pull request out on this computer. */
export const checkoutCommand = (p: { repo: string; number: number }): string =>
  serviceOf(p.repo) === 'gitlab' ? `glab mr checkout ${p.number} -R ${gitlabPath(p.repo)}` : `gh pr checkout ${p.number} -R ${p.repo}`

// --- checks -----------------------------------------------------------------------------------------

export type ChecksSummary = 'none' | PullChecksState
export function classifyChecks(checks: readonly PullCheck[]): ChecksSummary {
  if (!checks.length) return 'none'
  if (checks.some((c) => c.status === 'failure' || c.status === 'cancelled')) return 'failing'
  if (checks.some((c) => c.status === 'pending' || c.status === 'action-required')) return 'pending'
  return 'passing'
}

/** Counts behind the one-line verdict on the checks ("2 de 9 rodando · 1 falhou"). */
export function checkCounts(checks: readonly PullCheck[]): { total: number; failed: number; pending: number; action: number; passed: number } {
  const n = (f: (c: PullCheck) => boolean) => checks.filter(f).length
  return { total: checks.length, failed: n((c) => c.status === 'failure' || c.status === 'cancelled'), pending: n((c) => c.status === 'pending'),
    action: n((c) => c.status === 'action-required'), passed: n((c) => c.status === 'success') }
}

export function groupChecks(checks: readonly PullCheck[]): { attention: PullCheck[]; running: PullCheck[]; completed: PullCheck[] } {
  return { attention: checks.filter((c) => ['failure', 'cancelled', 'action-required'].includes(c.status)), running: checks.filter((c) => c.status === 'pending'),
    completed: checks.filter((c) => ['success', 'skipped', 'neutral'].includes(c.status)) }
}

// --- merge and the controls -------------------------------------------------------------------------

export const allowedMergeMethods = (d: Pick<PullDetail, 'mergeMethods'>): MergeMethod[] =>
  (['merge', 'squash', 'rebase'] as const).filter((m) => d.mergeMethods[m])

/** Current choice, else the last one the person made, else the first the repository allows. */
export function resolveMergeMethod(allowed: readonly MergeMethod[], current: MergeMethod | null, lastSelected: MergeMethod): MergeMethod {
  for (const m of [current, lastSelected]) if (m && allowed.includes(m)) return m
  return allowed[0] ?? 'merge'
}

export type PrimaryControl = 'resolve' | 'ready' | 'merge' | 'enable-auto-merge' | 'auto-merge-armed' | 'merged' | 'closed' | null
/** The one button the header leads with. */
export function primaryControl(d: Pick<PullDetail, 'state' | 'draft' | 'mergeability' | 'autoMerge' | 'actions'> & { mergeMethods: Record<MergeMethod, boolean> },
  checks: ChecksSummary): PrimaryControl {
  if (d.state === 'merged') return 'merged'
  if (d.state === 'closed') return 'closed'
  if (d.mergeability === 'conflicting') return 'resolve'
  if (d.draft) return d.actions.includes('ready') ? 'ready' : null
  if (d.autoMerge) return 'auto-merge-armed'
  if (!allowedMergeMethods(d).length) return null
  if (checks !== 'none' && checks !== 'passing' && d.actions.includes('enable-auto-merge')) return 'enable-auto-merge'
  return d.actions.includes('merge') ? 'merge' : null
}

export const isConflicting = (d: Pick<PullDetail, 'state' | 'mergeability'>): boolean => d.state === 'open' && d.mergeability === 'conflicting'

/** Behind its base but mergeable: the branch can be brought up to date. */
export function baseFreshness(d: Pick<PullDetail, 'state' | 'mergeability' | 'behindBy' | 'actions'>): { behindBy: number } | null {
  if (d.state !== 'open' || d.mergeability !== 'mergeable' || !d.behindBy || !d.actions.includes('update-branch')) return null
  return { behindBy: d.behindBy }
}

export type QuickAction = 'close' | 'merge' | 'ready' | 'reopen'
/** The list row's buttons. */
export function quickActions(e: Pick<PullEntry, 'state' | 'draft'>): QuickAction[] {
  return e.state === 'merged' ? [] : e.state === 'closed' ? ['reopen'] : e.draft ? ['close', 'ready'] : ['close', 'merge']
}

export type ReviewOutcome = 'approved' | 'changes-requested' | 'dismissed'
/** Latest verdict per reviewer, one entry each; a plain comment review changes nothing. */
export function latestReviewOutcomes(reviews: readonly PullReviewItem[]): Map<string, ReviewOutcome> {
  const out = new Map<string, ReviewOutcome>()
  for (const r of [...reviews].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const who = r.author?.login
    if (!who) continue
    if (r.state === 'APPROVED') out.set(who, 'approved')
    else if (r.state === 'CHANGES_REQUESTED') out.set(who, 'changes-requested')
    else if (r.state === 'DISMISSED') out.set(who, 'dismissed')
  }
  return out
}

// --- the list ---------------------------------------------------------------------------------------

export type Involvement = 'all' | 'reviewing' | 'authored'
export type StateFilter = 'all' | PullState
export type ListSort = 'updated' | 'newest' | 'oldest' | 'ready' | 'blocked' | 'largest' | 'smallest'
export type ListFilters = { draft?: 'only' | 'hide'; review?: PullReview | 'none'; checks?: 'passing' | 'failing'; labels?: string[]; author?: string }
export type GroupKey = 'authored' | 'reviewRequested' | 'others'
export type Group = { key: GroupKey; entries: PullEntry[] }

const norm = (s: string | null | undefined): string | null => s?.trim().toLowerCase() || null
export const isAuthoredBy = (e: Pick<PullEntry, 'author' | 'mine'>, viewer: string | null): boolean => e.mine ?? (!!viewer && norm(e.author?.login) === norm(viewer))

/** `@me` and `me` name whoever is signed in. */
export const resolveAuthorFilter = (author: string, viewer: string | null): string => (/^@?me$/i.test(author.trim()) && viewer ? viewer : author.trim())

export function matchesQuery(e: PullEntry, query: string): boolean {
  const q = query.trim().toLowerCase()
  return !q || `#${e.number} ${e.title} ${e.repo} ${e.headBranch} ${e.author?.login ?? ''}`.toLowerCase().includes(q)
}

export function matchesFilters(e: PullEntry, f: ListFilters, viewer: string | null): boolean {
  const labels = e.labels.map((l) => l.name.trim().toLowerCase())
  return (f.draft === undefined || e.draft === (f.draft === 'only'))
    && (f.review === undefined || (f.review === 'none' ? e.review === undefined : e.review === f.review))
    && (f.checks === undefined || e.checks === f.checks)
    && (!f.labels?.length || f.labels.every((l) => labels.includes(l.trim().toLowerCase())))
    && (f.author === undefined || (/^@?me$/i.test(f.author.trim()) && e.mine !== undefined ? e.mine : norm(e.author?.login) === norm(resolveAuthorFilter(f.author, viewer))))
}

export function filterByInvolvement(entries: readonly PullEntry[], viewer: string | null, involvement: Involvement): PullEntry[] {
  if (involvement === 'reviewing') return entries.filter((e) => e.viewerReviewRequested)
  if (involvement === 'authored') return entries.filter((e) => isAuthoredBy(e, viewer))
  return [...entries]
}

/** Yours first, then what waits on your review, then the rest. */
export function groupByInvolvement(entries: readonly PullEntry[], viewer: string | null): Group[] {
  const b: Record<GroupKey, PullEntry[]> = { authored: [], reviewRequested: [], others: [] }
  for (const e of entries) (isAuthoredBy(e, viewer) ? b.authored : e.viewerReviewRequested ? b.reviewRequested : b.others).push(e)
  return (['authored', 'reviewRequested', 'others'] as const).filter((k) => b[k].length).map((key) => ({ key, entries: b[key] }))
}

const at = (s: string): number | null => (Number.isFinite(Date.parse(s)) ? Date.parse(s) : null)
const byRecency = (l: PullEntry, r: PullEntry): number => {
  const a = at(l.updatedAt)
  const b = at(r.updatedAt)
  return Number(a === null) - Number(b === null) || (a !== null && b !== null ? b - a : 0)
}
const rank = (entries: readonly PullEntry[], tier: (e: PullEntry) => number): PullEntry[] => [...entries].sort((l, r) => tier(l) - tier(r) || byRecency(l, r))
const size = (e: PullEntry): number => e.additions + e.deletions

/** Closest to landing first: conflicts and closed ones last. */
export function rankByReadiness(entries: readonly PullEntry[]): PullEntry[] {
  const tier = (e: PullEntry) => (e.mergeability === 'conflicting' ? 4 : e.state !== 'open' ? 3 : e.draft ? 2
    : e.checks === 'passing' && e.review === 'approved' ? 0 : e.checks === 'passing' ? 1 : 2)
  return [...entries].sort((l, r) => tier(l) - tier(r) || Number(size(r) > 0) - Number(size(l) > 0) || size(l) - size(r) || byRecency(l, r))
}
/** What the author must act on first. */
export const rankBlockedOnAuthor = (entries: readonly PullEntry[]): PullEntry[] => rank(entries, (e) => e.state !== 'open' ? 6 : e.mergeability === 'conflicting' ? 0
  : e.review === 'changes-requested' ? 1 : e.checks === 'failing' ? 2 : e.draft ? 3 : e.checks === 'passing' && e.review === 'approved' ? 5 : 4)
const rankBlockedOnReviewer = (entries: readonly PullEntry[]): PullEntry[] => rank(entries, (e) => (e.state === 'open' ? 0 : 1))

export function sortGroups(groups: readonly Group[], sort: ListSort, searchText: string, involvement: Involvement = 'all'): Group[] {
  const each = (f: (e: readonly PullEntry[]) => PullEntry[]) => groups.map((g) => ({ ...g, entries: f(g.entries) }))
  const searching = searchText.trim().length > 0
  if (sort === 'ready') return searching ? [...groups] : each(rankByReadiness)
  if (sort === 'blocked') {
    if (searching) return [...groups]
    return groups.map((g) => {
      const role = g.key === 'others' ? involvement : g.key === 'authored' ? 'authored' : 'reviewing'
      return role === 'all' ? g : { ...g, entries: (role === 'authored' ? rankBlockedOnAuthor : rankBlockedOnReviewer)(g.entries) }
    })
  }
  if (sort === 'updated') return each((es) => [...es].sort(byRecency))
  const stamp = (e: PullEntry) => at(e.updatedAt) ?? at(e.createdAt) ?? 0
  return each((es) => [...es].sort((l, r) => {
    if (sort === 'newest' || sort === 'oldest') {
      const a = at(l.createdAt)
      const b = at(r.createdAt)
      const d = (a ?? 0) - (b ?? 0)
      return Number(b !== null) - Number(a !== null) || (sort === 'newest' ? -d : d) || stamp(r) - stamp(l)
    }
    const d = size(l) - size(r)
    return Number(size(r) > 0) - Number(size(l) > 0) || (sort === 'largest' ? -d : d) || stamp(r) - stamp(l)
  }))
}

/** Labels, authors and counts present in the loaded rows: what the filter menus offer. */
export function listFacets(entries: readonly PullEntry[]): { labels: { name: string; color: string | null; count: number }[]; authors: { login: string; count: number }[] } {
  const labels = new Map<string, { name: string; color: string | null; count: number }>()
  const authors = new Map<string, { login: string; count: number }>()
  for (const e of entries) {
    for (const l of e.labels) {
      const k = l.name.toLowerCase()
      const seen = labels.get(k)
      labels.set(k, { name: seen?.name ?? l.name, color: seen?.color ?? l.color, count: (seen?.count ?? 0) + 1 })
    }
    if (e.author) {
      const k = e.author.login.toLowerCase()
      authors.set(k, { login: e.author.login, count: (authors.get(k)?.count ?? 0) + 1 })
    }
  }
  return { labels: [...labels.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)), authors: [...authors.values()].sort((a, b) => b.count - a.count || a.login.localeCompare(b.login)) }
}

/** `#rrggbb` of a label color from the host, or null. */
export const labelColor = (c: string | null): string | null => (c && /^[0-9a-f]{6}$/i.test(c) ? `#${c}` : null)

// --- sync: the row in a conversation's list of pull requests ------------------------------------------

export const SYNC = { slowMs: 15 * 60_000, activeMs: 2 * 60_000, quietAfterMs: 30 * 60_000, closedFinalMs: 24 * 60 * 60_000 } as const
/** Whether the background sweep reads this linked pull request now. Merged ones are final; closed ones stop a day after their last change. */
export function syncDue(p: { state: string | null; syncedAt: number | null; updatedAt: number | null }, now: number): boolean {
  if (p.state === 'merged') return p.syncedAt === null
  if (p.syncedAt === null) return true
  if (p.state === 'closed') return (p.updatedAt === null || now - p.updatedAt < SYNC.closedFinalMs) && now - p.syncedAt >= SYNC.slowMs
  const quiet = p.updatedAt === null || now - p.updatedAt >= SYNC.quietAfterMs
  return now - p.syncedAt >= (quiet ? SYNC.slowMs : SYNC.activeMs)
}

// --- the code tab -----------------------------------------------------------------------------------

export type DiffFileTier = 'source' | 'test' | 'generated'
const GENERATED_NAMES = new Set(['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'bun.lockb', 'Cargo.lock', 'go.sum', 'composer.lock', 'Gemfile.lock'])
const GENERATED_DIRS = new Set(['__snapshots__', '__generated__', 'dist', 'build', 'vendor'])
const TEST_DIRS = new Set(['__tests__', 'tests', 'test'])
export function fileTier(path: string): DiffFileTier {
  const parts = path.split('/')
  const name = parts.at(-1) ?? ''
  const dirs = parts.slice(0, -1)
  if (GENERATED_NAMES.has(name) || name.endsWith('.snap') || /\.min\.(js|css)$/.test(name) || /\.generated\./.test(name) || dirs.some((d) => GENERATED_DIRS.has(d))) return 'generated'
  if (/\.(test|spec)\./.test(name) || dirs.some((d) => TEST_DIRS.has(d))) return 'test'
  return 'source'
}

const stripExt = (p: string): string => { const d = p.lastIndexOf('.'); return d > p.lastIndexOf('/') ? p.slice(0, d) : p }
const baseName = (p: string): string => stripExt(p.split('/').at(-1) ?? '')
const MODULE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']
const IMPORT = /(?:\bfrom|\bimport|\brequire\s*\()\s*\(?\s*["']([^"']+)["']/g
function resolveRelative(from: string, spec: string): string {
  const seg = from.split('/').slice(0, -1)
  for (const part of spec.split('/')) {
    if (part === '.' || part === '') continue
    if (part === '..') seg.pop()
    else seg.push(part)
  }
  return seg.join('/')
}

/**
 * The order to read a change in: source files with what a file imports before the file, then tests next to the source they
 * cover, then generated files last. `lines` are a file's changed lines, where its imports are looked for.
 */
export function orderFiles(files: readonly { path: string; lines: readonly string[] }[]): string[] {
  const tiers = new Map(files.map((f) => [f.path, fileTier(f.path)] as const))
  const source = files.filter((f) => tiers.get(f.path) === 'source')
  const byModule = new Map(source.map((f) => [stripExt(f.path), f.path] as const))
  const byBase = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const f of source) {
    const b = baseName(f.path)
    if (byBase.has(b)) ambiguous.add(b)
    byBase.set(b, f.path)
  }
  for (const b of ambiguous) byBase.delete(b)
  const imports = new Map<string, Set<string>>()
  for (const f of source) {
    const set = new Set<string>()
    for (const line of f.lines) {
      for (const m of line.matchAll(IMPORT)) {
        const spec = m[1] ?? ''
        const full = spec.startsWith('.') ? resolveRelative(f.path, spec) : spec
        const ext = MODULE_EXT.find((e) => full.endsWith(e))
        const res = ext ? full.slice(0, -ext.length) : full
        const target = byModule.get(res) ?? byModule.get(`${res}/index`) ?? byBase.get(baseName(res))
        if (target && target !== f.path) set.add(target)
      }
    }
    imports.set(f.path, set)
  }
  const remaining = new Set(source.map((f) => f.path))
  const sorted = source.map((f) => f.path).sort((a, b) => a.localeCompare(b))
  const ordered: string[] = []
  while (remaining.size) {
    const candidates = sorted.filter((p) => remaining.has(p))
    const next = candidates.find((p) => [...(imports.get(p) ?? [])].every((d) => !remaining.has(d))) ?? candidates[0]!
    remaining.delete(next)
    ordered.push(next)
  }
  const position = new Map<string, number>()
  ordered.forEach((p, i) => { if (!position.has(baseName(p))) position.set(baseName(p), i) })
  // a.logic.test.ts covers a.logic.ts: the longest dotted prefix that names a source file wins.
  const covers = (p: string): number => {
    let name = (p.split('/').at(-1) ?? '').replace(/\.(?:test|spec)\..*$/, '')
    for (;;) {
      const at = position.get(name)
      if (at !== undefined) return at
      const dot = name.lastIndexOf('.')
      if (dot <= 0) return Number.MAX_SAFE_INTEGER
      name = name.slice(0, dot)
    }
  }
  const of = (t: DiffFileTier) => files.map((f) => f.path).filter((p) => tiers.get(p) === t)
  return [...ordered, ...of('test').sort((a, b) => covers(a) - covers(b) || a.localeCompare(b)), ...of('generated').sort((a, b) => a.localeCompare(b))]
}

/** A whole-change patch split per file: header-aware, so a removed line starting with `--- ` stays a line. */
export type FilePatch = { path: string; oldPath: string | null; status: 'added' | 'deleted' | 'renamed' | 'modified'; binary: boolean; additions: number; deletions: number; patch: string }
export function splitPatch(text: string): FilePatch[] {
  const out: FilePatch[] = []
  const blocks = text.split(/^(?=diff --git )/m).filter((b) => b.startsWith('diff --git '))
  for (const block of blocks) {
    const lines = block.split('\n')
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '')
    if (!header) continue
    let oldPath: string | null = header[1]!
    let path = header[2]!
    let status: FilePatch['status'] = 'modified'
    let binary = false
    let additions = 0
    let deletions = 0
    let inHunks = false
    for (const line of lines.slice(1)) {
      if (!inHunks) {
        if (line.startsWith('new file mode')) status = 'added'
        else if (line.startsWith('deleted file mode')) status = 'deleted'
        else if (line.startsWith('rename from ')) { status = 'renamed'; oldPath = line.slice(12) }
        else if (line.startsWith('rename to ')) path = line.slice(10)
        else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) binary = true
        else if (line.startsWith('@@')) inHunks = true
      } else if (line.startsWith('+')) additions++
      else if (line.startsWith('-')) deletions++
    }
    out.push({ path, oldPath: status === 'added' ? null : oldPath, status, binary, additions, deletions, patch: block })
  }
  return out
}

// --- files viewed: a press shows at once and stays until the host's own answer agrees ---------------

/** A path counts as viewed from the press if there is one, else from the host's state. */
export function isViewed(path: string, states: ReadonlyMap<string, ViewedState>, overlay: ReadonlyMap<string, boolean>): boolean {
  return overlay.get(path) ?? states.get(path) === 'viewed'
}
/** Presses the host's answer has caught up with (or that no write is still in flight for) are dropped. */
export function settleViewed(overlay: ReadonlyMap<string, boolean>, states: ReadonlyMap<string, ViewedState>, pending: ReadonlySet<string>): Map<string, boolean> {
  const next = new Map(overlay)
  for (const [path, pressed] of overlay) if (!pending.has(path) && (states.get(path) === 'viewed') === pressed) next.delete(path)
  return next
}

/** The lines of one file's patch an excerpt names: new-side numbers for side "new" (context and added lines), old-side for "old". */
export function excerptLines(patch: string, side: 'new' | 'old', start: number, end: number): DiffLine[] {
  const key = side === 'new' ? 'b' : 'a'
  return parsePatch(patch).hunks.flatMap((h) => h.lines).filter((l) => { const n = l[key]; return n !== null && n >= start && n <= end })
}
