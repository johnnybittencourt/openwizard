import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { helperUsageReport } from './helperUsage.js'
import { DEFAULT_SETTINGS, type Bin } from './model.js'
import { tempDir } from './testkit.js'
import { branchPrompt, CHEAPEST_HELPER_MODEL, cleanBranch, createWriter, plainAnswer, splitTitle, writingPrompt } from './textgen.js'
import { createTitler, titlePrompt } from './titles.js'

/** Writes a tiny ESM script so `node <file> -p --output-format json --model ...` passes all flags to the script. */
function fakeClaudeBin(dir: string, code: string): Bin {
  const file = path.join(dir, 'fake-claude.mjs')
  fs.writeFileSync(file, code)
  return { command: process.execPath, args: [file] }
}

test('text a model writes: answers are cleaned, prompts carry the style and the template', () => {
  assert.equal(plainAnswer('{"result":" hi "}'), 'hi')
  assert.equal(plainAnswer('plain'), 'plain')
  assert.equal(plainAnswer('  '), null)
  assert.equal(cleanBranch('Branch: Fix Login Redirect!\nmore'), 'fix-login-redirect')
  assert.equal(cleanBranch('"!!!"'), null)
  assert.equal(cleanBranch(null), null)
  assert.match(branchPrompt('task', 'use tickets'), /use tickets/)
  const o = { mode: 'repo_conventions', instructions: '', changes: 'diff', log: 'feat: x', template: '## Summary' }
  assert.match(writingPrompt('commit', o), /recent commit subjects/)
  assert.match(writingPrompt('commit', { ...o, mode: 'conventional_commits' }), /Conventional Commits/)
  assert.match(writingPrompt('pr', { ...o, mode: 'custom', instructions: 'be brief' }), /be brief/)
  assert.match(writingPrompt('pr', o), /## Summary/)
  assert.doesNotMatch(writingPrompt('commit', o), /## Summary/, 'a template is for pull requests only')
  assert.deepEqual(splitTitle('```\n# Title\n\nBody text\n```'), { title: 'Title', body: 'Body text' })
})

test('createWriter: defaults to cheapest model, caches identical prompts, and records helper tokens separately', async () => {
  const db = openDb(':memory:')
  const dir = tempDir('fake-claude-writer-')
  try {
    const clock = fixedClock(Date.UTC(2026, 4, 12, 12, 0, 0))
    // Fake claude bin that echoes the chosen --model in result and emits JSON usage.
    const bin = fakeClaudeBin(dir, `
      const argv = process.argv.slice(2)
      const i = argv.indexOf('--model')
      const model = i >= 0 ? argv[i + 1] : 'none'
      process.stdout.write(JSON.stringify({ result: 'branch-' + model, usage: { input_tokens: 80, output_tokens: 12 }, total_cost_usd: 0.0001 }) + '\\n')
    `)
    const write = createWriter({
      bin: (p) => (p === 'claude' ? bin : undefined),
      settings: () => ({ ...DEFAULT_SETTINGS, prefs: {} }),
      cwd: dir,
      db,
      clock,
    })
    const first = await write('hello world', { kind: 'branch' })
    assert.equal(first, `branch-${CHEAPEST_HELPER_MODEL.claude}`)
    // Second identical call hits the cache (0 tokens, cached = 1).
    const second = await write('hello world', { kind: 'branch' })
    assert.equal(second, first)

    // The chat's own account reaches the CLI; with no login to use, nothing runs.
    const asked: unknown[] = []
    const as = (login: Record<string, string> | null) => createWriter({ bin: () => fakeClaudeBin(dir, `process.stdout.write(JSON.stringify({ result: process.env.CLAUDE_CONFIG_DIR }))`),
      settings: () => ({ ...DEFAULT_SETTINGS, prefs: {} }), cwd: dir, login: (o) => (asked.push(o), login) })
    assert.equal(await as({ CLAUDE_CONFIG_DIR: 'work' })('x', { conversationId: 'c1' }), 'work')
    assert.equal(await as(null)('x'), null)
    assert.deepEqual(asked, [{ conversationId: 'c1', cwd: undefined, unasked: true }, { conversationId: undefined, cwd: undefined, unasked: true }])

    const report = helperUsageReport(db, { now: clock.now(), days: 1, tzOffsetMin: 0 })
    assert.equal(report.totals.calls, 2)
    assert.equal(report.totals.cached, 1)
    assert.equal(report.totals.input, 80)
    assert.equal(report.totals.output, 12)
    assert.equal(report.byKind[0]?.kind, 'branch')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('createTitler: uses cheapest model by default, trims context, caches identical prompts, and records helper tokens', async () => {
  const longPrompt = titlePrompt('a'.repeat(2_000), 'b'.repeat(2_000), 'c'.repeat(1_000))
  assert.ok(longPrompt.length < 2_200, 'title prompt must stay short')

  const db = openDb(':memory:')
  const dir = tempDir('fake-claude-titler-')
  try {
    const clock = fixedClock(Date.UTC(2026, 4, 12, 12, 0, 0))
    db.prepare(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('a1', 'Ana', 'claude', 'sonnet', 0)`).run()
    const seedConv = (id: string, turnId: string) => {
      db.prepare(`INSERT INTO conversations (id, agent_id, title, title_pending, cwd, created_at) VALUES (?, 'a1', 'Draft', 1, ?, 0)`).run(id, dir)
      db.prepare(`INSERT INTO messages (id, conversation_id, author, kind, text, status, created_at) VALUES (?, ?, 'person', 'text', 'Fix login timeout', 'done', 1)`).run(`m-${id}-1`, id)
      db.prepare(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, kind, text, status, created_at) VALUES (?, ?, 'agent', 'a1', ?, 'text', 'Updated timeout handler.', 'done', 2)`).run(`m-${id}-2`, id, turnId)
    }
    seedConv('c1', 't1')

    const bin = fakeClaudeBin(dir, `
      const argv = process.argv.slice(2)
      const i = argv.indexOf('--model')
      const model = i >= 0 ? argv[i + 1] : 'none'
      process.stdout.write(JSON.stringify({ result: 'Title ' + model, usage: { input_tokens: 60, output_tokens: 8 }, total_cost_usd: 0.00008 }) + '\\n')
    `)
    const titler = createTitler({
      db,
      clock,
      settings: () => ({ ...DEFAULT_SETTINGS, prefs: { threadTitleInstructions: 'short' } }),
      bin: (p) => (p === 'claude' ? bin : undefined),
      cwd: dir,
      closing: () => false,
    })

    titler.check()
    await titler.idle()
    const title1 = db.prepare('SELECT title, title_pending FROM conversations WHERE id = ?').get('c1') as { title: string; title_pending: number }
    assert.equal(title1.title, `Title ${CHEAPEST_HELPER_MODEL.claude}`)
    assert.equal(title1.title_pending, 0)

    // Second conversation with identical first turn hits the cache (0 tokens, cached = 1).
    seedConv('c2', 't2')
    titler.check()
    await titler.idle()
    const title2 = db.prepare('SELECT title, title_pending FROM conversations WHERE id = ?').get('c2') as { title: string; title_pending: number }
    assert.equal(title2.title, title1.title)
    assert.equal(title2.title_pending, 0)

    const report = helperUsageReport(db, { now: clock.now(), days: 1, tzOffsetMin: 0 })
    assert.equal(report.totals.calls, 2)
    assert.equal(report.totals.cached, 1)
    assert.equal(report.totals.input, 60)
    assert.equal(report.totals.output, 8)
    assert.equal(report.byKind[0]?.kind, 'title')
    assert.equal((db.prepare('SELECT count(*) n FROM usage').get() as { n: number }).n, 0, 'conversation usage remains separate')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
