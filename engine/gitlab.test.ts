// GitLab: how a remote, a link and glab's answers become repositories, merge requests, checks, threads and reactions, the refusals, the
// writes (merge, review, reactions, viewed marks) and the sign-in. The routes run against the fake glab (never the network).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { RouteCtx } from './api.js'
import { openDb } from './db.js'
import { gitlabRepo } from './git.js'
import { glabError, glabRoutes, parseGlabHosts } from './glab.js'
import { checkOfJob, discussionsOf, mergeabilityOf, patchOf, pipelineState, reactionsOf } from './gitlabPulls.js'
import type { ConvPr } from './model.js'
import { dueRows, pullRoutes, reactionsOf as githubReactions, stackOf, syncRows } from './pulls.js'
import { glabBin, tempDir } from './testkit.js'
import { applyPendingReactions, checkoutCommand, isAuthoredBy, isRepo, matchesFilters, parsePullHash, parsePullUrl, pullHash, pullUrl, repoLabel, serviceOf } from '../shared/pulls.js'

test('a remote or a link names its GitLab repository: host first, groups kept, self-hosted by name or by sign-in', () => {
  assert.equal(gitlabRepo('git@gitlab.com:acme/team/site.git'), 'gitlab.com/acme/team/site')
  assert.equal(gitlabRepo('https://token@gitlab.example.com:8443/acme/site/'), 'gitlab.example.com:8443/acme/site')
  assert.equal(gitlabRepo('ssh://git@gitlab.example.com:2222/acme/site.git'), 'gitlab.example.com/acme/site', 'the ssh port is not the API one')
  assert.equal(gitlabRepo('https://code.acme.dev/acme/site.git'), null, 'an unknown host is not guessed')
  assert.equal(gitlabRepo('https://code.acme.dev/acme/site.git', new Set(['code.acme.dev'])), 'code.acme.dev/acme/site', 'a host glab is signed in to is GitLab')
  assert.equal(gitlabRepo('https://gitlab.com/solo'), null, 'a project always has a namespace')
  assert.deepEqual(parsePullUrl('https://gitlab.com/acme/team/site/-/merge_requests/12#note_1'), { repo: 'gitlab.com/acme/team/site', number: 12 })
  assert.deepEqual(parsePullUrl('https://github.com/acme/site/pull/7'), { repo: 'acme/site', number: 7 })
  assert.equal(parsePullUrl('https://gitlab.com/acme/site/-/issues/3'), null)
  const mr = { repo: 'gitlab.example.com/acme/site', number: 3 }
  assert.equal(pullUrl(mr), 'https://gitlab.example.com/acme/site/-/merge_requests/3')
  assert.deepEqual(parsePullHash(pullHash(mr)), mr)
  assert.deepEqual([serviceOf('acme/site'), serviceOf(mr.repo), isRepo('a/b'), isRepo('gitlab.com/a/b'), isRepo('x/../y/z')], ['github', 'gitlab', true, true, false])
  assert.deepEqual([repoLabel('gitlab.com/acme/site'), repoLabel(mr.repo), checkoutCommand(mr)], ['acme/site', mr.repo, 'glab mr checkout 3 -R acme/site'])
})

test('glab auth status lists the hosts and who is signed in; its failures become refusal codes', () => {
  const text = 'gitlab.com\n  ✓ Logged in to gitlab.com as ana (/x)\n  ✓ Token found: ****\ngitlab.acme.dev\n  x gitlab.acme.dev: authentication failed\n'
  assert.deepEqual(parseGlabHosts(text), [{ host: 'gitlab.com', account: 'ana' }, { host: 'gitlab.acme.dev', account: null }])
  assert.equal(glabError(-1, 'spawn glab ENOENT').error, 'glab_missing')
  assert.equal(glabError(1, 'x\ntimeout').error, 'other')
  assert.equal(glabError(1, 'invalid_grant: refresh failed').error, 'glab_login')
  assert.equal(glabError(1, 'glab: 404 Not Found (HTTP 404)').error, 'not_found')
  assert.equal(glabError(1, 'glab: 403 Forbidden (HTTP 403)').error, 'forbidden')
  assert.equal(glabError(1, '429 Too Many Requests').error, 'rate_limited')
})

test('pipelines and jobs: one word for a row, a status for a check; an allowed failure is not a failure', () => {
  assert.deepEqual(['success', 'failed', 'running', 'created', 'canceled', 'manual', null].map((s) => pipelineState(s)), ['passing', 'failing', 'pending', 'pending', undefined, undefined, undefined])
  const s = (o: Record<string, unknown>) => checkOfJob({ name: 'j', ...o })?.status
  assert.deepEqual([s({ status: 'success' }), s({ status: 'failed' }), s({ status: 'failed', allow_failure: true }), s({ status: 'canceled' }), s({ status: 'manual' }), s({ status: 'running' }), s({ status: 'skipped' })],
    ['success', 'failure', 'neutral', 'cancelled', 'action-required', 'pending', 'skipped'])
  assert.equal(checkOfJob({ name: 'j', status: 'success', web_url: 'javascript:alert(1)' })?.url, null, 'only https links')
  assert.deepEqual([mergeabilityOf({ has_conflicts: true }), mergeabilityOf({ detailed_merge_status: 'mergeable' }), mergeabilityOf({ detailed_merge_status: 'checking' }), mergeabilityOf({ detailed_merge_status: 'ci_must_pass' })],
    ['conflicting', 'mergeable', 'unknown', 'mergeable'])
})

test('reactions: award emoji and GitHub groups come out the same, in the app order, the viewer counted but not named', () => {
  const r = reactionsOf([{ name: 'tada', user: { username: 'bob' } }, { name: 'thumbsup', user: { username: 'Me' } }, { name: 'thumbsup', user: { username: 'ana' } }, { name: 'banana', user: { username: 'x' } }], 'me')
  assert.deepEqual(r, [{ content: 'thumbs-up', count: 2, actors: ['ana'], viewerHasReacted: true }, { content: 'hooray', count: 1, actors: ['bob'], viewerHasReacted: false }])
  const g = githubReactions([{ content: 'ROCKET', viewerHasReacted: false, reactors: { totalCount: 4, nodes: [{ login: 'a' }, {}] } }, { content: 'THUMBS_UP', viewerHasReacted: true, reactors: { totalCount: 1, nodes: [{ login: 'me' }] } },
    { content: 'EYES', viewerHasReacted: false, reactors: { totalCount: 0, nodes: [] } }])
  assert.deepEqual(g, [{ content: 'thumbs-up', count: 1, actors: [], viewerHasReacted: true }, { content: 'rocket', count: 4, actors: ['a'], viewerHasReacted: false }])
})

test('a GitHub stack: the layers bottom first, this one marked, no stack when it is not in the answer', () => {
  const raw = [{ number: 5, url: 'https://x/s5', html_url: 'https://github.com/a/b/stack/5', base: { ref: 'main' }, pull_requests: [{ number: 11, title: 'one', head: { ref: 'a' }, state: 'closed', merged_at: 'x' },
    { number: 12, title: 'two', draft: true, head: { ref: 'b' }, state: 'open' }] }]
  const s = stackOf(raw, 12)!
  assert.deepEqual([s.number, s.base, s.position, s.layers.map((l) => [l.number, l.state, l.draft])], [5, 'main', 2, [[11, 'merged', false], [12, 'open', true]]])
  assert.equal(stackOf(raw, 99), null)
  assert.equal(stackOf([], 12), null)
})

test('discussions: a diff discussion is a thread (resolvable by those who may), a plain note a comment, system notes vanish; reactions ride on the note id', () => {
  const note = (id: number, o: Record<string, unknown> = {}) => ({ id, body: `n${id}`, author: { username: 'bob' }, created_at: 'a', updated_at: 'a', system: false, ...o })
  const pos = { new_path: 'a.ts', old_path: 'a.ts', new_line: 4, old_line: null }
  const { comments, threads } = discussionsOf([
    { id: 'd1', individual_note: true, notes: [note(1)] },
    { id: 'd2', individual_note: false, notes: [note(2, { position: pos, resolvable: true, resolved: false }), note(3, { position: pos, resolvable: true, resolved: false, updated_at: 'b' })] },
    { id: 'd3', individual_note: false, notes: [note(4, { position: { old_path: 'b.ts', old_line: 9 }, resolvable: true, resolved: true })] },
    { id: 'd4', individual_note: true, notes: [note(5, { system: true })] },
  ], { canResolve: true, reactions: new Map([['1', [{ content: 'heart', count: 1, actors: ['x'], viewerHasReacted: false }]]]) })
  assert.deepEqual(comments.map((c) => [c.id, c.reactions?.[0]?.content]), [['1', 'heart']])
  assert.deepEqual(threads.map((t) => [t.id, t.path, t.line, t.side, t.resolved, t.canResolve, t.comments.length]), [['d2', 'a.ts', 4, 'right', false, true, 2], ['d3', 'b.ts', 9, 'left', true, true, 1]])
  assert.equal(threads[0]!.comments[1]!.editedAt, 'b')
  assert.equal(discussionsOf([{ id: 'd', individual_note: false, notes: [note(2, { position: pos, resolvable: true })] }], { canResolve: false, reactions: null }).threads[0]!.canResolve, false)
})

test('the files of a merge request become git patches, with the header git leaves for added, deleted and renamed files', () => {
  const text = patchOf([{ old_path: 'a.ts', new_path: 'a.ts', diff: '@@ -1,2 +1,2 @@\n-x\n+y\n z\n' }, { old_path: 'n.ts', new_path: 'n.ts', new_file: true, diff: '@@ -0,0 +1 @@\n+hi\n' },
    { old_path: 'o.ts', new_path: 'p.ts', renamed_file: true, diff: '' }, { old_path: 'img.png', new_path: 'img.png', diff: '' }])
  assert.deepEqual([...text.matchAll(/^diff --git .*/gm)].map((m) => m[0]), ['diff --git a/a.ts b/a.ts', 'diff --git a/n.ts b/n.ts', 'diff --git a/o.ts b/p.ts', 'diff --git a/img.png b/img.png'])
  assert.match(text, /new file mode 100644\n--- \/dev\/null\n\+\+\+ b\/n\.ts/)
  assert.match(text, /rename from o\.ts\nrename to p\.ts/)
  assert.match(text, /Binary files a\/img\.png and b\/img\.png differ/)
})

// --- the routes against the fake glab ----------------------------------------------------------------------

const REPO = 'gitlab.example.com/acme/team/site'
const P = 'projects/acme%2Fteam%2Fsite'
const mrRow = (iid: number, o: Record<string, unknown> = {}) => ({ iid, title: `Change ${iid}`, web_url: `https://gitlab.example.com/acme/team/site/-/merge_requests/${iid}`, author: { username: 'ana', name: 'Ana' }, source_branch: 'feat',
  target_branch: 'main', state: 'opened', draft: false, has_conflicts: false, detailed_merge_status: 'mergeable', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', labels: [{ name: 'bug', color: '#FF0000', description: null }],
  reviewers: [{ username: 'Me' }], sha: 'abc1234', diff_refs: { base_sha: 'b0', head_sha: 'abc1234', start_sha: 's0' }, ...o })
const note = (id: number, o: Record<string, unknown> = {}) => ({ id, body: `note ${id}`, author: { username: 'bob' }, created_at: '2026-01-03T00:00:00Z', updated_at: '2026-01-03T00:00:00Z', system: false, ...o })
const API = {
  'GET user': { username: 'me' },
  [`GET ${P}/merge_requests?`]: [mrRow(7), mrRow(8, { author: { username: 'me' }, state: 'merged', reviewers: [] })],
  'POST graphql ~approvalsLeft': { data: { project: { mergeRequests: { nodes: [{ iid: 7, approved: true, approvalsLeft: 0, approvalsRequired: 1, headPipeline: { status: 'SUCCESS' }, diffStatsSummary: { additions: 5, deletions: 2 } }] } } } },
  'POST graphql ~fileCount': { data: { project: { mergeRequest: { id: 'gid://gitlab/MergeRequest/7', diffStatsSummary: { additions: 5, deletions: 2, fileCount: 3 },
    awardEmoji: { nodes: [{ name: 'thumbsup', user: { username: 'me' } }, { name: 'tada', user: { username: 'bob' } }] }, notes: { nodes: [{ id: 'gid://gitlab/Note/101', awardEmoji: { nodes: [{ name: 'heart', user: { username: 'bob' } }] } }] } } } } },
  'POST graphql ~mergeRequestSetReviewers': { data: { mergeRequestSetReviewers: { errors: [] } } },
  'POST graphql ~mergeRequestRequestChanges': { data: { mergeRequestRequestChanges: { errors: [] } } },
  [`GET ${P}?license=false`]: { permissions: { project_access: { access_level: 30 } }, merge_method: 'merge', squash_option: 'default_off', default_branch: 'main' },
  [`GET ${P}/merge_requests/7`]: mrRow(7, { description: 'the body', source_project_id: 1, target_project_id: 1, user: { can_merge: true }, diverged_commits_count: 2, changes_count: '3', labels: ['bug'], head_pipeline: { id: 90, status: 'failed', web_url: 'https://gitlab.example.com/p/90' } }),
  [`GET ${P}/merge_requests/7/discussions`]: [{ id: 'aa11', individual_note: true, notes: [note(101)] },
    { id: 'bb22', individual_note: false, notes: [note(102, { position: { new_path: 'src/a.ts', old_path: 'src/a.ts', new_line: 4 }, resolvable: true, resolved: false })] }, { id: 'cc33', individual_note: true, notes: [note(103, { system: true })] }],
  [`GET ${P}/merge_requests/7/approvals`]: { approved: true, approvals_required: 1, approvals_left: 0, approved_by: [{ user: { username: 'bob' } }] },
  [`GET ${P}/merge_requests/7/commits`]: [{ id: 'c2', title: 'second', committed_date: '2026-01-02T00:00:00Z', author_name: 'Ana' }, { id: 'c1', title: 'first', committed_date: '2026-01-01T00:00:00Z', author_name: 'Ana' }],
  [`GET ${P}/pipelines/90/jobs`]: [{ name: 'build', stage: 'build', status: 'failed', allow_failure: false, web_url: 'https://gitlab.example.com/j/1' }, { name: 'lint', stage: 'test', status: 'failed', allow_failure: true }, { name: 'unit', stage: 'test', status: 'success' }],
  [`GET ${P}/labels`]: [{ name: 'bug', color: '#FF0000', description: 'Broken' }, { name: 'ux', color: '#00FF00', description: null }],
  [`GET ${P}/merge_requests/7/diffs`]: [{ old_path: 'src/a.ts', new_path: 'src/a.ts', diff: '@@ -3,3 +3,4 @@\n ctx\n-old\n+new\n+added\n tail\n' }],
  [`GET ${P}/users`]: [{ username: 'zed', name: 'Zed' }],
  'GET users?username=zed': [{ id: 42, username: 'zed' }],
  [`PUT ${P}/merge_requests/7`]: mrRow(7), [`PUT ${P}/merge_requests/7/merge`]: mrRow(7), [`PUT ${P}/merge_requests/7/rebase`]: { rebase_in_progress: true },
  [`POST ${P}/merge_requests/7/notes`]: { id: 1 }, [`POST ${P}/merge_requests/7/discussions`]: { id: 'x' }, [`POST ${P}/merge_requests/7/approve`]: {},
  [`POST ${P}/merge_requests/7/award_emoji`]: { id: 5 }, [`POST ${P}/merge_requests/7/notes/101/award_emoji`]: { id: 6 },
  [`GET ${P}/merge_requests/7/notes/101/award_emoji`]: [{ id: 61, name: 'heart', user: { username: 'me' } }, { id: 62, name: 'heart', user: { username: 'bob' } }],
  [`DELETE ${P}/merge_requests/7/notes/101/award_emoji/61`]: {},
  [`PUT ${P}/merge_requests/7/discussions/bb22`]: {}, [`POST ${P}/merge_requests/7/discussions/bb22/notes`]: {},
}

function rig(state: Record<string, unknown> = {}) {
  const db = openDb(':memory:')
  const dir = tempDir('fake-glab-')
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ api: API, hosts: ['gitlab.example.com'], ...state }))
  const bin = glabBin(dir)
  const c = { db, now: () => 1, bins: { gh: null, glab: bin }, dirs: { data: dir } } as unknown as RouteCtx
  const calls = (): { request?: string; stdin?: string | null; argv: string[]; tokenLength?: number }[] =>
    (fs.existsSync(path.join(dir, 'calls.jsonl')) ? fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean) : []).map((l) => JSON.parse(l))
  const call = async (method: 'GET' | 'POST', p: string, body?: unknown) => {
    const url = new URL(`http://x${p}`)
    for (const r of [...glabRoutes, ...pullRoutes]) {
      const m = r.method === method ? r.path.exec(url.pathname) : null
      if (m) return r.run(c, null as never, url, m, body)
    }
    throw new Error(`no route ${p}`)
  }
  const sent = (request: string) => calls().filter((x) => x.request === request).map((x) => (x.stdin ? (JSON.parse(x.stdin) as Record<string, unknown>) : null))
  return { db, dir, c, call, calls, sent, bin }
}
const ref = `repo=${encodeURIComponent(REPO)}&number=7`

test('the list shows a connected GitLab host only, with review, checks and line counts read beside the rows', async () => {
  const k = rig()
  const svc = await k.call('GET', '/api/pulls/services')
  assert.deepEqual(svc.body, { github: 'missing', gitlab: { state: 'ok', hosts: [{ host: 'gitlab.example.com', account: 'ana' }] } })
  const r = await k.call('GET', `/api/pulls/list?repos=${encodeURIComponent(REPO)},acme/hub&state=open&involvement=reviewing`)
  const b = r.body as { viewer: string; repos: string[]; connected: Record<string, boolean>; entries: { repo: string; number: number; viewerReviewRequested: boolean; mine: boolean; review?: string; checks?: string; additions: number; labels: { color: string }[] }[] }
  assert.equal(r.status, 200)
  assert.deepEqual([b.viewer, b.repos, b.connected], ['me', [REPO], { github: false, gitlab: true }], 'the GitHub repository hides: GitHub is not connected')
  assert.deepEqual(b.entries.map((e) => [e.number, e.viewerReviewRequested, e.mine, e.review, e.checks, e.additions, e.labels[0]?.color]), [[7, true, false, 'approved', 'passing', 5, 'FF0000'], [8, false, true, undefined, undefined, 0, 'FF0000']])
  const asked = k.calls().find((x) => x.request?.startsWith(`GET ${P}/merge_requests?`))!.request!
  assert.match(asked, /state=opened/)
  assert.match(asked, /reviewer_username=me/)
  const stats = await k.call('POST', '/api/pulls/stats', { items: [{ repo: REPO, number: 7 }, { repo: 'bad', number: 1 }] })
  assert.deepEqual(stats.body, { stats: [{ repo: REPO, number: 7, additions: 5, deletions: 2 }] })
  const off = rig({ auth: 'no_login' })
  const down = await off.call('GET', `/api/pulls/list?repos=${encodeURIComponent(REPO)}`)
  assert.deepEqual([down.status, (down.body as { error: string }).error], [409, 'glab_login'], 'nothing connected: the refusal says how to connect')
})

test('the detail: actions follow state, permission and the project merge settings; checks, threads, comments and reactions are read', async () => {
  const k = rig()
  const r = await k.call('GET', `/api/pulls/detail?${ref}`)
  assert.equal(r.status, 200)
  const d = r.body as import('../shared/pulls.js').PullDetail
  assert.deepEqual(d.actions, ['merge', 'draft', 'close', 'update-branch', 'enable-auto-merge'])
  assert.deepEqual([d.state, d.mergeMethods, d.behindBy, d.review, d.additions, d.changedFiles, d.headSha, d.headRepo, d.viewer, d.reviewers.map((x) => x.login), d.labels.map((l) => [l.name, l.color, l.description])],
    ['open', { merge: true, squash: true, rebase: false }, 2, 'approved', 5, 3, 'abc1234', REPO, 'me', ['Me'], [['bug', 'FF0000', 'Broken']]])
  assert.deepEqual(d.checks.map((x) => [x.name, x.status]), [['build', 'failure'], ['lint', 'neutral'], ['unit', 'success']])
  assert.deepEqual(d.threads.map((t) => [t.id, t.path, t.line, t.canResolve]), [['bb22', 'src/a.ts', 4, true]])
  assert.deepEqual(d.comments.map((x) => [x.id, x.reactions?.[0]?.content]), [['101', 'heart']])
  assert.deepEqual([d.reactions?.map((x) => [x.content, x.viewerHasReacted]), d.canReact, d.commits.map((x) => x.headline), d.reviews.map((x) => [x.author?.login, x.state])], [[['thumbs-up', true], ['hooray', false]], true, ['first', 'second'], [['bob', 'APPROVED']]])
  assert.equal((await k.call('GET', `/api/pulls/detail?repo=${encodeURIComponent(REPO)}&number=999`)).status, 404, 'a merge request that is not there is a 404, not a crash')
  const guest = rig({ api: { ...API, [`GET ${P}?license=false`]: { permissions: { project_access: { access_level: 20 } }, merge_method: 'ff', squash_option: 'never' }, [`GET ${P}/merge_requests/7`]: mrRow(7, { user: { can_merge: false }, author: { username: 'ana' } }) } })
  const g = (await guest.call('GET', `/api/pulls/detail?${ref}`)).body as import('../shared/pulls.js').PullDetail
  assert.deepEqual([g.actions, g.mergeMethods], [[], { merge: false, squash: false, rebase: true }], 'a reporter who did not write it can do nothing')
})

test('the patch, viewed marks (kept by the app), and the writes: each goes to the right endpoint with its body on stdin', async () => {
  const k = rig()
  const patch = (await k.call('GET', `/api/pulls/patch?${ref}`)).body as { files: { path: string; additions: number; deletions: number }[]; truncated: boolean }
  assert.deepEqual([patch.files.map((f) => [f.path, f.additions, f.deletions]), patch.truncated], [[['src/a.ts', 2, 1]], false])
  assert.equal((await k.call('POST', '/api/pulls/viewed', { repo: REPO, number: 7, files: [{ path: 'a.ts', viewed: true }, { path: 'b.ts', viewed: true }, { path: 'a.ts', viewed: false }] })).status, 200)
  assert.deepEqual((await k.call('GET', `/api/pulls/viewed?${ref}`)).body, { files: [{ path: 'b.ts', state: 'viewed' }], truncated: false })
  assert.equal((await k.call('POST', '/api/pulls/action', { repo: REPO, number: 7, action: 'merge', mergeMethod: 'squash' })).status, 200)
  assert.deepEqual(k.sent(`PUT ${P}/merge_requests/7/merge`), [{ sha: 'abc1234', squash: true }])
  await k.call('POST', '/api/pulls/action', { repo: REPO, number: 7, action: 'enable-auto-merge', mergeMethod: 'merge' })
  assert.deepEqual(k.sent(`PUT ${P}/merge_requests/7/merge`).at(-1), { sha: 'abc1234', merge_when_pipeline_succeeds: true })
  await k.call('POST', '/api/pulls/action', { repo: REPO, number: 7, action: 'close' })
  await k.call('POST', '/api/pulls/action', { repo: REPO, number: 7, action: 'draft' })
  assert.deepEqual(k.sent(`PUT ${P}/merge_requests/7`), [{ state_event: 'close' }, { title: 'Draft: Change 7' }])
  await k.call('POST', '/api/pulls/comment', { repo: REPO, number: 7, body: 'looks good' })
  assert.deepEqual(k.sent(`POST ${P}/merge_requests/7/notes`), [{ body: 'looks good' }])
  await k.call('POST', '/api/pulls/labels', { repo: REPO, number: 7, labels: ['ux'], applied: true })
  await k.call('POST', '/api/pulls/reviewers', { repo: REPO, number: 7, logins: ['zed'], requested: true })
  assert.deepEqual(k.sent(`PUT ${P}/merge_requests/7`).slice(2), [{ add_labels: 'ux' }, { reviewer_ids: [42] }])
  assert.deepEqual((await k.call('GET', `/api/pulls/reviewer-candidates?repo=${encodeURIComponent(REPO)}&q=z`)).body, { users: [{ login: 'zed', name: 'Zed', avatar: null }] })
  assert.equal(((await k.call('GET', `/api/pulls/label-candidates?repo=${encodeURIComponent(REPO)}`)).body as { labels: unknown[] }).labels.length, 2)
  assert.equal((await k.call('POST', '/api/pulls/thread-reply', { repo: REPO, number: 7, threadId: 'bb22', body: 'done' })).status, 200)
  assert.equal((await k.call('POST', '/api/pulls/thread-resolve', { repo: REPO, number: 7, threadId: 'bb22', resolved: true })).status, 200)
  assert.deepEqual([k.sent(`POST ${P}/merge_requests/7/discussions/bb22/notes`), k.sent(`PUT ${P}/merge_requests/7/discussions/bb22`)], [[{ body: 'done' }], [{ resolved: true }]])
  const rb = await k.call('POST', '/api/pulls/action', { repo: REPO, number: 7, action: 'update-branch' })
  assert.equal(rb.status, 200, 'a rebase that GitLab finished (no longer in progress) is done')
})

test('a merge request that moved since it was shown is not merged nor rebased; one that did not is merged at the commit shown', async () => {
  const [shown, pushed] = ['a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5', 'ffffffffffffffffffffffffffffffffffffffff']
  const act = async (sha: string, mergeMethod: string) => {
    const k = rig({ api: { ...API, [`GET ${P}/merge_requests/7`]: mrRow(7, { sha }) } })
    const r = await k.call('POST', '/api/pulls/action', { repo: REPO, number: 7, action: 'merge', mergeMethod, headSha: shown })
    return { status: r.status, error: (r.body as { error?: string }).error, puts: k.calls().filter((x) => x.request?.startsWith('PUT')).length, merged: k.sent(`PUT ${P}/merge_requests/7/merge`) }
  }
  for (const m of ['merge', 'rebase']) assert.deepEqual(await act(pushed, m), { status: 409, error: 'changed', puts: 0, merged: [] }, m)
  assert.deepEqual(await act(shown, 'merge'), { status: 200, error: undefined, puts: 1, merged: [{ sha: shown }] })
  assert.equal(glabError(1, 'glab: 409 SHA does not match HEAD of source branch: ' + shown.replace('a1b', '404')).error, 'changed')
})

test('a review is replayed in order: the verdict that needs the reviewer role, the line comments on their exact lines, the summary, the approval last', async () => {
  const k = rig()
  const r = await k.call('POST', '/api/pulls/review', { repo: REPO, number: 7, verdict: 'approve', body: 'ship it', comments: [{ path: 'src/a.ts', line: 4, side: 'right', body: 'on the added line' }, { path: 'src/a.ts', line: 3, side: 'right', body: 'on context' }, { path: 'src/a.ts', line: 4, side: 'left', body: 'on the removed line' }] })
  assert.equal(r.status, 200)
  const order = k.calls().filter((x) => x.request?.startsWith('POST')).map((x) => x.request!.replace(`POST ${P}/merge_requests/7`, ''))
  assert.deepEqual(order, ['/discussions', '/discussions', '/discussions', '/notes', '/approve'])
  const bodies = k.sent(`POST ${P}/merge_requests/7/discussions`) as { position: Record<string, unknown> }[]
  assert.deepEqual(bodies.map((b) => [b.position.old_line, b.position.new_line]), [[undefined, 4], [3, 3], [4, undefined]], 'added: new line; context: both; removed: old line')
  assert.equal(bodies[0]!.position.head_sha, 'abc1234')
  const ask = rig()
  await ask.call('POST', '/api/pulls/review', { repo: REPO, number: 7, verdict: 'request-changes', body: 'no', comments: [] })
  const mutations = ask.calls().filter((x) => x.request === 'POST graphql').map((x) => /mergeRequest\w+/.exec(x.stdin ?? '')?.[0])
  assert.deepEqual(mutations, ['mergeRequestSetReviewers', 'mergeRequestRequestChanges'])
  assert.equal((await ask.call('POST', '/api/pulls/review', { repo: REPO, number: 7, verdict: 'comment', body: '', comments: [] })).status, 400)
})

test('reactions: on the description or a note, added or taken back (only the viewer\'s own is removed)', async () => {
  const k = rig()
  assert.equal((await k.call('POST', '/api/pulls/reaction', { repo: REPO, number: 7, content: 'hooray', reacted: true })).status, 200)
  assert.deepEqual(k.sent(`POST ${P}/merge_requests/7/award_emoji`), [{ name: 'tada' }])
  assert.equal((await k.call('POST', '/api/pulls/reaction', { repo: REPO, number: 7, subjectId: '101', content: 'heart', reacted: false })).status, 200)
  assert.equal(k.calls().filter((x) => x.request?.startsWith('DELETE')).map((x) => x.request).join(), `DELETE ${P}/merge_requests/7/notes/101/award_emoji/61`)
  assert.equal((await k.call('POST', '/api/pulls/reaction', { repo: REPO, number: 7, content: 'banana', reacted: true })).status, 400)
  assert.equal((await k.call('POST', '/api/pulls/reaction', { repo: 'acme/site', number: 7, content: 'heart', reacted: true })).status, 400, 'GitHub needs the id of what is reacted to')
})

test('sign in with a token (kept out of argv, never logged), sign out, and a bad token is refused', async () => {
  const k = rig({ auth: 'no_login', hosts: [] })
  assert.equal((await k.call('POST', '/api/gitlab/login', { host: 'not a host', token: 'glpat-xxxxxxxx' })).status, 400)
  const bad = await k.call('POST', '/api/gitlab/login', { host: 'gitlab.com', token: 'bad-token-0000' })
  assert.deepEqual([bad.status, (bad.body as { error: string }).error], [400, 'bad_token'])
  const ok = await k.call('POST', '/api/gitlab/login', { host: 'GitLab.example.com', token: 'glpat-secret-123456' })
  assert.deepEqual([ok.status, (ok.body as { hosts: { host: string }[] }).hosts.map((h) => h.host)], [200, ['gitlab.example.com']])
  const login = k.calls().filter((x) => x.argv[1] === 'login')
  assert.ok(login.length === 2 && login.every((x) => !x.argv.some((a) => a.includes('secret'))), 'the token is never an argument')
  assert.equal(login[1]!.tokenLength, 'glpat-secret-123456'.length)
  const out = await k.call('POST', '/api/gitlab/logout', { host: 'gitlab.example.com' })
  assert.deepEqual((out.body as { state: string }).state, 'no_login')
})

test('a linked merge request is read by the sync (state, draft, review, checks), due on the same schedule as a pull request', async () => {
  const k = rig()
  const db = k.db
  db.exec(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a1', 'A', 'claude', 0);
    INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a1', '/x', 0)`)
  const url = `https://gitlab.example.com/acme/team/site/-/merge_requests/7`
  db.prepare(`INSERT INTO conv_prs (conversation_id, url, number, repo, title, state, created_at) VALUES ('c1', ?, 7, ?, NULL, NULL, 0)`).run(url, REPO)
  const now = 1_000_000_000
  assert.deepEqual(dueRows(db, now).map((r) => r.url), [url])
  const changed = await syncRows(db, { bin: null, cwd: k.dir }, dueRows(db, now), now, { bin: k.bin, cwd: k.dir })
  assert.deepEqual([...changed], ['c1'])
  const row = db.prepare('SELECT * FROM conv_prs').get() as unknown as ConvPr
  assert.deepEqual([row.title, row.state, row.draft, row.review, row.checks, row.head_sha], ['Change 7', 'open', 0, 'approved', 'failing', 'abc1234'])
  const linked = await k.call('POST', '/api/conversations/c1/prs/link', { url: `${url}#note_5` })
  assert.equal(linked.status, 200)
  assert.deepEqual((linked.body as { url: string }[]).map((x) => x.url), [url], 'the link is kept in its canonical form, once')
  const bad = await k.call('POST', '/api/conversations/c1/prs/link', { url: 'https://gitlab.example.com/acme/team/site/-/issues/7' })
  assert.equal(bad.status, 400)
})

test('a press shows at once (added, taken back, last one gone); "mine" and "@me" follow the account of each row', () => {
  const base = [{ content: 'heart' as const, count: 1, actors: ['bob'], viewerHasReacted: false }]
  assert.deepEqual(applyPendingReactions(base, new Map([['heart', true], ['eyes', true]])).map((r) => [r.content, r.count, r.viewerHasReacted]), [['heart', 2, true], ['eyes', 1, true]])
  assert.deepEqual(applyPendingReactions([{ ...base[0]!, viewerHasReacted: true }], new Map([['heart', false]])), [], 'a count that falls to zero is gone')
  const e = (login: string, mine?: boolean) => ({ author: { login, name: null, avatar: null }, mine, labels: [], draft: false }) as unknown as Parameters<typeof matchesFilters>[0]
  assert.equal(isAuthoredBy(e('ana', true), 'bob'), true, 'GitLab said it is the viewer, whatever the GitHub login is')
  assert.equal(isAuthoredBy(e('bob'), 'Bob'), true)
  assert.deepEqual([matchesFilters(e('ana', true), { author: '@me' }, 'bob'), matchesFilters(e('bob', false), { author: '@me' }, 'bob')], [true, false])
})
