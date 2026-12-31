// Work the engine does while nobody is looking ("Manutenção" and the worktree rules of the Settings): fetching the projects'
// repositories now and then, and cleaning up worktrees by the rules the person set. Never in tests unless started on purpose.
import fs from 'node:fs'
import path from 'node:path'
import { effectiveSettled } from '../shared/threadState.js'
import { pick, type Values } from '../shared/settings.js'
import type { Clock } from './clock.js'
import type { Db } from './db.js'
import { fetchKey, gitOut, repoAt, rootKey } from './git.js'
import type { Git } from './gitexec.js'
import type { Conversation, ConversationEntry, Project, Settings } from './model.js'
import { ACTIVE, convPrs, folderKey, getConv, many, one } from './rows.js'
import { markCopy, removing, type WtJson } from './worktree.js'

const DAY = 86_400_000
const HOUR = 3_600_000

// --- worktree cleanup -------------------------------------------------------------------------------------------

export type KeepWhen = 'any-local-files' | 'uncommitted-changes' | 'tracked-changes'
export type WtRules = { keep: KeepWhen; afterDays: number; settledAfterDays: number; onMerge: boolean; onDelete: boolean; unchanged: boolean }
export const wtRules = (prefs: Values | undefined): WtRules => ({ keep: pick(prefs, 'worktreeKeepWhen') as KeepWhen, afterDays: Number(pick(prefs, 'worktreeAfterDays')),
  settledAfterDays: Number(pick(prefs, 'worktreeSettledAfterDays')), onMerge: pick(prefs, 'worktreeOnMerge') === true, onDelete: pick(prefs, 'worktreeOnDelete') === true,
  unchanged: pick(prefs, 'worktreeUnchanged') === true })
export const anyRule = (r: WtRules): boolean => r.afterDays > 0 || r.settledAfterDays > 0 || r.onMerge || r.onDelete || r.unchanged

export type WtFacts = { deleted: boolean; merged: boolean; lastAt: number; settledAt: number | null
  ignored: boolean; untracked: boolean; tracked: boolean /* what `git status` shows in the folder */; committed: boolean /* the branch has work of its own */ }

/** Work that stops a cleanup, by "Manter quando": any file the repository does not hold, anything uncommitted, or edits to tracked files only. */
export const keepsWork = (keep: KeepWhen, f: Pick<WtFacts, 'ignored' | 'untracked' | 'tracked'>): boolean =>
  keep === 'any-local-files' ? f.ignored || f.untracked || f.tracked : keep === 'uncommitted-changes' ? f.untracked || f.tracked : f.tracked

/** Why a worktree goes now, or null. A worktree with work the rules keep never goes; apart from a deleted thread, one is also left alone
 *  for an hour after its last activity (a reply that changed nothing yet is not "unchanged"). */
export function cleanupReason(r: WtRules, f: WtFacts, now: number): 'deleted' | 'merged' | 'inactive' | 'settled' | 'unchanged' | null {
  if (keepsWork(r.keep, f)) return null
  if (f.deleted) return r.onDelete ? 'deleted' : null
  const idle = now - f.lastAt
  if (idle < HOUR) return null
  if (r.onMerge && f.merged) return 'merged'
  if (r.afterDays > 0 && idle >= r.afterDays * DAY) return 'inactive'
  if (r.settledAfterDays > 0 && f.settledAt !== null && now - f.settledAt >= r.settledAfterDays * DAY) return 'settled'
  if (r.unchanged && !f.tracked && !f.untracked && !f.committed) return 'unchanged'
  return null
}

const inside = (dir: string, p: string): boolean => {
  const rel = path.relative(folderKey(dir), folderKey(p))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export type Sweeper = { db: Db; git: Git; clock: Clock; settings(): Settings; dirs: { worktrees: string } }

/** The chat, when it is at rest (not at work, not waiting for the person, not pinned) and a rule, as set now, takes a copy with this work in it. */
function restingChat(d: Sweeper, id: string, work: Pick<WtFacts, 'ignored' | 'untracked' | 'tracked' | 'committed'>): Conversation | undefined {
  const c = getConv(d.db, id)
  if (!c?.worktree || c.pinned_at !== null) return undefined
  if (one(d.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}
      UNION ALL SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('queued','starting','running')
      UNION ALL SELECT 1 FROM attention WHERE conversation_id = ? AND state = 'pending' LIMIT 1`, id, id, id)) return undefined
  const now = d.clock.now()
  const prefs = d.settings().prefs
  const lastMsg = one<{ at: number | null }>(d.db, `SELECT max(created_at) at FROM messages WHERE conversation_id = ? AND kind = 'text' AND deleted_batch IS NULL`, c.id)?.at ?? null
  const prs = convPrs(d.db, c.id)
  const last = lastMsg ?? c.created_at
  const shell = { snoozedUntil: c.snoozed_until, pendingAttention: 0, pinnedAt: c.pinned_at, activeTurn: undefined, lastMessageAt: lastMsg, prs, queued: 0,
    importedAt: c.imported_at ?? null, settledAt: c.settled_at ?? null } as Pick<ConversationEntry,
    'snoozedUntil' | 'pendingAttention' | 'pinnedAt' | 'activeTurn' | 'lastMessageAt' | 'prs' | 'queued' | 'importedAt' | 'settledAt'>
  const settled = effectiveSettled(shell, prefs, now)
  const closed = prs.filter((p) => (p.state === 'closed' || p.state === 'merged') && (p.updatedAt ?? 0) >= last).map((p) => p.updatedAt ?? last)
  const explicit = c.settled_at != null && c.settled_at >= (lastMsg ?? 0) ? c.settled_at : null
  const facts: WtFacts = { deleted: c.deleted_at !== null, merged: prs.some((p) => p.state === 'merged'), lastAt: last,
    settledAt: settled ? (explicit ?? (closed.length ? Math.max(...closed) : Math.max(last, c.imported_at ?? 0) + Number(pick(prefs, 'sidebarAutoSettleAfterDays')) * DAY)) : null, ...work }
  return cleanupReason(wtRules(prefs), facts, now) ? c : undefined
}

/** The copy of this chat, when it may go now. Every question is in here because it is asked twice; Git's answers take their time, so the
 *  database is asked last. */
async function goesNow(d: Sweeper, id: string): Promise<{ wt: WtJson; root: string; gitDir: string; head: string } | null> {
  // Before any Git: a copy no rule would take even with nothing in it costs no process (this runs every 10 minutes).
  const first = restingChat(d, id, { ignored: false, untracked: false, tracked: false, committed: false })
  if (!first) return null
  const wt = JSON.parse(first.worktree!) as WtJson
  if (wt.removedAt || !wt.path || !inside(d.dirs.worktrees, wt.path) || !fs.existsSync(wt.path)) return null
  const project = first.project_id ? one<Project>(d.db, 'SELECT * FROM projects WHERE id = ?', first.project_id) : undefined
  if (!project) return null
  const own = await repoAt({ git: d.git }, wt.path)
  if (!own || own.shadow) return null
  // Stopped halfway, its next step is only in the copy's own Git folder, and the files may show nothing.
  if (['rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'].some((f) => fs.existsSync(path.join(own.gitDir, f)))) return null
  const ask = (args: string[], o: Parameters<typeof gitOut>[3] = {}) => gitOut({ git: d.git }, wt.path, args, { noFilters: own, ...o })
  // Looking inside a submodule would run what its own config names, so its changes are never seen here: a copy with one filled in
  // (or its repository still there, with commits only it has) stays.
  const files = await ask(['ls-files', '-s', '-z'], { timeoutMs: 60_000 })
  if (files.code !== 0 || fs.existsSync(path.join(own.gitDir, 'modules'))) return null
  for (const f of files.out.split('\0')) if (f.startsWith('160000 ')) {
    try {
      if (fs.readdirSync(path.join(wt.path, f.slice(f.indexOf('\t') + 1))).length) return null
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
  }
  const status = await ask(['status', '--porcelain=v1', '--ignored', '--ignore-submodules=dirty'], { timeoutMs: 60_000, maxBytes: 4 << 20 })
  if (status.code !== 0) return null
  const lines = status.out.split(/\r?\n/).filter(Boolean)
  const head = (await ask(['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).out.trim()
  // With the copy goes the only thing that holds commits made on no branch.
  if (!head || !(await ask(['for-each-ref', '--count=1', '--contains', head, 'refs/heads/', 'refs/remotes/', 'refs/tags/'])).out.trim()) return null
  const branch = (await ask(['symbolic-ref', '-q', 'HEAD'])).out.trim()
  const repo = await repoAt({ git: d.git }, project.folder)
  if (!repo || repo.shadow) return null

  const sha = /@([0-9a-f]{7,40})$/.exec(wt.base)?.[1]
  const c = restingChat(d, id, { ignored: lines.some((l) => l.startsWith('!!')), untracked: lines.some((l) => l.startsWith('??')),
    tracked: lines.some((l) => !l.startsWith('!!') && !l.startsWith('??')), committed: !sha || !head.startsWith(sha) })
  if (!c) return null
  // A live chat works in this folder: another one, or this one brought back.
  if (many<{ id: string; cwd: string }>(d.db, 'SELECT id, cwd FROM conversations WHERE deleted_at IS NULL')
    .some((o) => (o.id !== c.id || c.deleted_at !== null) && (folderKey(o.cwd) === folderKey(wt.path) || inside(wt.path, o.cwd)))) return null
  return { wt, root: repo.root, gitDir: own.gitDir, head: branch || head }
}

/** One pass over the conversations that own a worktree: removes those the rules say go. Returns the conversation ids cleaned. */
export async function sweepWorktrees(d: Sweeper): Promise<string[]> {
  if (!anyRule(wtRules(d.settings().prefs))) return []
  const gone: string[] = []
  for (const { id } of many<{ id: string }>(d.db, 'SELECT id FROM conversations WHERE worktree IS NOT NULL')) {
    const it = await goesNow(d, id)
    if (!it || d.git.isLocked(rootKey(it.root))) continue
    const key = folderKey(it.wt.path)
    // Asked again with the repository held, and with new turns of this copy waiting (chatFolder): from the answer on nobody works in it.
    const work = d.git.locked(rootKey(it.root), async () => {
      const now = await goesNow(d, id)
      if (!now) return false
      const r = await gitOut({ git: d.git }, now.root, ['worktree', 'remove', '--force', '--force', now.wt.path], { timeoutMs: 120_000 })
      // A file held by another program stops the folder halfway, but Git has let go of the copy by then: it is gone all the same.
      if (r.code !== 0 && fs.existsSync(now.gitDir)) return false
      markCopy(d, now.wt.path, { removedAt: d.clock.now(), head: now.head })
      return true
    })
    removing.set(key, work)
    try {
      if (await work) gone.push(id)
    } finally {
      removing.delete(key)
    }
  }
  return gone
}

// --- fetching ---------------------------------------------------------------------------------------------------

/** "Perfil de atividade em segundo plano": how much the interval stretches. */
export const profileFactor = (profile: string): number => (profile === 'performance' ? 0.5 : profile === 'battery-saver' ? 4 : 1)
export const fetchEveryMs = (prefs: Values | undefined): number => Math.round(Number(pick(prefs, 'automaticGitFetchInterval')) * 1000 * profileFactor(String(pick(prefs, 'backgroundActivityProfile'))))

/** Repositories (folder keys) whose last fetches failed: not again before `until`. */
export type FetchWaits = Map<string, { until: number; ms: number }>
/** `git fetch` in every project's repository (a busy one is skipped); a failure (offline, no login, a repository that
 *  names its own program for it) doubles that repository's
 *  wait, up to 15 min or the interval if longer. */
export async function fetchProjects(d: Pick<Sweeper, 'db' | 'git' | 'clock' | 'settings'>, waits: FetchWaits = new Map()): Promise<number> {
  let n = 0
  const every = fetchEveryMs(d.settings().prefs)
  const seen = new Set<string>()
  for (const p of many<Project>(d.db, 'SELECT * FROM projects ORDER BY created_at')) {
    const repo = await repoAt({ git: d.git }, p.folder)
    if (!repo || repo.shadow || seen.has(folderKey(repo.root)) || d.git.isLocked(rootKey(repo.root))) continue
    const key = folderKey(repo.root)
    seen.add(key)
    const wait = waits.get(key)
    if (wait && d.clock.now() < wait.until) continue
    if (!(await gitOut({ git: d.git }, repo.root, ['remote'])).out.trim()) continue
    // Its own lock, not the root's: a click landing during a background fetch waits for it (underLock) instead of a 409
    // git_busy, and the chip is not shown busy for it. A click taken meanwhile wins: the fetch skips.
    const r = await d.git.locked(fetchKey(repo.root), async () => d.git.isLocked(rootKey(repo.root)) ? null
      : gitOut({ git: d.git }, repo.root, ['fetch', '--quiet', '--all', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance'], { timeoutMs: 120_000, unattended: true }))
    if (!r) continue
    if (r.code === 0) (waits.delete(key), n++)
    else {
      const ms = Math.min(Math.max(every, 15 * 60_000), (wait?.ms ?? every) * 2)
      waits.set(key, { until: d.clock.now() + ms, ms })
    }
  }
  return n
}

/** Starts the timers; pauses/backs off when no window is visible and follows the Settings each time it fires. Returns stop(). */
export function startUpkeep(d: Sweeper & { closing(): boolean; isVisible?(): boolean }): () => void {
  const waits: FetchWaits = new Map()
  let stopped = false, timer: NodeJS.Timeout | undefined, sweeper: NodeJS.Timeout | undefined
  const fetchLoop = () => {
    if (stopped) return
    const visible = !d.isVisible || d.isVisible()
    const baseMs = Math.max(5_000, fetchEveryMs(d.settings().prefs))
    const delayMs = visible ? baseMs : Math.min(10 * 60_000, baseMs * 4)
    timer = setTimeout(() => {
      const canRun = !d.closing() && (!d.isVisible || d.isVisible())
      void (canRun ? fetchProjects(d, waits) : Promise.resolve(0)).catch(() => 0).finally(fetchLoop)
    }, delayMs)
    timer.unref()
  }
  fetchLoop()
  sweeper = setInterval(() => {
    if (d.closing() || (d.isVisible && !d.isVisible())) return
    void sweepWorktrees(d).catch(() => [])
  }, 10 * 60_000)
  sweeper.unref()
  return () => {
    stopped = true
    clearTimeout(timer)
    clearInterval(sweeper)
  }
}
