// "Novo worktree" (ADR-048): a separate folder on a new branch from the project's HEAD, made inside the pending first
// send, before conversation.create. Idempotent by path, so "Tentar de novo" with the same conversation id is safe.
// The folder is computed here, never taken from the client; the project's HEAD, index and branch never change.
import fs from 'node:fs'
import path from 'node:path'
import type { Route, RouteCtx, RouteOut } from './api.js'
import type { Clock } from './clock.js'
import { tx, type Db } from './db.js'
import { gitOut, repoAt, rootKey, say, tail } from './git.js'
import { real, type Repo } from './gitexec.js'
import { type Conversation, DEFAULT_SETTINGS, type Failure, KV, type Project, type Settings } from './model.js'
import { convView, emit, folderKey, getConv, getProject, kvGet, many, one, patch, retireSession, slug, within, worktreeDir } from './rows.js'
import { isSet, pick } from '../shared/settings.js'
import { branchPrompt, cleanBranch } from './textgen.js'

const ID = /^[\w-]{1,128}$/

type Listed = { branch: string | null; head: string | null; locked: string | null /* the lock reason ('' = none given) */ }
/** `worktree list --porcelain`: folder key -> {branch, head, locked}. */
export function listWorktrees(text: string): Map<string, Listed> {
  const out = new Map<string, Listed>()
  for (const block of text.split(/\r?\n\r?\n/)) {
    const kv = new Map(block.split(/\r?\n/).filter(Boolean).map((l) => {
      const i = l.indexOf(' ')
      return i < 0 ? [l, ''] as const : [l.slice(0, i), l.slice(i + 1)] as const
    }))
    const p = kv.get('worktree')
    if (p) out.set(folderKey(p), { branch: kv.get('branch')?.replace(/^refs\/heads\//, '') ?? null, head: kv.get('HEAD') ?? null,
      locked: kv.get('locked') ?? null })
  }
  return out
}

/** Whole = registered, unlocked, its own .git resolving to the HEAD Git lists for it, and an index: the checkout
 *  writes the index last, after every file, so a cut-off one has none. */
async function isWhole(c: Pick<RouteCtx, 'git'>, dir: string, had: Listed | undefined): Promise<boolean> {
  if (!had?.head || /^0+$/.test(had.head) || had.locked === 'initializing' || !fs.existsSync(dir)) return false
  const own = (await gitOut(c, dir, ['rev-parse', 'HEAD', '--git-path', 'index'])).out.split(/\r?\n/)
  return own[0] === had.head && !!own[1] && fs.existsSync(path.resolve(dir, own[1]))
}

export async function create(c: RouteCtx, body: unknown): Promise<RouteOut> {
  const b = body as { projectId?: unknown; conversationId?: unknown; text?: unknown; base?: unknown; fromOrigin?: unknown } | null
  if (typeof b?.projectId !== 'string' || typeof b.conversationId !== 'string' || !ID.test(b.conversationId) || typeof b.text !== 'string')
    return say(400, { error: 'bad_request' })
  const { conversationId, text } = b as { conversationId: string; text: string }
  // The branch the new one starts from (the composer strip's picker); a name that could pass for an option is refused.
  const picked = typeof b.base === 'string' && b.base ? b.base : null
  if (picked && (!/^[\w./@+-]+$/.test(picked) || picked.startsWith('-'))) return say(400, { error: 'bad_request' })
  const project = one<Project>(c.db, 'SELECT * FROM projects WHERE id = ?', b.projectId)
  if (!project) return say(404, { error: 'not_found' })
  if (!fs.statSync(project.folder, { throwIfNoEntry: false })?.isDirectory()) return say(409, { error: 'project_folder_missing' }) // first: repoAt remembers
  const repo = await repoAt(c, project.folder)
  if (!repo || repo.shadow) return say(409, { error: 'not_repo' })
  const root = repo.root
  const dir = worktreeDir(c.dirs.worktrees, project, conversationId)
  return c.git.locked(rootKey(root), async () => {
    const head = await gitOut(c, root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])
    if (head.code !== 0) return say(409, { error: 'no_commits' })
    const from = await gitOut(c, root, ['symbolic-ref', '-q', '--short', 'HEAD'])
    const baseName = picked ?? (from.code === 0 ? from.out.trim() : 'HEAD')
    const start = picked ? await gitOut(c, root, ['rev-parse', '-q', '--verify', `${picked}^{commit}`]) : head
    if (start.code !== 0) return say(409, { error: 'branch_unknown' })
    const deps = () => fs.existsSync(path.join(dir, 'package.json')) && !fs.existsSync(path.join(dir, 'node_modules'))
    const listed = listWorktrees((await gitOut(c, root, ['worktree', 'list', '--porcelain'])).out)
    const had = listed.get(folderKey(dir))
    const onDisk = fs.existsSync(dir)
    const whole = await isWhole(c, dir, had)
    if (whole && had?.branch) return say(200, { cwd: dir, branch: had.branch, base: `${baseName}@${had.head!.slice(0, 7)}`, deps: deps() })
    // Anything else at our folder is a `worktree add` cut off midway (timeout, app closed, crash during a slow checkout):
    // locked "initializing" with no index, unlocked with no index, HEAD 0000000 with a .git that points nowhere, or a
    // folder Git no longer lists. Handing it out would show files as deleted. Before conversation.create nothing in it
    // is anyone's work, so our own folder (computed above, inside the worktrees dir) is removed and made again, on its
    // branch when that exists.
    if (!whole && onDisk && !getConv(c.db, conversationId)) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }) // rmSync would stop the engine while it waits for a held folder
      } catch (e) {
        return say(409, { error: 'other', text: tail(String((e as Error).message ?? e)) })
      }
    }
    if (!whole && had && !fs.existsSync(dir)) { // Git only drops the entry (the double force also takes an "initializing" lock)
      const rm = await gitOut(c, root, ['worktree', 'remove', '--force', '--force', dir])
      if (rm.code !== 0) return say(409, { error: 'other', text: tail(rm.err) })
      listed.delete(folderKey(dir))
    }

    const tips = new Map((await gitOut(c, root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'])).out.split(/\r?\n/)
      .filter(Boolean).map((l) => [l.slice(11, l.lastIndexOf(' ')), l.slice(l.lastIndexOf(' ') + 1)] as const))
    const out = new Set([...listed.values()].map((w) => w.branch))
    // A branch at the starting commit that no worktree has checked out holds nothing to lose (a cut-off add's): it is taken again.
    const free = (b: string) => !tips.has(b) || (tips.get(b) === start.out.trim() && !out.has(b))
    const prefix = kvGet<Partial<Settings>>(c.db, KV.settings)?.worktreePrefix ?? DEFAULT_SETTINGS.worktreePrefix
    const prefs = kvGet<Partial<Settings>>(c.db, KV.settings)?.prefs
    const mode = String(pick(prefs, 'branchNamingMode'))
    const named = !had?.branch && mode !== 'static' && c.write ? cleanBranch(await c.write(branchPrompt(text, mode === 'custom' ? String(pick(prefs, 'branchNameInstructions')) : ''), { cwd: root, conversationId, kind: 'branch' })) : null
    const name = named || slug(text) || slug(conversationId.slice(0, 8)) || 'conversa'
    const keep = had?.branch && tips.has(had.branch) && !out.has(had.branch) ? had.branch : null // a cut-off add's own branch
    let branch = keep ?? `${prefix}${name}`
    if (!keep) for (let i = 2; !free(branch) && i < 1_000; i++) branch = `${prefix}${name}-${i}`
    if ((await gitOut(c, root, ['check-ref-format', '--branch', branch])).code !== 0) return say(409, { error: 'bad_branch' })
    // Hooks stay off (runner); the filters the person installed, LFS and line endings come out as in a normal checkout.
    // Only a choice the person made starts from the origin (it needs the network); the default stays the project's HEAD.
    const origin = !tips.has(branch) && (typeof b.fromOrigin === 'boolean' ? b.fromOrigin : isSet(prefs, 'newWorktreesStartFromOrigin') && prefs?.newWorktreesStartFromOrigin === true) ? await originBase(c, root, baseName, typeof b.fromOrigin !== 'boolean') : null
    const r = await gitOut(c, root, ['worktree', 'add', ...(tips.has(branch) ? [dir, branch] : ['-b', branch, dir, origin?.sha ?? start.out.trim()])], { timeoutMs: 120_000, noFilters: repo })
    if (r.code !== 0) return say(409, r.code === -1 && r.err === 'untrusted' ? { error: 'repo_programs' } : { error: 'other', text: tail(r.err) })
    await submodules(c, dir, String(pick(prefs, 'worktreeSubmodules')), repo)
    return say(200, { cwd: dir, branch, ...(!tips.has(branch) && { made: origin?.sha ?? start.out.trim() }), base: `${origin?.ref ?? baseName}@${(tips.get(branch) ?? origin?.sha ?? start.out.trim()).slice(0, 7)}`, deps: deps() })
  })
}

/** Takes back a copy made a moment ago that no chat came to use. Its branch goes only if it was made with it (`made`: at which
 *  commit) and is still there: one that already existed is the person's. */
export async function discard(c: RouteCtx, folder: string, dir: string, branch: string, made?: string): Promise<void> {
  if (!within(dir, c.dirs.worktrees) || folderKey(dir) === folderKey(c.dirs.worktrees)) return // it deletes a folder: only ever one of ours
  const repo = await repoAt(c, folder)
  if (repo && !repo.shadow) await c.git.locked(rootKey(repo.root), async () => {
    const gone = async () => (await gitOut(c, repo.root, ['worktree', 'remove', '--force', '--force', dir])).code === 0
    if (!await gone()) { // a file still held for a moment (Windows)
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
      if (fs.existsSync(dir) || !await gone()) return // its branch stays with it
    }
    if (made) await gitOut(c, repo.root, ['update-ref', '-d', `refs/heads/${branch}`, made])
  })
}

/** "Novos worktrees partem da origem": the remote branch the base branch follows (else origin/<base>), fetched; null when there is none or the fetch fails. */
async function originBase(c: RouteCtx, root: string, base: string, bySetting: boolean): Promise<{ sha: string; ref: string } | null> {
  if (base === 'HEAD') return null
  const remotes = (await gitOut(c, root, ['remote'])).out.split(/\r?\n/).filter(Boolean)
  const up = (await gitOut(c, root, ['for-each-ref', '--format=%(upstream:remotename)\t%(upstream:remoteref)', `refs/heads/${base}`])).out.trim().split('\t')
  const upRef = up[1] ?? ''
  // A remote of "." tracks another local branch: not a remote.
  const [remote, branch] = remotes.includes(up[0] ?? '') && upRef.startsWith('refs/heads/') ? [up[0]!, upRef.slice(11)] : ['origin', base]
  if (!remotes.includes(remote)) return null
  const f = await gitOut(c, root, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { timeoutMs: 60_000, ...(bySetting && { unattended: true as const }) })
  if (f.code !== 0) return null // a missing remote branch can leave a stale tracking ref: never used
  const r = await gitOut(c, root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`])
  return r.code === 0 ? { sha: r.out.trim(), ref: `${remote}/${branch}` } : null
}

/** "Submódulos": `worktree add` leaves them empty; initialised as the setting says. Failures leave them empty (the work is still usable). */
async function submodules(c: Pick<RouteCtx, 'git'>, dir: string, mode: string, repo: Pick<Repo, 'gitDir' | 'commonDir'>): Promise<void> {
  if (mode === 'none' || !fs.existsSync(path.join(dir, '.gitmodules'))) return
  await gitOut(c, dir, ['submodule', 'init'], { noFilters: repo, unattended: true })
  await gitOut(c, dir, ['submodule', 'update', '--init', ...(mode === 'recursive' ? ['--recursive'] : [])], { timeoutMs: 300_000, noFilters: repo, unattended: true })
}

// --- a copy the automatic cleanup took (upkeep.ts), and its way back ---------------------------------------------

/** conversations.worktree. removedAt, head: the cleanup took the folder, and what was checked out in it (refs/heads/<branch>, or a commit). */
export type WtJson = { path: string; branch: string; base: string; removedAt?: number; head?: string }
/** Copies (folder keys) being removed right now: a turn that starts meanwhile waits for the end (chatFolder). */
export const removing = new Map<string, Promise<unknown>>()
/** Every chat that works in one copy learns together that it went or came back. to: at another place, where no AI has been yet. */
export function markCopy(d: { db: Db; clock: Clock }, dir: string, gone: { removedAt?: number; head?: string }, to = dir): void {
  tx(d.db, () => {
    for (const c of many<Conversation>(d.db, 'SELECT * FROM conversations WHERE worktree IS NOT NULL')) {
      const { removedAt: _r, head: _h, ...wt } = JSON.parse(c.worktree!) as WtJson
      if (folderKey(wt.path) !== folderKey(dir)) continue
      const w = { db: d.db, clock: d.clock, now: d.clock.now() }
      patch(d.db, 'conversations', c.id, { worktree: JSON.stringify({ ...wt, ...gone, path: to }), ...(to !== dir && folderKey(c.cwd) === folderKey(dir) && { cwd: to }) })
      if (to !== dir) for (const s of many<{ id: string }>(d.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id)) retireSession(w, s.id, 'compact_handoff')
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(d.db, c.id)!) })
    }
  })
}

type FolderCtx = { db: Db; clock: Clock; git: RouteCtx['git']; dirs: Pick<RouteCtx['dirs'], 'chats' | 'worktrees'> }
/** Before a turn starts: the chat's own folder, made again when we are who took it. undefined = as it is; 'back' = a new folder at the
 *  same place, so an AI left open in the old one is of no use. */
export function chatFolder(c: FolderCtx, conversationId: string): undefined | Promise<undefined | 'back' | Failure> {
  const chat = getConv(c.db, conversationId)
  if (!chat) return undefined
  if (!chat.worktree) { // the default folder of a chat without a project: not in a backup, and nobody else's
    if (!chat.project_id && folderKey(path.dirname(chat.cwd)) === folderKey(c.dirs.chats)) try { fs.mkdirSync(chat.cwd, { recursive: true }) } catch { /* the turn says it */ }
    return undefined
  }
  const wt = JSON.parse(chat.worktree) as WtJson
  const going = removing.get(folderKey(wt.path))
  if (going) return going.then(() => {}, () => {}).then(() => chatFolder(c, conversationId))
  const dir = within(wt.path, c.dirs.worktrees) ? wt.path : placeHere(c, chat, wt.path)
  // Gone without the note: the app closed between the two, the person deleted it, or the chat was restored on another computer.
  return dir && (wt.removedAt || !fs.existsSync(wt.path)) ? bringBack(c, chat, wt, dir) : undefined
}
/** Where a copy made under another copies folder (a chat restored from another computer) goes in ours. Only one of a chat of the same project,
 *  known by the names worktreeDir gives: any other folder is somebody's own. */
function placeHere(c: FolderCtx, chat: Conversation, at: string): string | null {
  const [, project, id] = /[\\/]([\w-]+)[\\/]([\w-]{1,128})$/.exec(at) ?? []
  return project && id && chat.project_id && project.endsWith(`-${chat.project_id.slice(0, 8)}`) && getConv(c.db, id)?.project_id === chat.project_id
    ? path.join(c.dirs.worktrees, project, id) : null
}

async function bringBack(c: FolderCtx, chat: Conversation, wt: WtJson, dir: string): Promise<undefined | 'back' | Failure> {
  const project = chat.project_id ? getProject(c.db, chat.project_id) : undefined
  if (!project || !fs.existsSync(project.folder)) return undefined // first: repoAt remembers
  const short = (r: string) => r.replace(/^refs\/heads\//, '')
  let ref = wt.head ?? `refs/heads/${wt.branch}`
  const fail = (code: string): Failure => ({ class: 'other', code, message: short(ref), source: 'status' })
  const repo = await repoAt(c, project.folder)
  if (!repo || repo.shadow) return fail('copy_not_back')
  return c.git.locked(rootKey(repo.root), async () => {
    const list = async (at = dir) => listWorktrees((await gitOut(c, repo.root, ['worktree', 'list', '--porcelain'])).out).get(folderKey(real(at))) // Git prints the real path
    const had = await list()
    const left = dir === wt.path ? undefined : await list(wt.path) // the project came with its .git, which still has the branch out at the old place
    const known = had ?? left
    if (!wt.removedAt && known) ref = known.branch ? `refs/heads/${known.branch}` : known.head ?? ref // Git still knows what was checked out in it
    const name = short(ref)
    if (!await isWhole(c, dir, had)) { // whole: another chat of the same copy, or a start cut right after, already did it
      if ((await gitOut(c, repo.root, ['rev-parse', '-q', '--verify', `${ref}^{commit}`])).code !== 0) return fail('copy_branch_gone')
      try { // what someone put there since is theirs; one left empty stays, as a terminal open in it stops a rename on Windows
        if (fs.existsSync(dir) && (had || !fs.statSync(dir).isDirectory() || fs.readdirSync(dir).length)) fs.renameSync(dir, `${dir}-${c.clock.now()}`)
      } catch {
        return fail('copy_not_back')
      }
      const remove = () => gitOut(c, repo.root, ['worktree', 'remove', '--force', '--force', dir])
      if (had) await remove() // an add cut off midway: with the folder away Git only drops the entry
      const r = await gitOut(c, repo.root, ['worktree', 'add', ...(left?.branch && !fs.existsSync(wt.path) ? ['--force'] : []), ...(ref === name ? ['--detach'] : []), dir, name], { timeoutMs: 120_000, noFilters: repo })
      if (r.code !== 0) {
        if (await list()) await remove() // only what this add began: the folder was not there a moment ago
        return fail('copy_not_back')
      }
      c.git.forgetRepo?.(dir)
      await submodules(c, dir, String(pick(kvGet<Partial<Settings>>(c.db, KV.settings)?.prefs, 'worktreeSubmodules')), repo)
    }
    markCopy(c, wt.path, {}, dir)
    return 'back'
  })
}

export const worktreeRoutes: Route[] = [
  { method: 'POST', path: /^\/api\/worktrees$/, async run(c, _req, _url, _m, body) {
    return create(c, body)
  } },
]
