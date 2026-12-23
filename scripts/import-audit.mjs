#!/usr/bin/env node
// Imports a copy of a production userdata directory into a temporary new-app data dir
// and verifies per-kind counts (source vs imported), failed items, loose subagents,
// and conversations missing their project. Exits with code 1 if anything is missing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const rawArg = process.argv[2]
if (!rawArg || rawArg === '-h' || rawArg === '--help') {
  console.error('Usage: node scripts/import-audit.mjs <copy-of-userdata-dir>')
  process.exit(1)
}

const sourceDir = path.resolve(rawArg)
if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
  console.error(`Error: source directory not found: ${sourceDir}`)
  process.exit(1)
}

const distUrl = (rel) => pathToFileURL(path.join(repoRoot, rel)).href

let openEngine, snapshot, plan, run, mapProvider, IMPORT_KINDS
try {
  ;({ openEngine } = await import(distUrl('dist/engine/engine.js')))
  ;({ snapshot, plan, run, mapProvider } = await import(distUrl('dist/engine/importer.js')))
  ;({ IMPORT_KINDS } = await import(distUrl('dist/shared/import.js')))

} catch (err) {
  console.error('Failed to load compiled engine modules from dist/. Run `npm run build` first.')
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function tableCols(db, name) {
  if (!hasTable(db, name)) return new Set()
  return new Set(db.prepare(`PRAGMA table_info("${name}")`).all().map((r) => r.name))
}

function parseJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function countNoteFiles(attDir) {
  if (!fs.existsSync(attDir)) return 0
  let total = 0
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) visit(full)
      else if (e.isFile() && !e.name.toLowerCase().endsWith('.md')) total++
    }
  }
  visit(attDir)
  return total
}

function inspectSource(snap) {
  const info = {
    activeProjectIds: new Set(),
    threads: [],
    subagentThreadIds: new Set(),
    expectedProjectByThread: new Map(),
    prs: 0,
    reviewGuides: 0,
    prViewed: 0,
    checkpoints: 0,
    turnFiles: 0,
    turnTodos: 0,
    usage: 0,
    peerEnvironments: 0,
    noteAttachments: 0,
    keybindings: 0,
    themes: 0,
    routineNotify: 0,
    vaultProposals: 0,
    providerInstances: 0,
  }

  const activeRoutineIds = new Set()

  if (snap.stateDbPath && fs.existsSync(snap.stateDbPath)) {
    const db = new DatabaseSync(snap.stateDbPath, { readOnly: true })
    try {
      if (hasTable(db, 'projection_projects')) {
        const cols = tableCols(db, 'projection_projects')
        for (const r of db.prepare('SELECT * FROM projection_projects').all()) {
          if (cols.has('deleted_at') && r.deleted_at) continue
          if (typeof r.project_id === 'string' && r.project_id.trim()) info.activeProjectIds.add(r.project_id.trim())
        }
      }
      const activeThreads = new Set()
      const lineageSubagents = []
      const prKeys = new Set()
      if (hasTable(db, 'orchestration_v2_projection_threads')) {
        const cols = tableCols(db, 'orchestration_v2_projection_threads')
        for (const r of db.prepare('SELECT * FROM orchestration_v2_projection_threads').all()) {
          if (cols.has('deleted_at') && r.deleted_at) continue
          const payload = parseJson(cols.has('payload_json') ? r.payload_json : null) ?? {}
          if (payload.deletedAt) continue
          const tid = typeof r.thread_id === 'string' ? r.thread_id.trim() : ''
          if (!tid) continue
          activeThreads.add(tid)
          const pid = typeof r.project_id === 'string' ? r.project_id.trim() : ''
          if (pid && info.activeProjectIds.has(pid)) info.expectedProjectByThread.set(tid, pid)
          const lineage = payload.lineage && typeof payload.lineage === 'object' ? payload.lineage : null
          const isSub = !!(lineage && (lineage.relationshipToParent === 'subagent' || lineage.sideChat === true) && typeof lineage.parentThreadId === 'string' && lineage.parentThreadId)
          if (isSub) lineageSubagents.push([tid, lineage.parentThreadId.trim()])
          info.threads.push({ threadId: tid, title: typeof r.title === 'string' ? r.title : tid })
          if (Array.isArray(payload.pullRequests)) {
            for (const pr of payload.pullRequests) {
              if (pr && typeof pr === 'object' && pr.source !== 'stack-dismissed' && typeof pr.url === 'string' && pr.url.trim()) {
                prKeys.add(`${tid}::${pr.url.trim()}`)
              }
            }
          }
          for (const single of [payload.linkedPullRequest, payload.branchPullRequest]) {
            if (single && typeof single === 'object' && typeof single.url === 'string' && single.url.trim()) {
              prKeys.add(`${tid}::${single.url.trim()}`)
            }
          }
        }
        for (const [childId, parentId] of lineageSubagents) {
          if (parentId !== childId && activeThreads.has(parentId)) {
            info.subagentThreadIds.add(childId)
          }
        }
      }
      if (hasTable(db, 'orchestration_v2_projection_subagents')) {
        const cols = tableCols(db, 'orchestration_v2_projection_subagents')
        if (cols.has('child_thread_id') && cols.has('thread_id')) {
          for (const r of db.prepare('SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL').all()) {
            if (activeThreads.has(r.thread_id) && activeThreads.has(r.child_thread_id) && r.thread_id !== r.child_thread_id) {
              info.subagentThreadIds.add(r.child_thread_id)
            }
          }
        }
      }
      if (hasTable(db, 'projection_thread_pull_requests')) {
        const cols = tableCols(db, 'projection_thread_pull_requests')
        for (const r of db.prepare('SELECT * FROM projection_thread_pull_requests').all()) {
          if (!activeThreads.has(r.thread_id)) continue
          if (cols.has('source') && r.source === 'stack-dismissed') continue
          if (typeof r.url === 'string' && r.url.trim()) prKeys.add(`${r.thread_id}::${r.url.trim()}`)
        }
      }
      info.prs = prKeys.size
      if (hasTable(db, 'pull_request_review_guides')) {
        info.reviewGuides = Number(db.prepare('SELECT count(*) AS c FROM pull_request_review_guides').get()?.c ?? 0)
      }
      if (hasTable(db, 'pull_request_files_viewed')) {
        info.prViewed = Number(db.prepare('SELECT count(*) AS c FROM pull_request_files_viewed').get()?.c ?? 0)
      }
      if (hasTable(db, 'orchestration_v2_projection_checkpoints')) {
        const cols = tableCols(db, 'orchestration_v2_projection_checkpoints')
        const seenRuns = new Map()
        for (const r of db.prepare('SELECT * FROM orchestration_v2_projection_checkpoints').all()) {
          if (!activeThreads.has(r.thread_id) || !r.run_id) continue
          const p = parseJson(cols.has('payload_json') ? r.payload_json : null) ?? {}
          if (p.beforeRef || p.beforeCommit || p.before || p.checkpointRef || p.ref) {
            const filePaths = new Set()
            if (Array.isArray(p.files)) {
              for (const f of p.files) {
                if (f && typeof f === 'object' && typeof f.path === 'string' && f.path.trim()) {
                  filePaths.add(f.path.trim().replace(/\\/g, '/'))
                }
              }
            }
            seenRuns.set(r.run_id, filePaths.size)
          }
        }
        info.checkpoints = seenRuns.size
        for (const count of seenRuns.values()) info.turnFiles += count
      }
      const todoRuns = new Set()
      if (hasTable(db, 'orchestration_v2_projection_plans')) {
        const cols = tableCols(db, 'orchestration_v2_projection_plans')
        for (const r of db.prepare('SELECT * FROM orchestration_v2_projection_plans').all()) {
          if (!activeThreads.has(r.thread_id) || !r.run_id) continue
          if (String(r.kind ?? '').trim().toLowerCase() !== 'todo_list') continue
          const p = parseJson(cols.has('payload_json') ? r.payload_json : null) ?? {}
          if (Array.isArray(p.steps) && p.steps.some((s) => s && typeof s === 'object' && typeof s.text === 'string' && s.text.trim())) {
            todoRuns.add(r.run_id)
          }
        }
      }
      if (hasTable(db, 'orchestration_v2_projection_turn_items')) {
        const cols = tableCols(db, 'orchestration_v2_projection_turn_items')
        for (const r of db.prepare('SELECT * FROM orchestration_v2_projection_turn_items').all()) {
          if (!activeThreads.has(r.thread_id) || !r.run_id) continue
          if (String(r.type ?? '').trim().toLowerCase() !== 'todo_list') continue
          const p = parseJson(cols.has('payload_json') ? r.payload_json : null) ?? {}
          if (Array.isArray(p.steps) && p.steps.some((s) => s && typeof s === 'object' && typeof s.text === 'string' && s.text.trim())) {
            todoRuns.add(r.run_id)
          }
        }
      }
      info.turnTodos = todoRuns.size
      if (hasTable(db, 'orchestration_v2_projection_provider_turns')) {
        const cols = tableCols(db, 'orchestration_v2_projection_provider_turns')
        for (const r of db.prepare('SELECT * FROM orchestration_v2_projection_provider_turns').all()) {
          const p = parseJson(cols.has('payload_json') ? r.payload_json : null) ?? {}
          const turnTu = p.turnTokenUsage && typeof p.turnTokenUsage === 'object' ? p.turnTokenUsage : null
          const ctxTu = p.tokenUsage && typeof p.tokenUsage === 'object' ? p.tokenUsage : p.usage && typeof p.usage === 'object' ? p.usage : null
          const hasUsage =
            (turnTu && (turnTu.inputTokens != null || turnTu.outputTokens != null || turnTu.costUsd != null)) ||
            (ctxTu && (ctxTu.inputTokens != null || ctxTu.input != null || ctxTu.outputTokens != null || ctxTu.output != null || ctxTu.usedTokens != null || ctxTu.contextTokens != null || ctxTu.costUsd != null))
          if (hasUsage) {
            info.usage++
          }
        }
      }
      if (hasTable(db, 'peer_environment_links')) {
        info.peerEnvironments = Number(db.prepare('SELECT count(*) AS c FROM peer_environment_links').get()?.c ?? 0)
      }
      if (hasTable(db, 'scheduled_tasks')) {
        const cols = tableCols(db, 'scheduled_tasks')
        for (const r of db.prepare('SELECT * FROM scheduled_tasks').all()) {
          if (cols.has('deleted_at') && r.deleted_at) continue
          const tid = typeof r.task_id === 'string' ? r.task_id.trim() : ''
          const prompt = typeof r.prompt === 'string' ? r.prompt.trim() : ''
          if (tid && prompt) activeRoutineIds.add(tid)
        }
      }
    } finally {
      db.close()
    }
  }

  const notifyPath = path.join(sourceDir, 'secrets', 'routine-notify.bin')
  if (fs.existsSync(notifyPath)) {
    const parsed = parseJson(fs.readFileSync(notifyPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [taskId, entry] of Object.entries(parsed)) {
        if (!activeRoutineIds.has(taskId.trim())) continue
        if (entry && typeof entry === 'object' && ['slack', 'teams', 'webhook'].includes(entry.target) && typeof entry.url === 'string' && entry.url.trim()) {
          info.routineNotify++
        }
      }
    }
  }

  if (snap.vaultIndexPaths) {
    const allowedScopes = new Set(['personal', ...info.activeProjectIds])
    for (const [scopeKey, idxPath] of Object.entries(snap.vaultIndexPaths)) {
      if (!allowedScopes.has(scopeKey) || !fs.existsSync(idxPath)) continue
      const vdb = new DatabaseSync(idxPath, { readOnly: true })
      try {
        if (hasTable(vdb, 'proposals')) {
          const cols = tableCols(vdb, 'proposals')
          if (cols.has('path') && cols.has('content') && cols.has('status')) {
            for (const r of vdb.prepare("SELECT id, path, content FROM proposals WHERE status = 'pending'").all()) {
              if (typeof r.id === 'number' && typeof r.path === 'string' && r.path.trim() && typeof r.content === 'string' && r.content) {
                info.vaultProposals++
              }
            }
          }
        }
      } finally {
        vdb.close()
      }
    }
  }

  info.noteAttachments += countNoteFiles(path.join(sourceDir, 'brain', 'personal', 'notes'))
  for (const pid of info.activeProjectIds) {
    info.noteAttachments += countNoteFiles(path.join(sourceDir, 'brain', 'projects', pid, 'notes'))
  }

  const kbPath = path.join(sourceDir, 'keybindings.json')
  if (fs.existsSync(kbPath)) {
    const parsed = parseJson(fs.readFileSync(kbPath, 'utf8'))
    if (Array.isArray(parsed)) {
      info.keybindings = parsed.filter((r) => r && typeof r === 'object' && typeof r.key === 'string' && r.key.trim() && typeof r.command === 'string' && r.command.trim()).length
    }
  }

  const themesDir = path.join(sourceDir, 'themes')
  if (fs.existsSync(themesDir)) {
    info.themes = fs.readdirSync(themesDir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.json')).length
  }

  const settingsPath = path.join(sourceDir, 'settings.json')
  if (fs.existsSync(settingsPath)) {
    const parsed = parseJson(fs.readFileSync(settingsPath, 'utf8'))
    const rawInstances = parsed && typeof parsed === 'object' ? parsed.providerInstances : null
    const entries = Array.isArray(rawInstances)
      ? rawInstances.map((raw) => [raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id : '', raw])
      : rawInstances && typeof rawInstances === 'object'
        ? Object.entries(rawInstances)
        : []
    const seen = new Set()
    for (const [rawId, raw] of entries) {
      if (!raw || typeof raw !== 'object') continue
      const id = String(rawId || '').trim()
      if (!id || seen.has(id)) continue
      const provider = (typeof raw.driver === 'string' ? mapProvider(raw.driver) : null) ?? mapProvider(id)
      if (!provider) continue
      seen.add(id)
      info.providerInstances++
    }
  }

  return info
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-import-audit-'))
const snapDir = path.join(tmpRoot, 'snap')
const dataDir = path.join(tmpRoot, 'data')
const chatsDir = path.join(tmpRoot, 'chats')

let snap = null
let engine = null
let failed = false

try {
  snap = snapshot(sourceDir, snapDir)
  const planned = plan(snap)
  const srcInfo = inspectSource(snap)

  engine = await openEngine({ dataDir, chatsDir, bins: {} })
  const report = await run(snap, { db: engine.db, clock: engine.clock, dataDir, chatsDir })

  const countTable = (sql) => Number(engine.db.prepare(sql).get()?.c ?? 0)
  const kvVal = (key) => {
    const r = engine.db.prepare('SELECT value FROM kv WHERE key = ?').get(key)
    return r ? JSON.parse(r.value) : undefined
  }

  const rows = [
    { kind: 'projects', source: planned.counts.projects, imported: report.kinds.projects.imported, failed: report.kinds.projects.failed },
    { kind: 'chats (all threads)', source: srcInfo.threads.length, imported: report.kinds.chats.imported, failed: report.kinds.chats.failed },
    { kind: 'messages', source: planned.counts.messages, imported: report.kinds.messages.imported, failed: report.kinds.messages.failed },
    { kind: 'attachments', source: planned.counts.attachments, imported: report.kinds.attachments.imported, failed: report.kinds.attachments.failed },
    { kind: 'notes', source: planned.counts.notes, imported: report.kinds.notes.imported, failed: report.kinds.notes.failed },
    { kind: 'cards', source: planned.counts.cards, imported: report.kinds.cards.imported, failed: report.kinds.cards.failed },
    { kind: 'noteAttachments', source: srcInfo.noteAttachments, imported: report.extras?.noteAttachments ?? 0, failed: 0 },
    { kind: 'vaultProposals', source: srcInfo.vaultProposals, imported: report.extras?.vaultProposals ?? 0, failed: 0 },
    { kind: 'memory', source: planned.counts.memory, imported: report.kinds.memory.imported, failed: report.kinds.memory.failed },
    { kind: 'routines', source: planned.counts.routines, imported: report.kinds.routines.imported, failed: report.kinds.routines.failed },
    { kind: 'routineNotify', source: srcInfo.routineNotify, imported: countTable('SELECT count(*) AS c FROM routines WHERE notify IS NOT NULL'), failed: 0 },
    { kind: 'prs', source: srcInfo.prs, imported: countTable('SELECT count(*) AS c FROM conv_prs'), failed: 0 },
    { kind: 'reviewGuides', source: srcInfo.reviewGuides, imported: countTable('SELECT count(*) AS c FROM pr_review_guides'), failed: 0 },
    { kind: 'prViewed', source: srcInfo.prViewed, imported: countTable('SELECT count(*) AS c FROM pr_viewed'), failed: 0 },
    { kind: 'checkpoints', source: srcInfo.checkpoints, imported: countTable('SELECT count(*) AS c FROM checkpoints'), failed: 0 },
    { kind: 'turnFiles', source: srcInfo.turnFiles, imported: countTable('SELECT count(*) AS c FROM turn_files'), failed: 0 },
    { kind: 'turnTodos', source: srcInfo.turnTodos, imported: countTable('SELECT count(*) AS c FROM turns WHERE todos IS NOT NULL'), failed: 0 },
    { kind: 'usage', source: srcInfo.usage, imported: countTable('SELECT count(*) AS c FROM usage'), failed: 0 },
    { kind: 'keybindings', source: srcInfo.keybindings, imported: report.extras?.keybindings ?? 0, failed: 0 },
    { kind: 'themes', source: srcInfo.themes, imported: report.extras?.themes ?? 0, failed: 0 },
    { kind: 'peerEnvironments', source: srcInfo.peerEnvironments, imported: report.extras?.peerEnvironments ?? 0, failed: 0 },
    { kind: 'providerInstances', source: srcInfo.providerInstances, imported: countTable("SELECT count(*) AS c FROM kv WHERE key LIKE 'import:provider_instance:%'"), failed: 0 },
  ]

  console.log(`\nImport Audit: ${sourceDir}`)
  console.log('='.repeat(72))
  console.log(`${'Kind'.padEnd(22)} ${'Source'.padStart(8)} ${'Imported'.padStart(10)} ${'Failed'.padStart(8)}  Status`)
  console.log('-'.repeat(72))
  for (const r of rows) {
    const missing = r.imported < r.source || r.failed > 0
    if (missing) failed = true
    const status = missing ? 'MISSING/FAIL' : 'OK'
    console.log(`${r.kind.padEnd(22)} ${String(r.source).padStart(8)} ${String(r.imported).padStart(10)} ${String(r.failed).padStart(8)}  ${status}`)
  }
  console.log('-'.repeat(72))
  console.log(`Accounts imported: ${report.extras?.accounts ?? 0}, env settings prefs: ${report.extras?.settingsPrefs ?? 0}`)

  // Report any failed reasons from importer.
  const failureItems = []
  for (const k of IMPORT_KINDS) {
    if (report.kinds[k].failed > 0) {
      for (const reason of report.kinds[k].reasons) {
        failureItems.push(`[${k}] ${reason.item}: ${reason.reason}`)
      }
    }
  }
  if (failureItems.length > 0) {
    failed = true
    console.log('\nFailed items:')
    for (const f of failureItems) console.log(`  - ${f}`)
  }

  // Check for loose subagents (subagent without worker_of parent).
  const looseSubagents = []
  for (const tid of srcInfo.subagentThreadIds) {
    const convId = kvVal(`import:chat:${tid}`)
    if (!convId) {
      looseSubagents.push(`${tid} (not imported)`)
      continue
    }
    const row = engine.db.prepare('SELECT id, title, channel FROM conversations WHERE id = ?').get(convId)
    const ch = row ? parseJson(row.channel) : null
    const parentId = ch && typeof ch.worker_of === 'string' ? ch.worker_of : null
    const parentExists = parentId ? !!engine.db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(parentId) : false
    if (!parentExists) {
      looseSubagents.push(`${tid} -> conv ${convId} ("${row?.title ?? ''}") has no parent`)
    }
  }
  if (looseSubagents.length > 0) {
    failed = true
    console.log('\nLoose subagents (missing parent):')
    for (const s of looseSubagents) console.log(`  - ${s}`)
  }

  // Check for conversations missing their expected project.
  const looseConvs = []
  for (const [tid, srcPid] of srcInfo.expectedProjectByThread) {
    const convId = kvVal(`import:chat:${tid}`)
    if (!convId) {
      looseConvs.push(`${tid} (not imported, expected project ${srcPid})`)
      continue
    }
    const row = engine.db.prepare('SELECT id, title, project_id FROM conversations WHERE id = ?').get(convId)
    if (!row?.project_id) {
      looseConvs.push(`${tid} -> conv ${convId} ("${row?.title ?? ''}") has no project_id (source project ${srcPid})`)
    }
  }
  if (looseConvs.length > 0) {
    failed = true
    console.log('\nConversations without project:')
    for (const c of looseConvs) console.log(`  - ${c}`)
  }

  if (report.warnings.length > 0) {
    console.log('\nWarnings:')
    for (const w of report.warnings) console.log(`  - ${w}`)
  }

  console.log(`\nAudit result: ${failed ? 'FAILED' : 'PASSED'}`)
} finally {
  if (engine) await engine.close().catch(() => undefined)
  if (snap) snap.cleanup()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
