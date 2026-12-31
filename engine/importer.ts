// Importer from the previous production app (<home>/.openwizard/userdata, <home>/.t3/userdata, or a user-chosen folder).
// The source directory is NEVER written: SQLite databases are opened with { readOnly: true } and snapshotted
// via VACUUM INTO a temp directory; notes, attachments and settings.json are only ever read.
//
// Tool steps decision:
// We import each historical run that has turn_items as a finished historical turn (with a retired session row
// and a 'done' delivery row) plus its compact read-only tool_calls rows. The engine's schema, recovery, queue,
// and timeline all handle historical finished turns natively without triggering recovery or queuing, and the UI
// displays the collapsible tool fold and details automatically via GET /api/turns/:id.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { inflateSync } from 'node:zlib'
import { nextRun, parseCron } from '../shared/cron.js'
import { toolInput, toolTarget, toolVerb } from '../shared/chat/tools.js'
import type { Lang } from '../shared/i18n/index.js'
import {
  emptyCounts,
  IMPORT_KINDS,
  totalImportCounts,
  type ImportCounts,
  type ImportDetect,
  type ImportExtras,
  type ImportKind,
  type ImportKindReport,
  type ImportReport,
  type ImportSettingsResult,
  type ImportStatus,
  type ImportStep,
} from '../shared/import.js'
import { parsePullUrl } from '../shared/pulls.js'
import { isNotifyTarget } from '../shared/routineNotify.js'
import { DEF_BY_KEY, validSetting, type SettingValue } from '../shared/settings.js'
import type { Route } from './api.js'
import { attachDir, mimeOf, safeName } from './attachments.js'
import { openMemory, PERSONAL_MEMORY_CAP } from './brain/memory.js'
import { findSecrets } from './brain/secrets.js'
import { KnowledgeError, openVault } from './brain/vault.js'
import { systemClock, type Clock } from './clock.js'
import { rowRepo } from './checkpoint.js'
import { hideTyped, typesText } from '../shared/agentTools.js'
import { tx, type Db } from './db.js'
import type { Git } from './gitexec.js'
import {
  DEFAULT_SETTINGS,
  EMPTY_MODEL_PREFS,
  KV,
  lane,
  MAX,
  OUTWARD,
  type Agent,
  type Attachment,
  type Failure,
  type FailureClass,
  type FlowLayout,
  type FlowStep,
  type Message,
  type ModelPrefs,
  type Project,
  type ProviderId,
  type Routine,
  type RoutineView,
  type Settings,
  type TodoView,
  type ToolKind,
  type ToolState,
  type ToolVerb,
  type TurnState,
} from './model.js'
import { notifyViewOf } from './notify.js'
import { say } from './say.js'
import { knownSecrets, redact } from './redact.js'
import { readSecretFile, writeSecretFile } from './secretFile.js'
import { estimate, inputWithoutCache } from './usage.js'
import {
  agentView,
  attachmentView,
  conv,
  convPrs,
  convView,
  emit,
  folderKey,
  within,
  getAgent,
  getConv,
  getTurn,
  insert,
  isObj,
  kvGet,
  many,
  msgView,
  one,
  patch,
  projectView,
  run as sqlRun,
  settingsView,
  toolRows,
  turnView,
  type W,
} from './rows.js'
import { trustExisting } from './trust.js'
import { accountHome, brainDir, defaultAntigravityHome } from './store.js'

export const KV_LAST_REPORT = 'import:last_report'
const KV_PREFIX = 'import:'

export interface ImportSnapshot {
  readonly sourceDir: string
  readonly tmpDir: string
  readonly stateDbPath: string | null
  readonly memoryDbPath: string | null
  readonly vaultIndexPaths?: Readonly<Record<string, string>>
  /** Parts of the source that could not be read. */
  readonly warnings?: readonly string[]
  cleanup(): void
}

export interface ImportPlan {
  counts: ImportCounts
  warnings: string[]
}

export interface ImportTarget {
  db: Db
  clock: Clock
  dataDir: string
  chatsDir: string
  /** Reads the previous app's snapshots in the projects' repositories; without it, imported turns cannot be compared. */
  git?: Git
  onProgress?: (p: { step: ImportStep; done: number; total: number }) => void
}

/**
 * Resolves the default production data dir of OpenWizard 1.x.
 * OPENWIZARD_IMPORT_FROM overrides everything (tests point it at an empty dir).
 * Otherwise follows production's own folder order: ~/.openwizard/userdata first, then ~/.t3/userdata.
 */
export function resolveDefaultSourceDir(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (p: string) => boolean = fs.existsSync,
  join: (...segments: string[]) => string = path.join,
): string {
  const override = env.OPENWIZARD_IMPORT_FROM?.trim()
  if (override) return override
  const own = join(home, '.openwizard', 'userdata')
  if (exists(own)) return own
  const legacy = join(home, '.t3', 'userdata')
  if (exists(legacy)) return legacy
  return own
}

/** Default production data dir of the previous app; OPENWIZARD_IMPORT_FROM points elsewhere (tests point it at an empty dir). */
export function defaultSourceDir(): string {
  return resolveDefaultSourceDir(os.homedir(), process.env)
}

const PROVIDER_MAP: Readonly<Record<string, ProviderId>> = {
  claude: 'claude',
  claudeagent: 'claude',
  'claude-agent': 'claude',
  claude_agent: 'claude',
  claudecode: 'claude',
  'claude-code': 'claude',
  anthropic: 'claude',
  codex: 'codex',
  codexagent: 'codex',
  'codex-agent': 'codex',
  codex_agent: 'codex',
  codexcli: 'codex',
  'codex-cli': 'codex',
  antigravity: 'antigravity',
  antigravityagent: 'antigravity',
  'antigravity-agent': 'antigravity',
  opencode: 'opencode',
  opencodeagent: 'opencode',
  'open-code': 'opencode',
  gemini: 'gemini',
  geminiagent: 'gemini',
  geminicli: 'gemini',
  'gemini-cli': 'gemini',
  google: 'gemini',
  openai: 'openai',
  openaiagent: 'openai',
  chatgpt: 'openai',
  cursor: 'cursor',
  cursoragent: 'cursor',
  'cursor-agent': 'cursor',
  copilot: 'copilot',
  copilotagent: 'copilot',
  'github-copilot': 'copilot',
  githubcopilot: 'copilot',
  grok: 'grok',
  grokagent: 'grok',
  xai: 'grok',
  kiro: 'kiro',
  kiroagent: 'kiro',
  qwen: 'qwen',
  qwenagent: 'qwen',
  qwencode: 'qwen',
  'qwen-code': 'qwen',
  goose: 'goose',
  gooseagent: 'goose',
  auggie: 'auggie',
  auggieagent: 'auggie',
  droid: 'droid',
  droidagent: 'droid',
}

const PROVIDER_NAMES: Record<ProviderId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini',
  openai: 'OpenAI',
  cursor: 'Cursor',
  copilot: 'Copilot',
  grok: 'Grok',
  kiro: 'Kiro',
  antigravity: 'Antigravity',
  qwen: 'Qwen Code',
  goose: 'Goose',
  auggie: 'Auggie',
  droid: 'Droid',
}

/** Maps a previous-app provider id (e.g. 'claudeAgent') to our ProviderId, or null if unknown. */
export function mapProvider(raw: unknown): ProviderId | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  if (!key) return null
  return PROVIDER_MAP[key] ?? null
}

/** Converts a previous-app schedule_json (interval, fixed_time, once, webhook, or cron-like) to the closest valid five-field cron. */
export function scheduleToCron(raw: unknown): { cron: string; approximated?: boolean; webhookOnly?: boolean; warning?: string } {
  const tryCron = (s: unknown): string | null => {
    if (typeof s !== 'string') return null
    const trimmed = s.trim()
    if (!trimmed) return null
    if (parseCron(trimmed)) return trimmed
    // Accept 6-field cron (leading seconds) by dropping seconds.
    const parts = trimmed.split(/\s+/)
    if (parts.length === 6) {
      const five = parts.slice(1).join(' ')
      if (parseCron(five)) return five
    }
    return null
  }

  const direct = tryCron(raw)
  if (direct) return { cron: direct }

  const obj = typeof raw === 'string' ? parseJson<Record<string, unknown>>(raw) : isObj(raw) ? raw : null
  if (obj) {
    const fromField = tryCron(obj.cron) ?? tryCron(obj.expression) ?? tryCron(obj.expr) ?? tryCron(obj.schedule)
    if (fromField) return { cron: fromField }

    const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''
    if (type === 'webhook') {
      // Valid 5-field cron that never matches a calendar date (Feb 31), so webhook-only routines never fire on a timer.
      return { cron: '0 0 31 2 *', webhookOnly: true }
    }
    if (type === 'fixed_time') {
      const tod = typeof obj.timeOfDay === 'string' ? obj.timeOfDay.trim() : ''
      const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(tod)
      if (m) {
        const hour = Number(m[1])
        const minute = Number(m[2])
        const rawDays = Array.isArray(obj.weekdays)
          ? [...new Set(obj.weekdays.filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
          : []
        const dow = rawDays.length === 0 || rawDays.length === 7 ? '*' : rawDays.join(',')
        return { cron: `${minute} ${hour} * * ${dow}` }
      }
    }
    if (type === 'once') {
      const runAtMs = parseTimestamp(obj.runAt, NaN)
      if (Number.isFinite(runAtMs)) {
        const d = new Date(runAtMs)
        return {
          cron: `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`,
          approximated: true,
          warning: say('say.imp.once'),
        }
      }
    }

    const everyMs = typeof obj.everyMs === 'number' && Number.isFinite(obj.everyMs) && obj.everyMs > 0
      ? obj.everyMs
      : typeof obj.intervalMs === 'number' && Number.isFinite(obj.intervalMs) && obj.intervalMs > 0
        ? obj.intervalMs
        : null

    if (type === 'interval' || everyMs !== null) {
      const ms = everyMs ?? 3_600_000
      const mins = Math.max(1, Math.round(ms / 60_000))
      if (mins <= 1) return { cron: '* * * * *' }
      if (mins <= 30) return { cron: `*/${mins} * * * *` }
      if (mins < 45) return { cron: '*/30 * * * *', approximated: true }
      if (mins < 90) return { cron: '0 * * * *', approximated: mins !== 60 }
      if (mins < 24 * 60) {
        const hours = Math.max(1, Math.min(23, Math.round(mins / 60)))
        if (hours === 1) return { cron: '0 * * * *', approximated: true }
        if (hours <= 12) return { cron: `0 */${hours} * * *`, approximated: mins !== hours * 60 }
        if (hours <= 18) return { cron: '0 */12 * * *', approximated: true }
        return { cron: '0 9 * * *', approximated: true }
      }
      const days = Math.max(1, Math.round(mins / (24 * 60)))
      if (days === 1) return { cron: '0 9 * * *', approximated: mins !== 1440 }
      if (days === 7) return { cron: '0 9 * * 1', approximated: true }
      if (days <= 28) return { cron: `0 9 */${days} * *`, approximated: true }
      return { cron: '0 9 1 * *', approximated: true }
    }

    const hour = typeof obj.hour === 'number' && Number.isInteger(obj.hour) && obj.hour >= 0 && obj.hour <= 23 ? obj.hour : 9
    const minute = typeof obj.minute === 'number' && Number.isInteger(obj.minute) && obj.minute >= 0 && obj.minute <= 59 ? obj.minute : 0
    if (type === 'hourly') return { cron: `${minute} * * * *` }
    if (type === 'daily') return { cron: `${minute} ${hour} * * *` }
    if (type === 'weekly') {
      const dow = typeof obj.dayOfWeek === 'number' && Number.isInteger(obj.dayOfWeek) && obj.dayOfWeek >= 0 && obj.dayOfWeek <= 7 ? obj.dayOfWeek % 7 : 1
      return { cron: `${minute} ${hour} * * ${dow}` }
    }
  }

  return { cron: '0 9 * * *', approximated: true, warning: say('say.imp.badSchedule') }
}

// --- defensive source reading helpers ----------------------------------------------------------------

type SqlRow = Record<string, unknown>

function parseJson<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function parseTimestamp(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
  if (typeof v === 'string') {
    const s = v.trim()
    if (!s) return fallback
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s)
      if (Number.isFinite(n)) return Math.trunc(n)
    }
    const ms = Date.parse(s)
    if (Number.isFinite(ms)) return ms
  }
  return fallback
}

function isSet(v: unknown): boolean {
  return v !== null && v !== undefined && v !== '' && v !== 0 && v !== false
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  return !!row
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  if (!hasTable(db, name)) return new Set()
  const rows = db.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function queryAll(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): SqlRow[] {
  return db.prepare(sql).all(...args) as SqlRow[]
}

/** Row by row, for the tables that hold hundreds of megabytes. */
function* eachRow(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): Generator<SqlRow> {
  yield* db.prepare(sql).iterate(...args) as Iterable<SqlRow>
}

function sha256Buf(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Reads a database of the source without leaving anything next to it. Even read-only, SQLite creates -shm and -wal files
 * beside a WAL database nobody has open: with no write-ahead log it is read as immutable, and a log without its index (a
 * copied folder) is read from a copy in `tmpRoot`. With the previous app open, its files are all there and are shared.
 */
export function readSource<T>(file: string, tmpRoot: string, read: (db: DatabaseSync) => T): T {
  const size = (suffix: string): number => fs.statSync(file + suffix, { throwIfNoEntry: false })?.size ?? 0
  const beside = (suffix: string): boolean => fs.existsSync(file + suffix)
  let target: string | URL = file
  let copy: string | null = null
  if (!beside('-shm') && !beside('-journal')) {
    if (size('-wal') > 0) {
      fs.mkdirSync(tmpRoot, { recursive: true })
      copy = fs.mkdtempSync(path.join(tmpRoot, 'read-'))
      target = path.join(copy, 'source.sqlite')
      fs.copyFileSync(file, target)
      fs.copyFileSync(`${file}-wal`, `${target}-wal`)
    } else if (!path.resolve(file).startsWith('\\\\')) { // SQLite takes no file URL to a network share
      target = new URL(`${pathToFileURL(file).href}?immutable=1`)
    }
  }
  try {
    const db = new DatabaseSync(target, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      return read(db)
    } finally {
      db.close()
    }
  } finally {
    if (copy) fs.rmSync(copy, { recursive: true, force: true })
  }
}

function vacuumCopy(srcPath: string, dstPath: string): void {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true })
  if (fs.existsSync(dstPath)) fs.rmSync(dstPath, { force: true })
  readSource(srcPath, path.dirname(dstPath), (db) => db.exec(`VACUUM INTO '${dstPath.replace(/'/g, "''")}'`))
}

/** Writes a file whole or not at all: an import killed halfway never leaves half a note for the next one to find. */
function writeWhole(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const part = `${file}.importing`
  fs.writeFileSync(part, data)
  fs.renameSync(part, file)
}

function findMemorySourcePath(sourceDir: string): string | null {
  const candidates = [
    path.join(sourceDir, 'brain', 'memory.sqlite'),
    path.join(sourceDir, 'brain', 'personal', 'memory.sqlite'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
  }
  return null
}

const importCopyDir = (dataDir: string): string => path.join(dataDir, 'import-tmp')

/** The import's copy holds every chat, so it lives in the data folder and a start removes what a killed import left. */
export function clearImportCopy(dataDir: string): void {
  try {
    fs.rmSync(importCopyDir(dataDir), { recursive: true, force: true })
    fs.rmSync(path.join(dataDir, 'import-look'), { recursive: true, force: true })
  } catch {
    // still open somewhere: the next start tries again
  }
}

/**
 * Opens source SQLite databases with { readOnly: true } and VACUUM INTO a temp directory
 * (consistent even with a WAL and a running app). Never writes to sourceDir.
 */
export function snapshot(sourceDir: string, tmpDir: string): ImportSnapshot {
  const resolvedSource = path.resolve(sourceDir)
  const resolvedTmp = path.resolve(tmpDir)
  fs.mkdirSync(resolvedTmp, { recursive: true })

  const srcState = path.join(resolvedSource, 'statev2.sqlite')
  let stateDbPath: string | null = null
  if (fs.existsSync(srcState) && fs.statSync(srcState).isFile()) {
    stateDbPath = path.join(resolvedTmp, 'statev2.sqlite')
    vacuumCopy(srcState, stateDbPath)
  }

  const srcMemory = findMemorySourcePath(resolvedSource)
  let memoryDbPath: string | null = null
  const warnings: string[] = []
  if (srcMemory) {
    try {
      memoryDbPath = path.join(resolvedTmp, 'memory.sqlite')
      vacuumCopy(srcMemory, memoryDbPath)
    } catch {
      memoryDbPath = null // the chats and notes still come
      warnings.push(say('say.imp.memoryUnread'))
    }
  }

  // Snapshot brain vault index SQLite databases (read-only) for pending agent proposals.
  const vaultIndexPaths: Record<string, string> = {}
  const personalIdx = path.join(resolvedSource, 'brain', 'personal', 'index.sqlite')
  if (fs.existsSync(personalIdx) && fs.statSync(personalIdx).isFile()) {
    const dst = path.join(resolvedTmp, 'vault-indexes', 'personal.sqlite')
    try {
      vacuumCopy(personalIdx, dst)
      vaultIndexPaths.personal = dst
    } catch {
      warnings.push(say('say.imp.proposalsUnread')) // the notes on disk are still imported
    }
  }
  const projectsBrainDir = path.join(resolvedSource, 'brain', 'projects')
  if (fs.existsSync(projectsBrainDir) && fs.statSync(projectsBrainDir).isDirectory()) {
    try {
      for (const e of fs.readdirSync(projectsBrainDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.isSymbolicLink()) continue
        const idx = path.join(projectsBrainDir, e.name, 'index.sqlite')
        if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
          const dst = path.join(resolvedTmp, 'vault-indexes', `project-${sha256Buf(e.name).slice(0, 16)}.sqlite`)
          try {
            vacuumCopy(idx, dst)
            vaultIndexPaths[e.name] = dst
          } catch {
            if (!warnings.includes(say('say.imp.proposalsUnread'))) warnings.push(say('say.imp.proposalsUnread'))
          }
        }
      }
    } catch {
      // ignore unreadable projects dir
    }
  }

  return {
    sourceDir: resolvedSource,
    tmpDir: resolvedTmp,
    stateDbPath,
    memoryDbPath,
    vaultIndexPaths,
    warnings,
    cleanup() {
      try {
        fs.rmSync(resolvedTmp, { recursive: true, force: true })
      } catch {
        // best-effort temp cleanup
      }
    },
  }
}

/** Read-only view of sourceDir with zero disk writes (used by GET /api/import/detect). */
function readOnlyView(sourceDir: string): ImportSnapshot {
  const resolvedSource = path.resolve(sourceDir)
  const srcState = path.join(resolvedSource, 'statev2.sqlite')
  const stateDbPath = fs.existsSync(srcState) && fs.statSync(srcState).isFile() ? srcState : null
  const memoryDbPath = findMemorySourcePath(resolvedSource)
  return {
    sourceDir: resolvedSource,
    tmpDir: '',
    stateDbPath,
    memoryDbPath,
    cleanup() {},
  }
}

interface SourceProject {
  projectId: string
  title: string
  workspaceRoot: string
  createdAt: unknown
  archivedAt: unknown
  pinnedAt: unknown
  defaultModelSelection: unknown
  defaultThreadEnvMode: string | null
  autoPull: boolean
  projectIcon: unknown
  scripts: unknown[]
}

interface SourcePrLink {
  threadId: string
  host: string
  repository: string
  number: number
  url: string
  linkedAt: unknown
  title: string | null
  state: string | null
  draft: boolean | null
  review: string | null
  checks: string | null
  headSha: string | null
  updatedAt: unknown
  syncedAt: unknown
}

interface SourceReviewGuide {
  host: string
  repository: string
  number: number
  guideJson: string
}

interface SourcePrViewed {
  host: string
  repository: string
  number: number
  path: string
}

interface SourceCheckpointFile {
  path: string
  status: 'A' | 'M' | 'D' | 'R' | 'T'
  added: number | null
  removed: number | null
}

interface SourceCheckpoint {
  checkpointId: string
  threadId: string
  runId: string | null
  status: string
  capturedAt: unknown
  /** Names of the previous app's Git references, not commits. */
  before: string | null
  after: string | null
  root: string | null
  files: number | null
  added: number | null
  removed: number | null
  fileRows: SourceCheckpointFile[]
}

interface SourceUsageRecord {
  providerTurnId: string
  threadId: string
  provider: string
  model: string | null
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  reasoning: number | null
  contextTokens: number | null
  costUsd: number | null
  at: unknown
}

interface SourcePeerEnvironment {
  environmentId: string
  label: string
  urls: string[]
  access: string
  linkedAt: string
}

interface SourceProviderInstance {
  instanceId: string
  driver: string
  provider: ProviderId
  displayName: string
  explicitDisplayName: string | null
  accentColor: string | null
  enabled: boolean
  homePath: string | null
  apiKey: string | null
  authMethod: string | null
  customModels: { id: string; name: string }[]
  isDefault: boolean
}

interface SourceProviderConfigData {
  instances: Map<string, SourceProviderInstance>
  weights: Map<string, number>
  modelPrefs: Map<string, { hidden: string[]; order: string[] }>
}

interface SourceThread {
  threadId: string
  projectId: string | null
  title: string
  defaultProvider: string
  providerInstanceId: string
  createdAt: unknown
  updatedAt: unknown
  archivedAt: unknown
  pinnedAt: unknown
  snoozedUntil: unknown
  snoozedAt: unknown
  settled: boolean /* production's settled_override = 'settled' */
  branch: string | null
  worktreePath: string | null
  model: string | null
  payload: Record<string, unknown>
}

/** Resolves a provider id or custom provider instance id (from settings.json) to our ProviderId. */
export function resolveProvider(raw: unknown, instances?: Map<string, SourceProviderInstance>): ProviderId | null {
  const direct = mapProvider(raw)
  if (direct) return direct
  if (typeof raw !== 'string' || !instances) return null
  const key = raw.trim().toLowerCase()
  if (!key) return null
  return instances.get(key)?.provider ?? null
}

/** Resolves a thread's provider, falling back from a deleted custom instance id to its driver or run history. */
function resolveThreadProvider(
  t: SourceThread,
  runs: readonly SourceRun[],
  instances: Map<string, SourceProviderInstance>,
): ProviderId | null {
  const fromInst = resolveProvider(t.providerInstanceId, instances)
  if (fromInst) return fromInst
  const fromDefault = resolveProvider(t.defaultProvider, instances)
  if (fromDefault) return fromDefault
  for (const r of runs) {
    const fromRun = resolveProvider(r.providerInstanceId, instances) ?? resolveProvider(r.provider, instances)
    if (fromRun) return fromRun
  }
  if (!t.providerInstanceId && !t.defaultProvider) return 'claude'
  return null
}

/** Resolves a routine's provider, falling back from a deleted custom instance id to its driver. */
function resolveRoutineProvider(rt: SourceRoutine, instances: Map<string, SourceProviderInstance>): ProviderId | null {
  return resolveProvider(rt.provider, instances) ?? resolveProvider(rt.fallbackProvider, instances)
}

/** Chats and routines of an AI this app does not know come with this one, and the report says so. */
const UNKNOWN_AI: ProviderId = 'claude'
const unknownAiWarning = (raw: string): string => say('say.imp.unknownAi', { name: raw, agent: PROVIDER_NAMES[UNKNOWN_AI] })

/** A subagent's or side chat's thread (production keeps them under the chat that spawned them): its parent thread id, or null. */
function subagentParentOf(t: SourceThread, subagentParents?: Map<string, string>): string | null {
  const lineage = t.payload.lineage
  if (lineage && typeof lineage === 'object') {
    const l = lineage as Record<string, unknown>
    if ((l.relationshipToParent === 'subagent' || l.sideChat === true) && typeof l.parentThreadId === 'string' && l.parentThreadId) {
      return l.parentThreadId
    }
  }
  const fromTable = subagentParents?.get(t.threadId)
  return fromTable && fromTable !== t.threadId ? fromTable : null
}

/** Whether a conversation's channel JSON already marks it as a worker sub-chat (`worker_of`). */
function hasWorkerOf(channel: string | null): boolean {
  const parsed = parseJson<Record<string, unknown>>(channel)
  return isObj(parsed) && typeof parsed.worker_of === 'string' && parsed.worker_of.length > 0
}

interface SourceAttachmentRef {
  id: string
  name: string
  mimeType: string
  sizeBytes?: number
  /** Where it is, for a file named in a text instead of attached. */
  file?: string
}

interface SourceMessage {
  messageId: string
  threadId: string
  runId: string | null
  role: string
  createdAt: unknown
  text: string
  attachments: SourceAttachmentRef[]
  /** Set when an agent or the app wrote it in the person's place. */
  origin?: { from: 'chat' | 'app' | 'routine'; threadId: string }
}

interface SourceRun {
  runId: string
  threadId: string
  ordinal: number
  provider: string
  providerInstanceId: string
  model: string | null
  status: string
  requestedAt: unknown
  completedAt: unknown
  userMessageId: string
}

interface SourceTurnItem {
  threadId: string
  runId: string
  ordinal: number
  type: string
  status: string
  startedAt: unknown
  completedAt: unknown
  payload: Record<string, unknown>
}

interface SourceRoutine {
  taskId: string
  title: string
  prompt: string
  enabled: boolean
  scheduleJson: unknown
  projectId: string | null
  provider: string
  fallbackProvider: string
  createdAt: unknown
  lastRunAt: unknown
  webhookToken: string | null
  /** A command decided whether it ran. Never brought: it would run by itself. */
  checked: boolean
}

interface SourceMemoryFact {
  text: string
  createdAt: unknown
  essential: boolean
  authorKind: 'user' | 'agent'
  /** Belongs to one bot there, not to the person. */
  bot: string | null
}

interface SourceVaultProposal {
  id: number
  path: string
  content: string
  baseHash: string | null
  agentId: string
  threadId: string | null
  createdAt: number
}

function normalizePrRepo(host: string, repository: string, url?: string): string {
  if (url) {
    const parsed = parsePullUrl(url)
    if (parsed) return parsed.repo
  }
  const cleanRepo = repository.trim().replace(/^\/+|\/+$/g, '')
  const cleanHost = host.trim().toLowerCase()
  if (!cleanHost || cleanHost === 'github.com' || cleanHost === 'www.github.com') return cleanRepo
  if (cleanRepo.toLowerCase().startsWith(`${cleanHost}/`)) return cleanRepo
  return `${cleanHost}/${cleanRepo}`
}

function mapPrState(raw: unknown): string | null {
  const s = asString(raw).trim().toLowerCase()
  if (s === 'open' || s === 'opened') return 'open'
  if (s === 'merged') return 'merged'
  if (s === 'closed') return 'closed'
  return null
}

function mapPrReview(raw: unknown): string | null {
  const s = asString(raw).trim().toLowerCase().replace(/_/g, '-')
  if (s === 'approved' || s === 'changes-requested' || s === 'review-required') return s
  return null
}

function mapPrChecks(raw: unknown): string | null {
  const s = asString(raw).trim().toLowerCase()
  if (s === 'passing' || s === 'success') return 'passing'
  if (s === 'failing' || s === 'failure' || s === 'error') return 'failing'
  if (s === 'pending') return 'pending'
  return null
}

function extractPrFromPayloadObj(threadId: string, raw: unknown, fallbackAt: unknown): SourcePrLink | null {
  if (!isObj(raw)) return null
  const url = asString(raw.url).trim()
  const number = typeof raw.number === 'number' && Number.isInteger(raw.number) && raw.number > 0 ? raw.number : 0
  const repository = asString(raw.repository).trim()
  if (!url || !number) return null
  const host = asString(raw.host).trim()
  const snap = isObj(raw.snapshot) ? raw.snapshot : null
  const watch = isObj(raw.watch) ? raw.watch : isObj(raw.endedWatch) ? raw.endedWatch : null
  return {
    threadId,
    host,
    repository,
    number,
    url,
    linkedAt: raw.linkedAt ?? fallbackAt,
    title: snap ? asString(snap.title).trim() || null : null,
    state: snap ? mapPrState(snap.state) : null,
    draft: snap && typeof snap.isDraft === 'boolean' ? snap.isDraft : null,
    review: snap ? mapPrReview(snap.reviewDecision) : null,
    checks: snap ? mapPrChecks(snap.checksState) : null,
    headSha: watch ? asString(watch.headSha).trim() || null : null,
    updatedAt: snap?.updatedAt ?? null,
    syncedAt: snap?.syncedAt ?? null,
  }
}

const NON_TOOL_TURN_ITEMS: ReadonlySet<string> = new Set([
  'user_message',
  'assistant_message',
  'checkpoint',
  'reasoning',
  'proposed_plan',
  'todo_list',
  'run_interrupt_request',
  'run_interrupt_result',
  'system_notice',
  'notification',
  'compaction',
  'handoff',
  'fork',
  'thread_created',
  'secret_request',
  'link_request',
])

const HANDOFF = 'handoff_summary'

function planText(payload: Record<string, unknown>): string {
  for (const v of [payload.markdown, payload.planMarkdown, payload.plan, payload.text, payload.content]) if (typeof v === 'string' && v.trim()) return v
  return ''
}

function mapCheckpointFileStatus(raw: unknown): 'A' | 'M' | 'D' | 'R' | 'T' {
  const s = asString(raw).trim().toLowerCase()
  if (s === 'a' || s === 'add' || s === 'added' || s === 'create' || s === 'created' || s === 'new') return 'A'
  if (s === 'd' || s === 'del' || s === 'delete' || s === 'deleted' || s === 'remove' || s === 'removed') return 'D'
  if (s === 'r' || s === 'rename' || s === 'renamed') return 'R'
  if (s === 't' || s === 'type' || s === 'typechange') return 'T'
  return 'M'
}

function parseTodoSteps(raw: unknown): TodoView[] {
  if (!Array.isArray(raw)) return []
  const out: TodoView[] = []
  for (const step of raw) {
    if (!isObj(step)) continue
    const text = asString(step.text).trim()
    if (!text) continue
    const st = asString(step.status).trim().toLowerCase()
    const state: TodoView['state'] = st === 'completed' || st === 'done' ? 'done' : st === 'running' || st === 'active' || st === 'in_progress' ? 'active' : 'pending'
    out.push({ text: text.slice(0, 500), state })
    if (out.length >= MAX.todos) break
  }
  return out
}

/** Tool steps the previous app kept without the run they belong to: one turn per chat holds them. */
const noRun = (threadId: string): string => `norun:${threadId}`

/** Who wrote a message that sits in the person's place; undefined when it was the person. */
function originOf(p: Record<string, unknown>): SourceMessage['origin'] {
  if (p.createdBy !== 'agent') return undefined
  const note = isObj(p.notification) && isObj(p.notification.source) ? p.notification.source : {}
  const done = isObj(p.delegatedCompletion) ? p.delegatedCompletion : {}
  const threadId = asString(p.senderThreadId ?? note.childThreadId ?? done.childThreadId)
  return { from: isSet(p.scheduledTaskId) ? 'routine' : asString(p.senderThreadId) ? 'chat' : 'app', threadId }
}

export type SourceState = ReturnType<typeof readStateDb>

/** The chats readStateDb would bring: those not deleted over there. */
export const sourceChats = (db: DatabaseSync): Set<string> => new Set(!hasTable(db, 'orchestration_v2_projection_threads') ? []
  : queryAll(db, 'SELECT * FROM orchestration_v2_projection_threads')
    .filter((r) => !isSet(r.deleted_at) && !isSet(parseJson<Record<string, unknown>>(r.payload_json)?.deletedAt)).map((r) => asString(r.thread_id).trim()))

/** Everything the import takes from the previous app's database; with `only`, just what belongs to that chat. */
export function readStateDb(src: string | DatabaseSync, only?: string): {
  projects: SourceProject[]
  deletedProjectIds: Set<string>
  threads: SourceThread[]
  subagentParents: Map<string, string>
  messagesByThread: Map<string, SourceMessage[]>
  runsByThread: Map<string, SourceRun[]>
  itemsByRun: Map<string, SourceTurnItem[]>
  todosByRun: Map<string, { threadId: string; todos: TodoView[] }>
  checkpointsByRun: Map<string, SourceCheckpoint>
  prsByThread: Map<string, SourcePrLink[]>
  reviewGuides: SourceReviewGuide[]
  prViewed: SourcePrViewed[]
  usageRecords: SourceUsageRecord[]
  peerEnvironments: SourcePeerEnvironment[]
  routines: SourceRoutine[]
  /** Messages that are neither the person's nor an agent's. */
  internalMessages: number
  titles: Map<string, string>
  /** Steps this app has no place for: counted, so the report can say it. */
  leftOut: { reasoning: number; notices: number }
} {
  const of = only === undefined ? '' : ' WHERE thread_id = ?'
  const args = only === undefined ? [] : [only]
  const titles = new Map<string, string>()
  const leftOut = { reasoning: 0, notices: 0 }
  const projects: SourceProject[] = []
  const deletedProjectIds = new Set<string>()
  const threads: SourceThread[] = []
  const subagentParents = new Map<string, string>()
  const messagesByThread = new Map<string, SourceMessage[]>()
  const runsByThread = new Map<string, SourceRun[]>()
  const itemsByRun = new Map<string, SourceTurnItem[]>()
  const todosByRun = new Map<string, { threadId: string; todos: TodoView[] }>()
  const checkpointsByRun = new Map<string, SourceCheckpoint>()
  const prsByThread = new Map<string, SourcePrLink[]>()
  const reviewGuides: SourceReviewGuide[] = []
  const prViewed: SourcePrViewed[] = []
  const usageRecords: SourceUsageRecord[] = []
  const peerEnvironments: SourcePeerEnvironment[] = []
  const routines: SourceRoutine[] = []
  let internalMessages = 0
  const proposedPlans: { threadId: string; runId: string; text: string; at: unknown }[] = []

  const addPrLink = (pr: SourcePrLink): void => {
    const list = prsByThread.get(pr.threadId)
    if (list) {
      if (!list.some((x) => x.url === pr.url)) list.push(pr)
    } else {
      prsByThread.set(pr.threadId, [pr])
    }
  }

  const db = typeof src === 'string' ? new DatabaseSync(src, { readOnly: true }) : src
  try {
    db.exec('PRAGMA busy_timeout = 5000')

    if (hasTable(db, 'projection_projects')) {
      const cols = tableColumns(db, 'projection_projects')
      const rows = queryAll(db, 'SELECT * FROM projection_projects ORDER BY rowid')
      for (const r of rows) {
        const projectId = asString(r.project_id).trim()
        if (!projectId) continue
        if (cols.has('deleted_at') && isSet(r.deleted_at)) {
          deletedProjectIds.add(projectId)
          continue
        }
        const scriptsRaw = cols.has('scripts_json') ? parseJson<unknown[]>(r.scripts_json) : null
        projects.push({
          projectId,
          title: asString(r.title).trim(),
          workspaceRoot: asString(r.workspace_root).trim(),
          createdAt: r.created_at,
          archivedAt: cols.has('archived_at') ? r.archived_at : null,
          pinnedAt: cols.has('pinned_at') ? r.pinned_at : null,
          defaultModelSelection: cols.has('default_model_selection_json') ? parseJson(r.default_model_selection_json) : null,
          defaultThreadEnvMode: cols.has('default_thread_env_mode') ? asString(r.default_thread_env_mode).trim() || null : null,
          autoPull: cols.has('auto_pull') && isSet(r.auto_pull),
          projectIcon: cols.has('project_icon_json') ? parseJson(r.project_icon_json) : null,
          scripts: Array.isArray(scriptsRaw) ? scriptsRaw : [],
        })
      }
    }

    const activeThreadIds = new Set<string>()
    if (hasTable(db, 'orchestration_v2_projection_threads')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_threads')
      const rows = queryAll(db, `SELECT * FROM orchestration_v2_projection_threads${of} ORDER BY rowid`, ...args)
      for (const r of rows) {
        const threadId = asString(r.thread_id).trim()
        if (!threadId) continue
        if (cols.has('deleted_at') && isSet(r.deleted_at)) continue
        const rawProj = asString(r.project_id).trim()
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        if (isSet(payload.deletedAt)) continue
        activeThreadIds.add(threadId)
        const modelSel = isObj(payload.modelSelection) ? payload.modelSelection : null
        const model = asString(modelSel?.model ?? payload.model).trim() || null
        const providerInstanceId =
          (cols.has('provider_instance_id') ? asString(r.provider_instance_id).trim() : '') ||
          asString(payload.providerInstanceId).trim() ||
          asString(modelSel?.instanceId).trim()
        const branch = asString(payload.branch).trim() || null
        const worktreePath = asString(payload.worktreePath).trim() || null
        const pinnedAt = (cols.has('pinned_at') && isSet(r.pinned_at) ? r.pinned_at : null) ?? (isSet(payload.pinnedAt) ? payload.pinnedAt : null)
        const snoozedUntil = (cols.has('snoozed_until') && isSet(r.snoozed_until) ? r.snoozed_until : null) ?? (isSet(payload.snoozedUntil) ? payload.snoozedUntil : null)
        const snoozedAt = (cols.has('snoozed_at') && isSet(r.snoozed_at) ? r.snoozed_at : null) ?? (isSet(payload.snoozedAt) ? payload.snoozedAt : null)
        const archivedAt = (cols.has('archived_at') && isSet(r.archived_at) ? r.archived_at : null) ?? (isSet(payload.archivedAt) ? payload.archivedAt : null)
        const settled = (cols.has('settled_override') ? asString(r.settled_override).trim() : '') === 'settled' || payload.settledOverride === 'settled'

        threads.push({
          threadId,
          projectId: rawProj && !deletedProjectIds.has(rawProj) ? rawProj : null,
          title: asString(r.title).trim(),
          defaultProvider: asString(cols.has('default_provider') ? r.default_provider : '').trim(),
          providerInstanceId,
          createdAt: r.created_at,
          updatedAt: cols.has('updated_at') ? r.updated_at : r.created_at,
          archivedAt,
          pinnedAt,
          snoozedUntil,
          snoozedAt,
          settled,
          branch,
          worktreePath,
          model,
          payload,
        })

        // Extract PR links embedded in thread payload_json.
        const fallbackAt = cols.has('updated_at') ? r.updated_at : r.created_at
        if (Array.isArray(payload.pullRequests)) {
          for (const rawPr of payload.pullRequests) {
            if (isObj(rawPr) && rawPr.source === 'stack-dismissed') continue
            const pr = extractPrFromPayloadObj(threadId, rawPr, fallbackAt)
            if (pr) addPrLink(pr)
          }
        }
        for (const single of [payload.linkedPullRequest, payload.branchPullRequest]) {
          const pr = extractPrFromPayloadObj(threadId, single, fallbackAt)
          if (pr) addPrLink(pr)
        }
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_threads')) {
      for (const r of queryAll(db, 'SELECT thread_id, title FROM orchestration_v2_projection_threads')) titles.set(asString(r.thread_id).trim(), asString(r.title).trim())
    }

    if (hasTable(db, 'orchestration_v2_projection_subagents')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_subagents')
      if (cols.has('thread_id') && cols.has('child_thread_id')) {
        const rows = queryAll(db, 'SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL')
        for (const r of rows) {
          const parentId = asString(r.thread_id).trim()
          const childId = asString(r.child_thread_id).trim()
          if (parentId && childId && parentId !== childId && activeThreadIds.has(parentId) && activeThreadIds.has(childId)) {
            subagentParents.set(childId, parentId)
          }
        }
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_messages')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_messages')
      const orderCol = cols.has('created_at') ? 'created_at, rowid' : 'rowid'
      const rows = eachRow(db, `SELECT * FROM orchestration_v2_projection_messages${of} ORDER BY ${orderCol}`, ...args)
      for (const r of rows) {
        const threadId = asString(r.thread_id).trim()
        const messageId = asString(r.message_id).trim()
        if (!threadId || !messageId || !activeThreadIds.has(threadId)) continue
        const role = asString(r.role).trim().toLowerCase()
        if (role !== 'user' && role !== 'assistant') {
          internalMessages++
          continue
        }
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        const text = typeof payload.text === 'string' ? payload.text : asString(r.text)
        const rawAtts = Array.isArray(payload.attachments) ? payload.attachments : []
        const attachments: SourceAttachmentRef[] = []
        for (const a of rawAtts) {
          if (!isObj(a)) continue
          const id = asString(a.id).trim()
          if (!id) continue
          attachments.push({
            id,
            name: asString(a.name).trim(),
            mimeType: asString(a.mimeType).trim(),
            ...(typeof a.sizeBytes === 'number' ? { sizeBytes: a.sizeBytes } : {}),
          })
        }
        const runId = cols.has('run_id') ? asString(r.run_id).trim() || null : null
        const list = messagesByThread.get(threadId)
        const msg: SourceMessage = {
          messageId,
          threadId,
          runId,
          role,
          createdAt: r.created_at,
          text,
          attachments,
          ...(role === 'user' && originOf(payload) && { origin: originOf(payload)! }),
        }
        if (list) list.push(msg)
        else messagesByThread.set(threadId, [msg])
      }
      for (const list of messagesByThread.values()) {
        list.sort((a, b) => parseTimestamp(a.createdAt, 0) - parseTimestamp(b.createdAt, 0))
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_runs')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_runs')
      const orderCol = cols.has('ordinal') ? 'ordinal, rowid' : 'rowid'
      const rows = queryAll(db, `SELECT * FROM orchestration_v2_projection_runs${of} ORDER BY ${orderCol}`, ...args)
      for (const r of rows) {
        const threadId = asString(r.thread_id).trim()
        const runId = asString(r.run_id).trim()
        if (!threadId || !runId || !activeThreadIds.has(threadId)) continue
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        const modelSel = isObj(payload.modelSelection) ? payload.modelSelection : null
        const runRow: SourceRun = {
          runId,
          threadId,
          ordinal: typeof r.ordinal === 'number' ? r.ordinal : 0,
          provider: asString(cols.has('provider') ? r.provider : '').trim(),
          providerInstanceId:
            (cols.has('provider_instance_id') ? asString(r.provider_instance_id).trim() : '') ||
            asString(payload.providerInstanceId).trim() ||
            asString(modelSel?.instanceId).trim(),
          model: asString(modelSel?.model ?? payload.model).trim() || null,
          status: asString(cols.has('status') ? r.status : '').trim().toLowerCase(),
          requestedAt: cols.has('requested_at') ? r.requested_at : null,
          completedAt: cols.has('completed_at') ? r.completed_at : null,
          userMessageId: asString(payload.userMessageId ?? r.user_message_id).trim(),
        }
        const list = runsByThread.get(threadId)
        if (list) list.push(runRow)
        else runsByThread.set(threadId, [runRow])
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_plans')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_plans')
      const rows = queryAll(db, `SELECT * FROM orchestration_v2_projection_plans${of} ORDER BY rowid`, ...args)
      for (const r of rows) {
        const threadId = asString(r.thread_id).trim()
        const runId = cols.has('run_id') ? asString(r.run_id).trim() : ''
        if (!threadId || !runId || !activeThreadIds.has(threadId)) continue
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        if (asString(r.kind).trim().toLowerCase() !== 'todo_list') {
          proposedPlans.push({ threadId, runId, text: planText(payload), at: r.created_at ?? r.updated_at })
          continue
        }
        const todos = parseTodoSteps(payload.steps)
        if (todos.length > 0) todosByRun.set(runId, { threadId, todos })
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_turn_items')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_turn_items')
      const orderCol = cols.has('ordinal') ? 'ordinal, rowid' : 'rowid'
      const rows = eachRow(db, `SELECT * FROM orchestration_v2_projection_turn_items${of} ORDER BY ${orderCol}`, ...args)
      for (const r of rows) {
        const threadId = asString(r.thread_id).trim()
        const ownRun = asString(r.run_id).trim()
        if (!threadId || !activeThreadIds.has(threadId)) continue
        const type = asString(r.type).trim()
        const lowerType = type.toLowerCase()
        if (lowerType === 'reasoning') leftOut.reasoning++
        else if (lowerType === 'notification' || lowerType === 'system_notice' || lowerType === 'compaction') leftOut.notices++
        if (!ownRun && NON_TOOL_TURN_ITEMS.has(lowerType)) continue
        const runId = ownRun || noRun(threadId)
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        if (lowerType === 'todo_list') {
          const todos = parseTodoSteps(payload.steps)
          if (todos.length > 0) todosByRun.set(runId, { threadId, todos })
          continue
        }
        if (lowerType === 'proposed_plan') proposedPlans.push({ threadId, runId, text: planText(payload), at: r.completed_at ?? r.created_at ?? r.updated_at })
        if (NON_TOOL_TURN_ITEMS.has(lowerType)) continue
        const item: SourceTurnItem = {
          threadId,
          runId,
          ordinal: typeof r.ordinal === 'number' ? r.ordinal : 0,
          type,
          status: asString(cols.has('status') ? r.status : '').trim().toLowerCase(),
          startedAt: payload.startedAt ?? r.started_at,
          completedAt: payload.completedAt ?? r.completed_at,
          payload,
        }
        const list = itemsByRun.get(runId)
        if (list) list.push(item)
        else itemsByRun.set(runId, [item])
      }
    }

    // A step's id here holds its place in the run, so whatever is not one of the run's own steps goes after them.
    if (hasTable(db, 'orchestration_v2_projection_context_handoffs')) {
      for (const r of queryAll(db, `SELECT * FROM orchestration_v2_projection_context_handoffs${of} ORDER BY rowid`, ...args)) {
        const p = parseJson<Record<string, unknown>>(r.payload_json) ?? {}
        const threadId = asString(r.thread_id ?? p.threadId).trim()
        const runId = asString(p.targetRunId ?? r.target_run_id).trim()
        const text = asString(p.summaryText)
        if (!text.trim() || !runId || !activeThreadIds.has(threadId)) continue
        const at = p.createdAt ?? r.created_at ?? r.updated_at
        const item: SourceTurnItem = { threadId, runId, ordinal: -1, type: HANDOFF, status: 'completed', startedAt: at, completedAt: at, payload: { output: text } }
        itemsByRun.set(runId, [...(itemsByRun.get(runId) ?? []), item])
      }
    }

    // A plan the agent proposed is kept apart from its messages there; here it is one more message, unless already said.
    for (const p of proposedPlans) {
      const list = messagesByThread.get(p.threadId) ?? []
      if (!p.text || list.some((m) => m.text.includes(p.text))) continue
      const ended = runsByThread.get(p.threadId)?.find((r) => r.runId === p.runId)?.completedAt
      const at = isSet(p.at) ? p.at : ended ?? list.at(-1)?.createdAt
      list.push({ messageId: `plan:${p.runId}:${sha256Buf(p.text).slice(0, 16)}`, threadId: p.threadId, runId: null, role: 'assistant', createdAt: at, text: p.text, attachments: [] })
      list.sort((a, b) => parseTimestamp(a.createdAt, 0) - parseTimestamp(b.createdAt, 0))
      messagesByThread.set(p.threadId, list)
    }

    const scopeCwdById = new Map<string, string>()
    if (hasTable(db, 'orchestration_v2_projection_checkpoint_scopes')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_checkpoint_scopes')
      const rows = queryAll(db, 'SELECT * FROM orchestration_v2_projection_checkpoint_scopes ORDER BY rowid')
      for (const r of rows) {
        const scopeId = asString(r.scope_id).trim()
        if (!scopeId) continue
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        const cwd = asString(payload.cwd).trim()
        if (cwd) scopeCwdById.set(scopeId, cwd)
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_checkpoints')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_checkpoints')
      const rows = queryAll(db, `SELECT * FROM orchestration_v2_projection_checkpoints${of} ORDER BY rowid`, ...args)
      // One snapshot per run there, taken when it ended: what the folder was before is the one before it in the same place.
      const place = (scope: string, n: number): string => `${scope}\n${n}`
      const refAt = new Map<string, string>()
      for (const r of rows) {
        const p = parseJson<Record<string, unknown>>(r.payload_json) ?? {}
        if (asString(r.status) === 'ready' && typeof p.ordinalWithinScope === 'number' && asString(p.ref)) refAt.set(place(asString(r.scope_id).trim(), p.ordinalWithinScope), asString(p.ref).trim())
      }
      for (const r of rows) {
        const checkpointId = asString(r.checkpoint_id).trim()
        const threadId = asString(r.thread_id).trim()
        const runId = cols.has('run_id') ? asString(r.run_id).trim() || null : null
        const scopeId = cols.has('scope_id') ? asString(r.scope_id).trim() : ''
        if (!checkpointId || !threadId || !runId || !activeThreadIds.has(threadId)) continue
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        const n = typeof payload.ordinalWithinScope === 'number' ? payload.ordinalWithinScope : NaN
        const before = refAt.get(place(scopeId, n - 1)) ?? null
        const after = refAt.get(place(scopeId, n)) ?? null
        const filesArr = Array.isArray(payload.files) ? payload.files : null
        const fileRows: SourceCheckpointFile[] = []
        let sumAdd = 0
        let sumDel = 0
        let hasFileStats = false
        if (filesArr) {
          for (const f of filesArr) {
            if (!isObj(f)) continue
            const fp = asString(f.path).trim().replace(/\\/g, '/')
            if (!fp) continue
            const a = typeof f.additions === 'number' && Number.isFinite(f.additions) ? Math.trunc(f.additions) : null
            const d = typeof f.deletions === 'number' && Number.isFinite(f.deletions) ? Math.trunc(f.deletions) : null
            if (a !== null) {
              sumAdd += a
              hasFileStats = true
            }
            if (d !== null) {
              sumDel += d
              hasFileStats = true
            }
            fileRows.push({ path: fp, status: mapCheckpointFileStatus(f.kind ?? f.status), added: a, removed: d })
          }
        }
        const filesTotal = isObj(payload.filesTotal) ? payload.filesTotal : null
        const files =
          typeof filesTotal?.count === 'number' && Number.isFinite(filesTotal.count)
            ? Math.trunc(filesTotal.count)
            : typeof payload.files === 'number' && Number.isFinite(payload.files)
              ? Math.trunc(payload.files)
              : filesArr
                ? filesArr.length
                : null
        const added =
          typeof payload.added === 'number' && Number.isFinite(payload.added)
            ? Math.trunc(payload.added)
            : typeof filesTotal?.additions === 'number' && Number.isFinite(filesTotal.additions)
              ? Math.trunc(filesTotal.additions)
              : hasFileStats
                ? sumAdd
                : null
        const removed =
          typeof payload.removed === 'number' && Number.isFinite(payload.removed)
            ? Math.trunc(payload.removed)
            : typeof filesTotal?.deletions === 'number' && Number.isFinite(filesTotal.deletions)
              ? Math.trunc(filesTotal.deletions)
              : hasFileStats
                ? sumDel
                : null
        checkpointsByRun.set(runId, {
          checkpointId,
          threadId,
          runId,
          status: asString(cols.has('status') ? r.status : '').trim().toLowerCase(),
          capturedAt: cols.has('captured_at') ? r.captured_at : null,
          before,
          after,
          root: asString(payload.root ?? payload.workspaceRoot).trim() || (scopeId ? (scopeCwdById.get(scopeId) ?? null) : null),
          files,
          added,
          removed,
          fileRows,
        })
      }
    }

    if (hasTable(db, 'projection_thread_pull_requests')) {
      const cols = tableColumns(db, 'projection_thread_pull_requests')
      const rows = queryAll(db, `SELECT * FROM projection_thread_pull_requests${of} ORDER BY rowid`, ...args)
      for (const r of rows) {
        const threadId = asString(r.thread_id).trim()
        if (!threadId || !activeThreadIds.has(threadId)) continue
        if (cols.has('source') && asString(r.source).trim() === 'stack-dismissed') continue
        const url = asString(r.url).trim()
        const number = typeof r.number === 'number' && Number.isInteger(r.number) && r.number > 0 ? r.number : 0
        if (!url || !number) continue
        const snap = parseJson<Record<string, unknown>>(cols.has('snapshot_json') ? r.snapshot_json : null)
        addPrLink({
          threadId,
          host: asString(cols.has('host') ? r.host : '').trim(),
          repository: asString(cols.has('repository') ? r.repository : '').trim(),
          number,
          url,
          linkedAt: cols.has('linked_at') ? r.linked_at : null,
          title: snap ? asString(snap.title).trim() || null : null,
          state: snap ? mapPrState(snap.state) : null,
          draft: snap && typeof snap.isDraft === 'boolean' ? snap.isDraft : null,
          review: snap ? mapPrReview(snap.reviewDecision) : null,
          checks: snap ? mapPrChecks(snap.checksState) : null,
          headSha: null,
          updatedAt: snap?.updatedAt ?? null,
          syncedAt: snap?.syncedAt ?? null,
        })
      }
    }

    // Production declares both pull_request_review_guides and pull_request_files_viewed as WITHOUT ROWID,
    // so never ORDER BY rowid on these tables.
    if (hasTable(db, 'pull_request_review_guides')) {
      const rows = queryAll(db, 'SELECT * FROM pull_request_review_guides ORDER BY host, repository, number')
      for (const r of rows) {
        const repository = asString(r.repository).trim()
        const number = typeof r.number === 'number' && Number.isInteger(r.number) && r.number > 0 ? r.number : 0
        const guideJson = asString(r.guide_json).trim()
        if (!repository || !number || !guideJson || !parseJson(guideJson)) continue
        reviewGuides.push({
          host: asString(r.host).trim(),
          repository,
          number,
          guideJson,
        })
      }
    }

    if (hasTable(db, 'pull_request_files_viewed')) {
      const rows = queryAll(db, 'SELECT * FROM pull_request_files_viewed ORDER BY host, repository, number, path')
      for (const r of rows) {
        const repository = asString(r.repository).trim()
        const number = typeof r.number === 'number' && Number.isInteger(r.number) && r.number > 0 ? r.number : 0
        const filePath = asString(r.path).trim()
        if (!repository || !number || !filePath) continue
        prViewed.push({
          host: asString(r.host).trim(),
          repository,
          number,
          path: filePath,
        })
      }
    }

    if (hasTable(db, 'orchestration_v2_projection_provider_turns')) {
      const cols = tableColumns(db, 'orchestration_v2_projection_provider_turns')
      const rows = queryAll(db, `SELECT * FROM orchestration_v2_projection_provider_turns${of} ORDER BY rowid`, ...args)
      for (const r of rows) {
        const providerTurnId = asString(r.provider_turn_id).trim()
        const threadId = asString(r.thread_id).trim()
        if (!providerTurnId || !threadId) continue // a deleted chat's usage was still spent
        const payload = parseJson<Record<string, unknown>>(cols.has('payload_json') ? r.payload_json : null) ?? {}
        const turnTu = isObj(payload.turnTokenUsage) ? payload.turnTokenUsage : null
        const ctxTu = isObj(payload.tokenUsage) ? payload.tokenUsage : isObj(payload.usage) ? payload.usage : null
        const tu = turnTu ?? ctxTu
        if (!tu) continue
        const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null)
        const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
        const output = intOrNull(turnTu?.outputTokens ?? ctxTu?.outputTokens ?? ctxTu?.output)
        const cacheRead = intOrNull(turnTu?.cachedInputTokens ?? ctxTu?.cachedInputTokens ?? ctxTu?.cacheRead)
        const cacheWrite = intOrNull(turnTu?.cacheCreationTokens ?? ctxTu?.cacheCreationTokens ?? ctxTu?.cacheWrite)
        const input = inputWithoutCache(intOrNull(turnTu?.inputTokens ?? ctxTu?.inputTokens ?? ctxTu?.input), cacheRead, cacheWrite)
        const reasoning = intOrNull(turnTu?.reasoningTokens ?? ctxTu?.reasoningOutputTokens ?? ctxTu?.reasoning)
        const contextTokens = intOrNull(ctxTu?.usedTokens ?? ctxTu?.contextTokens)
        const costUsd = numOrNull(ctxTu?.costUsd ?? turnTu?.costUsd)
        if (input === null && output === null && contextTokens === null && costUsd === null) continue
        const nativeRef = isObj(payload.nativeTurnRef) ? payload.nativeTurnRef : null
        const turnModels = Array.isArray(turnTu?.models) ? turnTu.models.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
        usageRecords.push({
          providerTurnId,
          threadId,
          provider: asString(nativeRef?.driver ?? payload.driver ?? payload.provider ?? '').trim(),
          model: asString(payload.model ?? turnModels[0] ?? ctxTu?.model).trim() || null,
          input,
          output,
          cacheRead,
          cacheWrite,
          reasoning,
          contextTokens,
          costUsd,
          at: (cols.has('completed_at') && isSet(r.completed_at) ? r.completed_at : null) ?? (cols.has('started_at') ? r.started_at : null) ?? ctxTu?.updatedAt ?? null,
        })
      }
    }

    if (hasTable(db, 'peer_environment_links')) {
      const rows = queryAll(db, 'SELECT * FROM peer_environment_links ORDER BY rowid')
      for (const r of rows) {
        const environmentId = asString(r.environment_id).trim()
        if (!environmentId) continue
        const urlsRaw = parseJson<unknown[]>(r.urls_json)
        const urls = Array.isArray(urlsRaw) ? urlsRaw.filter((u): u is string => typeof u === 'string' && u.trim().length > 0) : []
        peerEnvironments.push({
          environmentId,
          label: asString(r.label).trim() || environmentId,
          urls,
          access: asString(r.access).trim() || 'read',
          linkedAt: asString(r.linked_at).trim(),
        })
      }
    }

    if (hasTable(db, 'scheduled_tasks')) {
      const cols = tableColumns(db, 'scheduled_tasks')
      const rows = queryAll(db, 'SELECT * FROM scheduled_tasks ORDER BY rowid')
      for (const r of rows) {
        const taskId = asString(r.task_id).trim()
        if (!taskId) continue
        if (cols.has('deleted_at') && isSet(r.deleted_at)) continue
        const rawProj = cols.has('project_id') ? asString(r.project_id).trim() : ''
        const modelSel = cols.has('model_selection_json') ? parseJson<Record<string, unknown>>(r.model_selection_json) : null
        const provider =
          (cols.has('provider') ? asString(r.provider).trim() : '') ||
          (cols.has('default_provider') ? asString(r.default_provider).trim() : '') ||
          (cols.has('agent_provider') ? asString(r.agent_provider).trim() : '') ||
          asString(modelSel?.instanceId ?? modelSel?.provider).trim()
        const fallbackProvider = asString(modelSel?.provider).trim()
        const enabledRaw = cols.has('enabled') ? r.enabled : 1
        const enabled = enabledRaw === true || enabledRaw === 1 || enabledRaw === '1' || enabledRaw === 'true'
        routines.push({
          taskId,
          title: asString(r.title).trim(),
          prompt: asString(r.prompt).trim(),
          enabled,
          scheduleJson: cols.has('schedule_json') ? r.schedule_json : cols.has('schedule') ? r.schedule : null,
          projectId: rawProj && !deletedProjectIds.has(rawProj) ? rawProj : null,
          provider,
          fallbackProvider,
          createdAt: cols.has('created_at') ? r.created_at : null,
          lastRunAt: cols.has('last_run_at') ? r.last_run_at : null,
          webhookToken: cols.has('webhook_token') ? asString(r.webhook_token).trim() || null : null,
          checked: cols.has('gate_script') && !!asString(r.gate_script).trim(),
        })
      }
    }
  } finally {
    if (typeof src === 'string') db.close()
  }

  return {
    titles,
    leftOut,
    projects,
    deletedProjectIds,
    threads,
    subagentParents,
    messagesByThread,
    runsByThread,
    itemsByRun,
    todosByRun,
    checkpointsByRun,
    prsByThread,
    reviewGuides,
    prViewed,
    usageRecords,
    peerEnvironments,
    routines,
    internalMessages,
  }
}

/** Inspects a vacuum-copied production vault index.sqlite read-only and returns pending proposals. */
function readVaultProposals(dbPath: string): SourceVaultProposal[] {
  const out: SourceVaultProposal[] = []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    if (!hasTable(db, 'proposals')) return out
    const cols = tableColumns(db, 'proposals')
    if (!cols.has('path') || !cols.has('content') || !cols.has('status')) return out
    const rows = queryAll(db, "SELECT * FROM proposals WHERE status = 'pending' ORDER BY id")
    for (const r of rows) {
      const id = typeof r.id === 'number' && Number.isInteger(r.id) ? r.id : 0
      const relPath = asString(r.path).trim()
      const content = typeof r.content === 'string' ? r.content : ''
      if (!id || !relPath || !content) continue
      out.push({
        id,
        path: relPath,
        content,
        baseHash: cols.has('base_hash') ? asString(r.base_hash).trim() || null : null,
        agentId: cols.has('agent_id') ? asString(r.agent_id).trim() || 'import' : 'import',
        threadId: cols.has('thread_id') ? asString(r.thread_id).trim() || null : null,
        createdAt: parseTimestamp(cols.has('created_at') ? r.created_at : null, Date.now()),
      })
    }
  } finally {
    db.close()
  }
  return out
}

/** Inspects brain/memory.sqlite defensively and returns its facts. */
function readMemoryDb(dbPath: string, tmpRoot: string): SourceMemoryFact[] {
  return readSource(dbPath, tmpRoot, (db) => {
    const facts: SourceMemoryFact[] = []
    let tableName: string | null = hasTable(db, 'facts') ? 'facts' : null
    if (!tableName) {
      const tables = queryAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      for (const t of tables) {
        const n = asString(t.name)
        if (!n) continue
        const cols = tableColumns(db, n)
        if (cols.has('text') || cols.has('content') || cols.has('fact')) {
          tableName = n
          break
        }
      }
    }
    if (!tableName) return facts
    const cols = tableColumns(db, tableName)
    const textCol = cols.has('text') ? 'text' : cols.has('content') ? 'content' : cols.has('fact') ? 'fact' : null
    if (!textCol) return facts
    const order = cols.has('id') ? ' ORDER BY id' : ''
    const rows = queryAll(db, `SELECT * FROM "${tableName.replace(/"/g, '""')}"${order}`)
    for (const r of rows) {
      const text = asString(r[textCol]).trim()
      if (!text) continue
      const essential =
        (cols.has('essential') && isSet(r.essential)) ||
        (cols.has('pinned') && isSet(r.pinned))
      const rawAuthor = cols.has('author_kind') ? asString(r.author_kind).trim().toLowerCase() : ''
      facts.push({
        text,
        createdAt: cols.has('created_at') ? r.created_at : null,
        essential,
        authorKind: rawAuthor === 'agent' ? 'agent' : 'user',
        bot: cols.has('agent_id') && isSet(r.agent_id) ? String(r.agent_id) : null,
      })
    }
    return facts
  })
}

/** Walks a notes directory read-only and returns relative POSIX paths of all .md files. */
function walkMarkdown(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return []
  const out: string[] = []
  const visit = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) visit(full, `${prefix}${e.name}/`)
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(`${prefix}${e.name}`)
    }
  }
  visit(rootDir, '')
  return out
}

const isKanbanRel = (rel: string): boolean => /^kanban\//i.test(rel)

/** Indexes <sourceDir>/attachments/ read-only so attachment IDs resolve in O(1). */
export function indexSourceAttachments(sourceDir: string): Map<string, string> {
  const index = new Map<string, string>()
  const dir = path.join(sourceDir, 'attachments')
  if (!fs.existsSync(dir)) return index
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return index
  }
  for (const e of entries) {
    if (!e.isFile() || e.isSymbolicLink()) continue
    const full = path.join(dir, e.name)
    index.set(e.name, full)
    const ext = path.extname(e.name)
    if (ext) {
      const stem = e.name.slice(0, -ext.length)
      if (!index.has(stem)) index.set(stem, full)
    }
  }
  return index
}

/** Every other file kept among the notes (images, PDFs...), as relative POSIX paths. */
function walkNoteFiles(notesDir: string): string[] {
  const out: string[] = []
  const visit = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue
      if (e.isDirectory()) visit(path.join(dir, e.name), `${prefix}${e.name}/`)
      else if (e.isFile() && !e.name.toLowerCase().endsWith('.md')) out.push(`${prefix}${e.name}`)
    }
  }
  visit(notesDir, '')
  return out
}

function readRawJsonFile(file: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return null
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isObj(parsed) ? parsed : null
  } catch {
    return null
  }
}

const SOURCE_SECRET_REDACTED = '\u2022\u2022\u2022\u2022\u2022\u2022'

/** Reads a provider config secret stored in production's `<sourceDir>/secrets/provider-config-<id>-<driver>-<field>.bin`. */
function readSourceProviderSecret(sourceDir: string, instanceId: string, driver: string, field: string): string | null {
  const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
  const file = path.join(sourceDir, 'secrets', `provider-config-${enc(instanceId)}-${enc(driver)}-${enc(field)}.bin`)
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return null
    const val = fs.readFileSync(file, 'utf8').trim()
    return val && val !== SOURCE_SECRET_REDACTED ? val : null
  } catch {
    return null
  }
}

/** Recursively copies files from `srcDir` to `destDir` without modifying `srcDir`, skipping symlinks and `tmp` dirs; how many files failed. */
function copyDirSafe(srcDir: string, destDir: string): number {
  if (!fs.statSync(srcDir, { throwIfNoEntry: false })?.isDirectory()) return 0
  let failed = 0
  const visit = (src: string, dst: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(src, { withFileTypes: true })
    } catch {
      return
    }
    fs.mkdirSync(dst, { recursive: true, mode: 0o700 })
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      if (e.isDirectory() && e.name.toLowerCase() === 'tmp') continue
      const s = path.join(src, e.name)
      const d = path.join(dst, e.name)
      if (e.isDirectory()) {
        visit(s, d)
      } else if (e.isFile()) {
        if (fs.existsSync(d)) continue
        try {
          fs.copyFileSync(s, `${d}.importing`)
          fs.renameSync(`${d}.importing`, d)
        } catch {
          failed++
        }
      }
    }
  }
  visit(srcDir, destDir)
  return failed
}

/** Merges imported provider API keys into `<dataDir>/keys.json` using our encrypted `secretFile` store (never plain when keyed). */
function sealImportedKeys(dataDir: string, updates: Readonly<Record<string, string>>): void {
  const entries = Object.entries(updates).filter(([, v]) => v.trim().length > 0)
  if (entries.length === 0) return
  const keysFile = path.join(dataDir, 'keys.json')
  const parsed: unknown = JSON.parse(readSecretFile(keysFile) ?? '{}')
  const existing: Record<string, string> = isObj(parsed) ? { ...(parsed as Record<string, string>) } : {}
  let changed = false
  for (const [k, v] of entries) {
    if (v.length >= 6) knownSecrets.add(v)
    if (!existing[k]) {
      existing[k] = v
      changed = true
    }
  }
  if (!changed) return
  writeSecretFile(keysFile, JSON.stringify(existing))
}

/** Reads providerInstances, loadBalancingWeights and providerModelPreferences from source settings.json. */
export function readSourceProviderConfig(sourceDir: string): SourceProviderConfigData {
  const instances = new Map<string, SourceProviderInstance>()
  const weights = new Map<string, number>()
  const modelPrefs = new Map<string, { hidden: string[]; order: string[] }>()
  const raw = readRawJsonFile(path.join(sourceDir, 'settings.json'))
  if (!raw) return { instances, weights, modelPrefs }

  if (isObj(raw.loadBalancingWeights)) {
    for (const [k, v] of Object.entries(raw.loadBalancingWeights)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        const w = Math.max(0, Math.min(100, Math.round(v)))
        weights.set(k.trim().toLowerCase(), w)
      }
    }
  }

  if (isObj(raw.providerModelPreferences)) {
    for (const [k, v] of Object.entries(raw.providerModelPreferences)) {
      if (!isObj(v)) continue
      const hidden = Array.isArray(v.hiddenModels) ? v.hiddenModels.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
      const order = Array.isArray(v.modelOrder) ? v.modelOrder.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
      modelPrefs.set(k.trim().toLowerCase(), { hidden, order })
    }
  }

  if (isObj(raw.providerInstances)) {
    for (const [id, entry] of Object.entries(raw.providerInstances)) {
      if (!isObj(entry)) continue
      const driver = asString(entry.driver).trim()
      const provider = mapProvider(driver) ?? mapProvider(id)
      if (!provider) continue
      const cfg = isObj(entry.config) ? entry.config : {}
      const rawCustom = Array.isArray(cfg.customModels) ? cfg.customModels : []
      const customModels: { id: string; name: string }[] = []
      for (const m of rawCustom) {
        if (typeof m === 'string' && m.trim()) {
          customModels.push({ id: m.trim(), name: m.trim() })
        } else if (isObj(m)) {
          const mid = asString(m.id ?? m.slug).trim()
          if (mid) customModels.push({ id: mid, name: asString(m.name ?? m.label).trim() || mid })
        }
      }
      const key = id.trim().toLowerCase()
      const isDefault = mapProvider(id) === provider && (key === provider || key === `${provider}agent` || key === `${provider}-agent` || key === `${provider}_agent`)
      const enabled = entry.enabled === false || cfg.enabled === false ? false : true
      const accentColor = asString(entry.accentColor).trim() || null
      const homePath = asString(cfg.shadowHomePath || cfg.homePath).trim() || null
      const explicitDisplayName = asString(entry.displayName).trim() || null
      const rawApiKey = asString(cfg.apiKey).trim()
      const apiKey = (rawApiKey && rawApiKey !== SOURCE_SECRET_REDACTED ? rawApiKey : null)
        ?? readSourceProviderSecret(sourceDir, id.trim(), driver || id.trim(), 'apiKey')
      const authMethod = asString(cfg.authMethod).trim() || null
      instances.set(key, {
        instanceId: id.trim(),
        driver,
        provider,
        displayName: explicitDisplayName || id.trim(),
        explicitDisplayName,
        accentColor,
        enabled,
        homePath,
        apiKey,
        authMethod,
        customModels,
        isDefault,
      })
    }
  }

  // Legacy pre-providerInstances settings.json (`providers: { claudeAgent: { enabled, customModels }, ... }`).
  if (isObj(raw.providers)) {
    for (const [id, entry] of Object.entries(raw.providers)) {
      if (!isObj(entry)) continue
      const provider = mapProvider(id)
      if (!provider) continue
      const key = id.trim().toLowerCase()
      if (instances.has(key) || instances.has(provider)) continue
      const rawCustom = Array.isArray(entry.customModels) ? entry.customModels : []
      const customModels: { id: string; name: string }[] = []
      for (const m of rawCustom) {
        if (typeof m === 'string' && m.trim()) {
          customModels.push({ id: m.trim(), name: m.trim() })
        } else if (isObj(m)) {
          const mid = asString(m.id ?? m.slug).trim()
          if (mid) customModels.push({ id: mid, name: asString(m.name ?? m.label).trim() || mid })
        }
      }
      instances.set(key, {
        instanceId: id.trim(),
        driver: id.trim(),
        provider,
        displayName: PROVIDER_NAMES[provider],
        explicitDisplayName: null,
        accentColor: null,
        enabled: entry.enabled === false ? false : true,
        homePath: null,
        apiKey: null,
        authMethod: null,
        customModels,
        isDefault: true,
      })
    }
  }

  return { instances, weights, modelPrefs }
}

const PREFIX_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{0,40}$/

interface SourceSettingsFull {
  basic: ImportSettingsResult
  worktreePrefix?: string
  envPrefs: Record<string, SettingValue>
  clientPrefs: Record<string, SettingValue>
  brainSettings: Record<string, unknown> | null
  favorites: unknown[]
  projectOverrides: Record<string, Record<string, unknown>>
  extraSettings: Record<string, unknown>
  favModels: string[]
  /** The previous app shortened a chat left idle by itself. */
  idleCompaction: boolean
}

function formatModelSelectionPref(raw: unknown, instances: Map<string, SourceProviderInstance>): string | null {
  if (!isObj(raw)) return null
  const prov = resolveProvider(raw.instanceId, instances) ?? resolveProvider(raw.provider, instances)
  const model = asString(raw.model).trim()
  if (!prov || !model) return null
  return `${prov}:${model}`
}

function formatSnoozePresetsPref(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (!Array.isArray(raw)) return null
  const parts: string[] = []
  for (const item of raw) {
    if (!isObj(item)) continue
    if (item.kind === 'after' && typeof item.minutes === 'number' && Number.isInteger(item.minutes) && item.minutes > 0) {
      parts.push(`${item.minutes}m`)
    } else if (item.kind === 'at' && typeof item.day === 'string' && typeof item.time === 'string') {
      parts.push(`${item.day.trim()} ${item.time.trim()}`)
    }
  }
  return parts.length ? parts.join(', ') : null
}

/** Values the previous app started with where this one starts with another: nobody chose them, so they do not come. */
const OLD_DEFAULTS: Readonly<Record<string, unknown>> = { notificationMode: 'off', fontSizeInterface: 16, browserLinkTarget: 'system', environmentIdentificationMode: 'artwork', snapShotIncludeAccessibility: true }

export function readSourceSettingsFull(sourceDir: string, instances: Map<string, SourceProviderInstance>): SourceSettingsFull {
  const basic: ImportSettingsResult = {}
  const envPrefs: Record<string, SettingValue> = {}
  const clientPrefs: Record<string, SettingValue> = {}
  const favorites: unknown[] = []
  const favModels: string[] = []
  const projectOverrides: Record<string, Record<string, unknown>> = {}
  const extraSettings: Record<string, unknown> = {}
  const brainSettings = readRawJsonFile(path.join(sourceDir, 'brain', 'settings.json'))

  const screen = readRawJsonFile(path.join(sourceDir, 'client-settings.json')) ?? {}
  const server = readRawJsonFile(path.join(sourceDir, 'settings.json'))
  const raw = server ?? (Object.keys(screen).length ? {} : null)
  if (!raw) return { basic, envPrefs, clientPrefs, brainSettings, favorites, favModels, projectOverrides, extraSettings, idleCompaction: false }

  const appearance = isObj(raw.appearance) ? raw.appearance : {}
  const rawTheme = asString(raw.theme ?? raw.colorTheme ?? appearance.theme ?? raw.defaultTheme).trim().toLowerCase()
  const rawLang = asString(raw.language ?? raw.lang ?? raw.locale ?? screen.language ?? appearance.language ?? appearance.lang).trim().toLowerCase()
  if (rawTheme === 'dark' || rawTheme === 'light' || rawTheme === 'system') basic.theme = rawTheme
  else if (rawTheme === 'auto') basic.theme = 'system'
  if (rawLang.startsWith('en')) basic.lang = 'en'
  else if (rawLang.startsWith('pt')) basic.lang = 'pt-BR'

  let worktreePrefix: string | undefined
  const rawPrefix = asString(raw.branchNamePrefix).trim()
  if (rawPrefix) {
    const normalized = rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`
    if (PREFIX_RE.test(normalized)) worktreePrefix = normalized
  }

  const putEnv = (key: string, val: unknown): void => {
    if (DEF_BY_KEY.get(key)?.scope === 'env' && validSetting(key, val)) envPrefs[key] = val
  }
  const putClient = (key: string, val: unknown): void => {
    if (DEF_BY_KEY.get(key)?.scope === 'client' && validSetting(key, val)) clientPrefs[key] = val
  }

  // Direct 1:1 keys from shared/settingsDefs.ts.
  for (const [k, def] of DEF_BY_KEY) {
    if (def.scope === 'client' && Object.hasOwn(screen, k) && screen[k] !== OLD_DEFAULTS[k] && screen[k] !== def.def) putClient(k, screen[k])
    if (!Object.hasOwn(raw, k)) continue
    const v = raw[k]
    if (def.scope === 'env') putEnv(k, v)
    else putClient(k, v)
  }

  // Mapped / structured production settings -> our flat env prefs.
  if (typeof raw.defaultRuntimeMode === 'string') {
    const m = raw.defaultRuntimeMode.trim().toLowerCase()
    if (m === 'approval-required') putEnv('defaultRuntimeMode', 'ask')
    else if (m === 'full-access') putEnv('defaultRuntimeMode', 'full')
    else putEnv('defaultRuntimeMode', m)
  }

  if (raw.responseStreamingMode === 'token') {
    putEnv('responseStreamingMode', 'live')
  }

  if (typeof raw.automaticGitFetchInterval === 'number' && Number.isFinite(raw.automaticGitFetchInterval)) {
    const secs = raw.automaticGitFetchInterval >= 1000 ? Math.round(raw.automaticGitFetchInterval / 1000) : Math.round(raw.automaticGitFetchInterval)
    putEnv('automaticGitFetchInterval', secs)
  }
  if (typeof raw.providerHealthRefreshInterval === 'number' && Number.isFinite(raw.providerHealthRefreshInterval)) {
    const secs = raw.providerHealthRefreshInterval >= 1000 ? Math.round(raw.providerHealthRefreshInterval / 1000) : Math.round(raw.providerHealthRefreshInterval)
    putEnv('providerHealthRefreshInterval', secs)
  }
  if (isObj(raw.backgroundActivity)) {
    const ba = raw.backgroundActivity
    if (typeof ba.profile === 'string') putEnv('backgroundActivityProfile', ba.profile)
    if (isObj(ba.overrides)) {
      const ov = ba.overrides
      if (typeof ov.automaticGitFetchInterval === 'number' && Number.isFinite(ov.automaticGitFetchInterval)) {
        const secs = ov.automaticGitFetchInterval >= 1000 ? Math.round(ov.automaticGitFetchInterval / 1000) : Math.round(ov.automaticGitFetchInterval)
        putEnv('automaticGitFetchInterval', secs)
      }
      if (typeof ov.providerHealthRefreshInterval === 'number' && Number.isFinite(ov.providerHealthRefreshInterval)) {
        const secs = ov.providerHealthRefreshInterval >= 1000 ? Math.round(ov.providerHealthRefreshInterval / 1000) : Math.round(ov.providerHealthRefreshInterval)
        putEnv('providerHealthRefreshInterval', secs)
      }
    }
  }

  if (raw.sidebarAutoSettleAfterDays === null) {
    putEnv('sidebarAutoSettleEnabled', false)
  }

  const snoozeStr = formatSnoozePresetsPref(raw.snoozePresets)
  if (snoozeStr) putEnv('snoozePresets', snoozeStr)


  if (isObj(raw.sourceControlWritingStyle)) {
    const s = raw.sourceControlWritingStyle
    if (typeof s.mode === 'string') putEnv('sourceControlWritingStyleMode', s.mode)
    if (typeof s.customInstructions === 'string' && s.customInstructions.trim()) putEnv('sourceControlWritingInstructions', s.customInstructions)
    if (typeof s.followChangeRequestTemplates === 'boolean') putEnv('followChangeRequestTemplates', s.followChangeRequestTemplates)
  } else if (typeof raw.sourceControlWritingStyle === 'string' && raw.sourceControlWritingStyle.trim()) {
    putEnv('sourceControlWritingStyleMode', 'custom')
    putEnv('sourceControlWritingInstructions', raw.sourceControlWritingStyle.trim())
  }

  // Client setting format conversions when client keys appear in settings.json.
  for (const from of [raw, screen]) {
    if (typeof from.diffFilesCollapsed === 'boolean') putClient('diffFilesCollapsed', from.diffFilesCollapsed ? 'collapsed' : 'expanded')
    if (typeof from.browserDefaultZoomFactor === 'number') putClient('browserDefaultZoomFactor', String(from.browserDefaultZoomFactor))
    const view = isObj(from.browserDefaultViewport) ? from.browserDefaultViewport : {}
    if (typeof view.presetId === 'string') putClient('browserDefaultViewport', view.presetId)
  }

  const cleanup = isObj(raw.worktreeCleanup) && raw.worktreeCleanup.mode === 'custom' && isObj(raw.worktreeCleanup.rules)
    ? raw.worktreeCleanup.rules
    : isObj(raw.storageCleanup) ? raw.storageCleanup : null
  if (cleanup) {
    if (typeof cleanup.worktreeKeepWhen === 'string') putEnv('worktreeKeepWhen', cleanup.worktreeKeepWhen)
    if (typeof cleanup.worktreeAfterDays === 'number') putEnv('worktreeAfterDays', Math.trunc(cleanup.worktreeAfterDays))
    if (typeof cleanup.worktreeSettledAfterDays === 'number') putEnv('worktreeSettledAfterDays', Math.trunc(cleanup.worktreeSettledAfterDays))
    if (typeof cleanup.worktreeOnMerge === 'boolean') putEnv('worktreeOnMerge', cleanup.worktreeOnMerge)
    if (typeof cleanup.worktreeOnDelete === 'boolean') putEnv('worktreeOnDelete', cleanup.worktreeOnDelete)
    if (typeof cleanup.worktreeUnchanged === 'boolean') putEnv('worktreeUnchanged', cleanup.worktreeUnchanged)
  }

  const modelPairs: readonly [string, string][] = [
    ['defaultModelSelection', 'defaultModelSelection'],
    ['fallbackModelSelection', 'fallbackModelSelection'],
    ['textGenerationModelSelection', 'textGenerationModel'],
    ['sourceControlWriterModelSelection', 'sourceControlWriterModel'],
    ['reviewGuideModelSelection', 'reviewGuideModel'],
  ]
  for (const [srcKey, dstKey] of modelPairs) {
    const formatted = formatModelSelectionPref(raw[srcKey], instances)
    if (formatted) putEnv(dstKey, formatted)
  }

  for (const list of [raw.favorites, screen.favorites]) if (Array.isArray(list)) {
    for (const f of list) {
      if (isObj(f) || typeof f === 'string') favorites.push(f)
      const model = formatModelSelectionPref(isObj(f) ? { ...f, instanceId: f.instanceId ?? f.provider } : f, instances)
      if (model) favModels.push(model)
    }
  }

  if (isObj(raw.projectSettingsOverrides)) {
    for (const [pid, ov] of Object.entries(raw.projectSettingsOverrides)) {
      if (pid.trim() && isObj(ov) && Object.keys(ov).length > 0) projectOverrides[pid.trim()] = { ...ov }
    }
  }
  const mergeLegacyProjectOverride = (mapVal: unknown, field: string): void => {
    if (!isObj(mapVal)) return
    for (const [pid, val] of Object.entries(mapVal)) {
      const cleanPid = pid.trim()
      if (!cleanPid || val === undefined || val === null) continue
      const cur = projectOverrides[cleanPid] ?? (projectOverrides[cleanPid] = {})
      if (!Object.hasOwn(cur, field)) cur[field] = val
    }
  }
  mergeLegacyProjectOverride(raw.projectAgentBrowserAccessOverrides, 'enableAgentBrowserAccess')
  mergeLegacyProjectOverride(raw.projectAutoPullOverrides, 'defaultAutoPull')
  mergeLegacyProjectOverride(raw.projectScriptOverrides, 'defaultProjectScripts')

  for (const extraKey of [
    'usagePriceOverrides',
    'usageModelAliases',
    'usageModelFilter',
    'teamName',
    'keepAwakeDuringRoutines',
    'hiddenThreadTags',
    'hideTaggedThreads',
    'defaultProjectScripts',
    'worktreesDirectory',
    'previousWorktreesDirectories',
    'continueThreadsAfterServerUpdate',
    'offeredSourceControlProviders',
    'environmentIcon',
  ] as const) {
    if (Object.hasOwn(raw, extraKey) && raw[extraKey] !== undefined && raw[extraKey] !== null) {
      const val = raw[extraKey]
      if (Array.isArray(val) && val.length === 0) continue
      if (isObj(val) && Object.keys(val).length === 0) continue
      if (typeof val === 'string' && !val.trim()) continue
      extraSettings[extraKey] = val
    }
  }
  const rawDefaultTheme = asString(raw.defaultTheme).trim()
  if (rawDefaultTheme && !['dark', 'light', 'system', 'auto'].includes(rawDefaultTheme.toLowerCase())) {
    extraSettings.defaultTheme = rawDefaultTheme
  }

  return {
    basic,
    ...(worktreePrefix ? { worktreePrefix } : {}),
    envPrefs,
    clientPrefs,
    brainSettings,
    favorites,
    favModels,
    idleCompaction: isSet(raw.idleCompaction) && raw.idleCompaction !== 'off' && raw.idleCompaction !== 'never',
    projectOverrides,
    extraSettings,
  }
}

/** Reads per-routine Slack/Teams/webhook destinations from secrets/routine-notify.bin (never logs or exposes URLs). */
function readSourceRoutineNotify(sourceDir: string): Map<string, string> {
  const out = new Map<string, string>()
  const raw = readRawJsonFile(path.join(sourceDir, 'secrets', 'routine-notify.bin'))
  if (!raw) return out
  for (const [taskId, entry] of Object.entries(raw)) {
    const key = taskId.trim()
    if (!key || !isObj(entry)) continue
    const target = asString(entry.target).trim()
    const url = asString(entry.url).trim()
    if (!isNotifyTarget(target) || !url) continue
    const rawOn = asString(entry.on).trim().toLowerCase()
    const on = rawOn === 'always' ? 'always' : 'failures'
    out.set(key, JSON.stringify({ target, url, on }))
  }
  return out
}

interface SourceKeybindingRule {
  key: string
  command: string
  when?: string
}

function readSourceKeybindings(sourceDir: string): SourceKeybindingRule[] {
  const file = path.join(sourceDir, 'keybindings.json')
  if (!fs.existsSync(file)) return []
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const out: SourceKeybindingRule[] = []
  for (const r of raw) {
    if (!isObj(r)) continue
    const key = asString(r.key).trim()
    const command = asString(r.command).trim()
    if (!key || !command) continue
    const when = asString(r.when).trim()
    out.push(when ? { key, command, when } : { key, command })
  }
  return out
}

function readSourceThemeFiles(sourceDir: string): string[] {
  const dir = path.join(sourceDir, 'themes')
  if (!fs.existsSync(dir)) return []
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.isSymbolicLink() && !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

// --- plan() and detect() -----------------------------------------------------------------------------

/** Counts for the detection card straight from SQL (milliseconds on a 400 MB state db), no rows loaded. */
function quickStateCounts(dbPath: string, tmpRoot: string, extraProviderKeys: readonly string[] = []): { projectIds: string[]; roots: { title: string; root: string }[]; unknown: string[]; projects: number; chats: number; messages: number; attachments: number; routines: number } {
  return readSource(dbPath, tmpRoot, (db) => {
    const n = (sql: string): number => Number((db.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0)
    const rows = hasTable(db, 'projection_projects')
      ? (db.prepare("SELECT project_id AS id, coalesce(title, '') AS title, coalesce(workspace_root, '') AS root FROM projection_projects WHERE deleted_at IS NULL AND project_id <> ''").all() as { id: string; title: string; root: string }[])
      : []
    const projectIds = rows.map((r) => r.id)
    const knownNonEmpty = new Set<string>([...Object.keys(PROVIDER_MAP), ...extraProviderKeys.map((k) => k.toLowerCase())])
    knownNonEmpty.delete('')
    const knownList = [...knownNonEmpty].map((k) => `'${k.replaceAll("'", "''")}'`).join(',')
    const threads = hasTable(db, 'orchestration_v2_projection_threads')
    const tCols = threads ? tableColumns(db, 'orchestration_v2_projection_threads') : new Set<string>()
    const hasInst = tCols.has('provider_instance_id')
    const hasPayload = tCols.has('payload_json')
    const notDeleted = hasPayload
      ? "deleted_at IS NULL AND coalesce(json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.deletedAt'), '') = ''"
      : 'deleted_at IS NULL'
    const knownProvPred = hasInst
      ? `(lower(coalesce(provider_instance_id, '')) IN (${knownList}) OR lower(coalesce(default_provider, '')) IN (${knownList}) OR (coalesce(provider_instance_id, '') = '' AND coalesce(default_provider, '') = ''))`
      : `(lower(coalesce(default_provider, '')) IN (${knownList}) OR coalesce(default_provider, '') = '')`
    const live = notDeleted
    // Subagents' threads and side chats come along nested under their parent chat: the card counts only the person's own chats.
    const subTable = hasTable(db, 'orchestration_v2_projection_subagents')
    const notSubagentTable = subTable
      ? ' AND thread_id NOT IN (SELECT s.child_thread_id FROM orchestration_v2_projection_subagents s JOIN orchestration_v2_projection_threads p ON p.thread_id = s.thread_id WHERE s.child_thread_id IS NOT NULL AND s.child_thread_id <> s.thread_id AND p.deleted_at IS NULL)'
      : ''
    const own = hasPayload
      ? `${live} AND coalesce(json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.lineage.relationshipToParent'), '') <> 'subagent' AND coalesce(json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.lineage.sideChat'), 0) <> 1${notSubagentTable}`
      : `${live}${notSubagentTable}`
    const msgs = threads && hasTable(db, 'orchestration_v2_projection_messages')
    const mCols = msgs ? tableColumns(db, 'orchestration_v2_projection_messages') : new Set<string>()
    const roleFilter = mCols.has('role') ? " AND lower(role) IN ('user', 'assistant')" : ''
    return {
      projectIds,
      roots: rows.map((r) => ({ title: r.title || r.id, root: r.root })),
      unknown: threads
        ? (db.prepare(`SELECT DISTINCT coalesce(nullif(${hasInst ? 'provider_instance_id' : 'default_provider'}, ''), default_provider) AS p FROM orchestration_v2_projection_threads WHERE ${notDeleted} AND NOT ${knownProvPred}`).all() as { p: string }[]).map((r) => r.p).filter(Boolean)
        : [],
      projects: projectIds.length,
      chats: threads ? n(`SELECT count(*) AS c FROM orchestration_v2_projection_threads WHERE ${own}`) : 0,
      messages: msgs ? n(`SELECT count(*) AS c FROM orchestration_v2_projection_messages WHERE thread_id IN (SELECT thread_id FROM orchestration_v2_projection_threads WHERE ${live})${roleFilter}`) : 0,
      attachments: msgs ? n(`SELECT coalesce(sum(json_array_length(payload_json, '$.attachments')), 0) AS c FROM orchestration_v2_projection_messages WHERE json_valid(payload_json) AND json_type(payload_json, '$.attachments') = 'array' AND thread_id IN (SELECT thread_id FROM orchestration_v2_projection_threads WHERE ${live})${roleFilter}`) : 0,
      routines: hasTable(db, 'scheduled_tasks')
        ? n(`SELECT count(*) AS c FROM scheduled_tasks${tableColumns(db, 'scheduled_tasks').has('deleted_at') ? " WHERE coalesce(deleted_at, '') IN ('', 0)" : ''}`)
        : 0,
    }
  })
}

export function plan(snap: ImportSnapshot): ImportPlan {
  const counts = emptyCounts()
  const warnings: string[] = []
  const projectIds: string[] = []
  const provCfg = readSourceProviderConfig(snap.sourceDir)

  if (snap.stateDbPath && fs.existsSync(snap.stateDbPath)) {
    const state = readStateDb(snap.stateDbPath)
    counts.projects = state.projects.length
    for (const p of state.projects) {
      projectIds.push(p.projectId)
      if (!p.workspaceRoot || !fs.statSync(p.workspaceRoot, { throwIfNoEntry: false })?.isDirectory()) {
        warnings.push(say('say.imp.folderMissing', { name: p.title || p.projectId, folder: p.workspaceRoot || say('say.imp.noPath') }))
      }
    }

    const attIndex = indexSourceAttachments(snap.sourceDir)
    const warnedProviders = new Set<string>()
    let missingAtts = 0

    for (const t of state.threads) {
      const runs = state.runsByThread.get(t.threadId) ?? []
      if (!resolveThreadProvider(t, runs, provCfg.instances)) {
        const rawProv = t.providerInstanceId || t.defaultProvider
        if (rawProv && !warnedProviders.has(rawProv)) {
          warnedProviders.add(rawProv)
          warnings.push(unknownAiWarning(rawProv))
        }
      }
      if (!subagentParentOf(t, state.subagentParents)) counts.chats++
      const msgs = state.messagesByThread.get(t.threadId) ?? []
      counts.messages += msgs.length
      for (const m of msgs) {
        counts.attachments += m.attachments.length
        for (const a of m.attachments) {
          if (!attIndex.has(a.id)) missingAtts++
        }
      }
    }
    if (missingAtts > 0) {
      warnings.push(say('say.imp.attachmentsMissing', { n: missingAtts }))
    }
    counts.routines = state.routines.length
  }

  // Notes & kanban cards: personal + each non-deleted project.
  const personalNotes = walkMarkdown(path.join(snap.sourceDir, 'brain', 'personal', 'notes'))
  for (const rel of personalNotes) {
    if (isKanbanRel(rel)) counts.cards++
    else counts.notes++
  }
  for (const pid of projectIds) {
    const projNotes = walkMarkdown(path.join(snap.sourceDir, 'brain', 'projects', pid, 'notes'))
    for (const rel of projNotes) {
      if (isKanbanRel(rel)) counts.cards++
      else counts.notes++
    }
  }

  if (snap.memoryDbPath && fs.existsSync(snap.memoryDbPath)) {
    try {
      counts.memory = readMemoryDb(snap.memoryDbPath, snap.tmpDir).length
    } catch {
      warnings.push(say('say.imp.memoryUnread'))
    }
  }

  return { counts, warnings }
}

/** Detects previous-app data at `sourceDir` (defaults to ~/.openwizard/userdata or ~/.t3/userdata) with zero writes. */
export function detect(db: Db, sourceDir?: string, tmpRoot = os.tmpdir()): ImportDetect {
  const dir = path.resolve(sourceDir?.trim() || defaultSourceDir())
  const importedBefore = kvGet<ImportReport>(db, KV_LAST_REPORT) !== undefined
  if (!fs.existsSync(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    return { found: false, path: dir, counts: emptyCounts(), warnings: [], importedBefore }
  }
  const view = readOnlyView(dir)
  try {
    // Fast path for the detection card (the full plan loads every message and step: seconds, blocking the engine).
    const counts = emptyCounts()
    const projectIds: string[] = []
    const warnings: string[] = []
    const provCfg = readSourceProviderConfig(dir)
    if (view.stateDbPath && fs.existsSync(view.stateDbPath)) {
      const q = quickStateCounts(view.stateDbPath, tmpRoot, [...provCfg.instances.keys()])
      for (const u of q.unknown) warnings.push(unknownAiWarning(u))
      for (const r of q.roots) {
        if (!r.root || !fs.statSync(r.root, { throwIfNoEntry: false })?.isDirectory()) warnings.push(say('say.imp.folderMissing', { name: r.title, folder: r.root || say('say.imp.noPath') }))
      }
      Object.assign(counts, { projects: q.projects, chats: q.chats, messages: q.messages, attachments: q.attachments, routines: q.routines })
      projectIds.push(...q.projectIds)
    }
    for (const notesDir of [path.join(dir, 'brain', 'personal', 'notes'), ...projectIds.map((id) => path.join(dir, 'brain', 'projects', id, 'notes'))]) {
      for (const rel of walkMarkdown(notesDir)) isKanbanRel(rel) ? counts.cards++ : counts.notes++
    }
    if (view.memoryDbPath && fs.existsSync(view.memoryDbPath)) {
      try { counts.memory = readMemoryDb(view.memoryDbPath, tmpRoot).length } catch { /* counted as 0; the full plan warns */ }
    }
    const found = view.stateDbPath !== null || totalImportCounts(counts) > 0
    return { found, path: dir, counts, warnings, importedBefore }
  } catch (e) {
    return {
      found: false,
      path: dir,
      counts: emptyCounts(),
      warnings: [e instanceof Error ? e.message : String(e)],
      importedBefore,
    }
  }
}

// --- run() -------------------------------------------------------------------------------------------

export function kvSet(db: Db, key: string, val: unknown): void {
  sqlRun(db, 'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(val))
}

export function mapKey(kind: string, sourceId: string): string {
  return `${KV_PREFIX}${kind}:${sourceId}`
}

function leastUsedColor(db: Db): number {
  const used = new Map(
    many<{ color: number; n: number }>(db, 'SELECT color, count(*) n FROM agents WHERE archived_at IS NULL GROUP BY color')
      .map((r) => [r.color, r.n]),
  )
  return [1, 2, 3, 4, 5, 6, 7, 8].reduce((best, c) => ((used.get(c) ?? 0) < (used.get(best) ?? 0) ? c : best), 1)
}

function emptyExtras(): ImportExtras {
  return {
    accounts: 0,
    providerInstances: 0,
    prs: 0,
    reviewGuides: 0,
    prViewed: 0,
    checkpoints: 0,
    usage: 0,
    keybindings: 0,
    noteAttachments: 0,
    themes: 0,
    peerEnvironments: 0,
    settingsPrefs: 0,
    routineNotify: 0,
    vaultProposals: 0,
  }
}

function emptyReport(sourceDir: string, startedAt: number): ImportReport {
  const kinds = Object.fromEntries(
    IMPORT_KINDS.map((k): [ImportKind, ImportKindReport] => [k, { imported: 0, skipped: 0, failed: 0, reorganized: 0, reasons: [] }]),
  ) as Record<ImportKind, ImportKindReport>
  return { sourceDir, startedAt, finishedAt: startedAt, kinds, warnings: [], settings: {}, extras: emptyExtras() }
}

const MAX_REASONS = 100
function addReason(bucket: ImportKindReport, item: string, reason: string): void {
  if (bucket.reasons.length < MAX_REASONS) bucket.reasons.push({ item, reason })
}
/** Something that did not come: always listed first, never pushed out by what was merely skipped. */
function fail(bucket: ImportKindReport, item: string, reason: string, n = 1): void {
  bucket.failed += n
  const at = bucket.reasons.filter((r) => r.failed).length
  if (at >= MAX_REASONS) return
  bucket.reasons.splice(at, 0, { item, reason, failed: true })
  bucket.reasons.length = Math.min(bucket.reasons.length, MAX_REASONS)
}

/** The readable part of what a tool gave back: text as it is, the text parts of a list, or else its JSON. */
function textOf(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('\n')
  if (!isObj(v)) return v === undefined || v === null ? '' : String(v)
  if (typeof v.text === 'string') return v.text.trim()
  if (v.type === 'image') return '[image]' // the picture itself would be thousands of letters
  const inner = textOf(v.content) || textOf(v.file)
  return inner || (Object.keys(v).length ? JSON.stringify(v, null, 2) : '')
}

/** What the person answered to an agent's questions. */
function answersOf(p: Record<string, unknown>): string {
  const a = isObj(p.questionAnswer) ? p.questionAnswer.answers : null
  return isObj(a) ? Object.entries(a).map(([question, answer]) => `${question}: ${Array.isArray(answer) ? answer.join(', ') : textOf(answer)}`).join('\n') : ''
}

/** Why a run failed there, from its own error step. */
function failureOf(items: readonly SourceTurnItem[]): string {
  const p = items.map((i) => i.payload.failure).filter(isObj).at(-1) ?? {}
  const cls: Record<string, FailureClass> = { usage_limit: 'limit', transport_error: 'network' }
  const at = isSet(p.resetAt) ? parseTimestamp(p.resetAt, 0) : 0
  const message = redact(asString(p.message)).slice(0, MAX.failureMessage) || say('say.imp.runFailed')
  return JSON.stringify({ class: cls[asString(p.class)] ?? 'provider', message, ...(asString(p.code) && { code: asString(p.code).slice(0, 128) }),
    ...(at > 0 && { resetsAt: at }), source: 'status' } satisfies Failure)
}

function mapTurnItem(item: SourceTurnItem, cwd: string): {
  name: string
  kind: ToolKind
  verb: ToolVerb
  target: string | null
  state: ToolState
  input: string | null
  output: string | null
  cut: boolean
  exitCode: number | null
  added: number | null
  removed: number | null
} {
  const p = item.payload
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null)
  const rawType = item.type.toLowerCase()

  let state: ToolState = 'ok'
  if (rawType === 'error' || item.status === 'failed' || item.status === 'error') state = 'failed'
  else if (item.status === 'denied' || item.status === 'rejected') state = 'denied'
  else if (item.status === 'cancelled' || item.status === 'canceled' || item.status === 'interrupted' || item.status === 'aborted') state = 'cut'

  let name = item.type || 'tool'
  let kind: ToolKind = 'other'
  let verb: ToolVerb = 'other'
  let target: string | null = null
  let added: number | null = null
  let removed: number | null = null

  if (rawType === 'command_execution') {
    name = 'shell'
    kind = 'command'
    verb = 'command'
    target =
      (Array.isArray(p.command) ? p.command.map(String).join(' ') : str(p.command)) ??
      str(p.cmd) ??
      str(p.input) ??
      str(p.title) ??
      str(p.summary) ??
      toolInput(p).cmd
  } else if (rawType === 'file_change') {
    name = 'edit'
    kind = 'file_change'
    verb = 'edit'
    const changePaths = Array.isArray(p.changes)
      ? p.changes.map((c) => (isObj(c) ? str(c.path) : str(c))).filter((x): x is string => !!x)
      : []
    const paths = Array.isArray(p.paths)
      ? p.paths.map(str).filter((x): x is string => !!x)
      : changePaths.length
        ? changePaths
        : str(p.fileName)
          ? [str(p.fileName)!]
          : toolInput(p).files
    target = paths.length ? paths.join(', ') : str(p.title) ?? str(p.summary)
    const lines = (sign: string): number | null => (typeof p.diffStr === 'string' && p.diffStr
      ? p.diffStr.split('\n').filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3))).length : null)
    added = intOrNull(p.additions) ?? lines('+')
    removed = intOrNull(p.deletions) ?? lines('-')
  } else if (rawType === 'web_search') {
    name = 'search'
    kind = 'read'
    verb = 'search'
    const patterns = Array.isArray(p.patterns) ? p.patterns.map(str).filter((x): x is string => !!x) : []
    target = str(p.query) ?? str(p.q) ?? (patterns.length ? patterns.join(', ') : null) ?? str(p.url) ?? str(p.title) ?? str(p.summary)
  } else if (rawType === 'file_search') {
    name = 'search'
    kind = 'read'
    verb = 'search'
    target = str(p.query) ?? str(p.pattern) ?? str(p.path) ?? str(p.title) ?? str(p.summary)
  } else if (rawType === 'dynamic_tool') {
    name = str(p.toolName) ?? str(p.tool) ?? str(p.name) ?? 'tool'
    kind = name.toLowerCase().startsWith('mcp__') ? 'mcp' : 'other'
    verb = toolVerb(name, kind)
    target = str(p.title) ?? str(p.summary) ?? toolTarget(name, p.input ?? p, cwd)
  } else if (rawType === 'subagent') {
    name = 'agent'
    kind = 'subagent'
    verb = 'agent'
    target = str(p.title) ?? str(p.task) ?? str(p.prompt) ?? str(p.name)
  } else if (rawType === 'error') {
    name = 'error'
    kind = 'other'
    verb = 'other'
    target = str(p.message) ?? str(p.error) ?? str(p.title) ?? 'error'
  } else if (rawType === HANDOFF) {
    name = 'handoff'
    target = say('say.imp.handoff')
  } else {
    verb = toolVerb(name, 'other')
    target = str(p.title) ?? str(p.summary) ?? toolTarget(name, p, cwd)
  }

  const cleanTarget = target && !typesText(name, p.input) ? redact(target.replace(/\s+/g, ' ').trim()).slice(0, 500) : null
  const inputVal = rawType === HANDOFF ? undefined : p.input !== undefined ? p.input : Object.keys(p).length ? p : undefined
  const typed = typesText(name, inputVal)
  const input = inputVal !== undefined ? redact(JSON.stringify(typed ? hideTyped(inputVal) : inputVal, null, 2)).slice(0, MAX.toolInput) : null
  const rawOut = rawType === 'subagent' ? textOf(p.result) || textOf(p.output) : rawType === 'error' && isObj(p.failure) ? textOf(p.failure.message)
    : textOf(p.output) || str(p.stdout) || str(p.stderr) || textOf(p.error) || answersOf(p)
  const whole = rawOut && !typed ? redact(rawOut) : null
  const output = whole && (rawType === HANDOFF ? whole : whole.slice(-MAX.toolOutput))
  const exitCode = typeof p.exitCode === 'number' && Number.isInteger(p.exitCode)
    ? p.exitCode
    : typeof p.exit_code === 'number' && Number.isInteger(p.exit_code)
      ? p.exit_code
      : null

  return { name, kind, verb, target: cleanTarget, state, input, output, cut: whole !== output, exitCode, added, removed }
}

/** Kept with a message an agent or the app wrote in the person's place: who it was, and the chat it came from. */
export const originMeta = (s: SourceState, o: NonNullable<SourceMessage['origin']>): string =>
  JSON.stringify({ code: 'imported', params: { from: o.from, ...(s.titles.get(o.threadId) && { chat: s.titles.get(o.threadId)! }) } })

function mapRunState(status: string): TurnState {
  if (status === 'failed' || status === 'error') return 'failed'
  if (status === 'cancelled' || status === 'canceled' || status === 'interrupted' || status === 'stopped') return 'interrupted'
  return 'completed'
}

/** The previous app's snapshots that still exist, per folder it worked in: reference name -> commit. */
export type Snapshots = Map<string, { root: string; gitDir: string; refs: Map<string, string> }>

/** Asks Git (only reading) which of the snapshots named by `state` are still there. */
export async function readSnapshots(git: Git | undefined, state: Pick<SourceState, 'checkpointsByRun'>, known: Snapshots = new Map()): Promise<Snapshots> {
  const cps = [...state.checkpointsByRun.values()].filter((c) => c.before && c.after)
  const spaces = [...new Set(cps.map((c) => `${c.after!.split('/').slice(0, 2).join('/')}/`))].filter((x) => /^refs\/[\w.-]+\/$/.test(x))
  const byRepo = new Map<string, Map<string, string>>()
  for (const cwd of new Set(cps.map((c) => c.root))) {
    if (!git || !spaces.length || !cwd || known.has(folderKey(cwd)) || !fs.existsSync(cwd)) continue
    try {
      const [root, gitDir] = (await git.run(['rev-parse', '--show-toplevel', '--absolute-git-dir'], { cwd })).stdout.toString().trim().split(/\r?\n/).map((x) => path.resolve(x))
      const { commonDir } = rowRepo({ git_dir: gitDir!, root: root!, shadow: 0 })
      let refs = byRepo.get(commonDir)
      if (!refs) {
        const out = (await git.run(['for-each-ref', '--format=%(objecttype) %(objectname) %(refname)', ...spaces], { cwd })).stdout.toString()
        refs = new Map(out.split('\n').map((l) => l.trim().split(' ')).filter((x) => x[0] === 'commit').map((x) => [x[2]!, x[1]!]))
        byRepo.set(commonDir, refs)
      }
      known.set(folderKey(cwd), { root: root!, gitDir: gitDir!, refs })
    } catch {
      // not a repository any more, or one Git will not read: its turns say the comparison is not available
    }
  }
  return known
}

/** Writes rows that may already be there; the number that were new or different. */
function put(db: Db, table: string, keys: readonly string[], row: Record<string, SQLInputValue>): number {
  const cols = Object.keys(row)
  const rest = cols.filter((c) => !keys.includes(c))
  return Number(sqlRun(db, `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT (${keys.join(', ')})
    DO UPDATE SET ${rest.map((c) => `${c} = excluded.${c}`).join(', ')} WHERE ${rest.map((c) => `${c} IS NOT excluded.${c}`).join(' OR ')}`, ...cols.map((c) => row[c]!)).changes)
}

type PreparedAtt = { srcId: string; row: Attachment }
/** Copies a message's file here, outside any transaction (the source is only read); why it could not when it fails. `copied` gets the new folder. */
export function copyFile(m: SourceMessage, a: SourceAttachmentRef, indexed: string | undefined, convId: string, base: string, now: number, copied: string[] = []): PreparedAtt | string {
  const srcFile = a.file ?? indexed
  if (!srcFile) return say('say.imp.attachmentMissing')
  try {
    const buf = fs.readFileSync(srcFile)
    const id = randomUUID()
    const fallbackName = path.basename(srcFile)
    // safeName refuses very long names and "..": both are fine to shorten here, the file is already the person's.
    const ext = path.extname(a.name || fallbackName).slice(0, 16)
    const wanted = (a.name || fallbackName).replace(/\.{2,}/g, '.')
    const name = safeName(wanted.length > 200 ? wanted.slice(0, 180 - ext.length) + ext : wanted) ?? `anexo${path.extname(srcFile)}`
    const destDir = path.join(base, id)
    const destFile = path.join(destDir, name)
    fs.mkdirSync(destDir, { recursive: true })
    copied.push(destDir)
    fs.writeFileSync(destFile, buf)
    return { srcId: a.id, row: { id, conversation_id: convId, message_id: null, name, mime: a.mimeType || mimeOf(name), size: buf.length, sha256: sha256Buf(buf),
      path: destFile, created_at: parseTimestamp(m.createdAt, now), attention_id: null } }
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

/** Where a chat's imported turns go. */
export interface TurnPlace {
  db: Db
  state: SourceState
  snaps: Snapshots
  instances: Map<string, SourceProviderInstance>
  convId: string
  agentId: string
  provider: ProviderId
  model: string | null
  cwd: string
  session(): string
}

export const runTimes = (r: SourceRun, fallbackAt: number): [number, number] => {
  const at = parseTimestamp(r.requestedAt, fallbackAt)
  return [at, Math.max(at, parseTimestamp(r.completedAt, at))]
}

/** A run's steps, why it failed and its snapshots, on a turn that exists. Writing them again changes nothing. */
export function fillTurn(o: TurnPlace, run: SourceRun, turnId: string, startedAt: number, endedAt: number): { steps: number; failure: number; checkpoints: number } {
  const items = o.state.itemsByRun.get(run.runId) ?? []
  const n = { steps: 0, failure: 0, checkpoints: 0 }
  items.forEach((raw, i) => {
    const m = mapTurnItem(raw, o.cwd)
    const at = parseTimestamp(raw.startedAt, startedAt + i)
    n.steps += put(o.db, 'tool_calls', ['turn_id', 'id'], {
      turn_id: turnId,
      id: raw.type === HANDOFF ? `imp-handoff-${i}` : `imp-${raw.ordinal}-${i}`,
      name: m.name,
      kind: m.kind,
      verb: m.verb,
      target: m.target,
      state: m.state,
      text_at: 0,
      input: m.input,
      output: m.output,
      output_cut: m.cut ? 1 : 0,
      exit_code: m.exitCode,
      added: m.added,
      removed: m.removed,
      started_at: at,
      ended_at: Math.max(at, parseTimestamp(raw.completedAt, endedAt)),
    })
  })
  if (mapRunState(run.status) === 'failed')
    n.failure = Number(sqlRun(o.db, "UPDATE turns SET failure = ?1 WHERE id = ?2 AND state = 'failed' AND failure IS NOT ?1", failureOf(items), turnId).changes)
  const cp = o.state.checkpointsByRun.get(run.runId)
  if (cp) {
    const cwd = cp.root ?? o.cwd
    const at = o.snaps.get(folderKey(cwd))
    const before = (cp.before && at?.refs.get(cp.before)) || null
    const after = (cp.after && at?.refs.get(cp.after)) || null
    const both = before !== null && after !== null
    // skip stays on a row that can be compared too: the undo refuses it, because what the person changed between two
    // turns is inside the previous app's snapshots, and going back would take it away.
    n.checkpoints = put(o.db, 'checkpoints', ['turn_id'], { turn_id: turnId, git_dir: at?.gitDir ?? path.join(cwd, '.git'), root: at?.root ?? cwd, shadow: 0,
      before: both ? before : null, after: both ? after : null, state: both ? 'ok' : 'skipped', skip: 'imported', files: cp.files, added: cp.added, removed: cp.removed,
      at: parseTimestamp(cp.capturedAt, endedAt) })
    for (const f of cp.fileRows)
      sqlRun(o.db, 'INSERT OR IGNORE INTO turn_files (turn_id, path, status, old_path, added, removed) VALUES (?, ?, ?, NULL, ?, ?)', turnId, f.path, f.status, f.added, f.removed)
  }
  return n
}

/** Whether a run left something to show besides a message: steps, a snapshot, a list of tasks, or that it was cut. */
export const leftSomething = (s: SourceState, r: SourceRun): boolean => !!s.itemsByRun.get(r.runId)?.length || s.checkpointsByRun.has(r.runId)
  || !!s.todosByRun.get(r.runId)?.todos.length || mapRunState(r.status) !== 'completed'

/** The chat's runs by id, with one made up for steps, snapshots and task lists that name a run the source no longer has (or none). */
export function runsOf(s: SourceState, t: SourceThread): Map<string, SourceRun> {
  const out = new Map((s.runsByThread.get(t.threadId) ?? []).map((r) => [r.runId, r]))
  const add = (runId: string, requestedAt: unknown, completedAt: unknown): void => {
    if (!out.has(runId)) out.set(runId, { runId, threadId: t.threadId, ordinal: 0, provider: t.defaultProvider, providerInstanceId: t.providerInstanceId,
      model: t.model, status: 'completed', requestedAt, completedAt, userMessageId: '' })
  }
  for (const [id, items] of s.itemsByRun) {
    if (items[0]?.threadId !== t.threadId) continue
    const times = items.flatMap((i) => [parseTimestamp(i.startedAt, 0), parseTimestamp(i.completedAt, 0)]).filter((x) => x > 0)
    add(id, times.length ? Math.min(...times) : t.createdAt, times.length ? Math.max(...times) : t.updatedAt)
  }
  for (const [id, x] of [...s.checkpointsByRun, ...s.todosByRun]) if (x.threadId === t.threadId) add(id, t.createdAt, t.updatedAt)
  return out
}

/** A finished turn for a run of the previous app, held by a delivery nothing will ever send. `before`: it goes under the turns already here. */
export function writeTurn(o: TurnPlace, run: SourceRun, messageId: string | null, fallbackAt: number, before = false): string {
  const { db } = o
  const turnId = randomUUID()
  const deliveryId = randomUUID()
  const sessionId = o.session()
  const [startedAt, endedAt] = runTimes(run, fallbackAt)
  const state = mapRunState(run.status)
  const items = o.state.itemsByRun.get(run.runId) ?? []
  const todos = o.state.todosByRun.get(run.runId)?.todos ?? []
  const ln = lane(o.convId, o.agentId)
  // One turn per message: a second run of the same message stands by its own time.
  const anchor = messageId && !one(db, 'SELECT 1 FROM deliveries WHERE message_id = ? AND agent_id = ?', messageId, o.agentId) ? messageId : null
  const byPerson = !anchor || one<{ author: string }>(db, 'SELECT author FROM messages WHERE id = ?', anchor)?.author === 'person'
  insert(db, 'deliveries', {
    id: deliveryId,
    message_id: anchor,
    conversation_id: o.convId,
    agent_id: o.agentId,
    lane: ln,
    kind: 'message',
    sender_kind: byPerson ? 'person' : 'system',
    origin: 'import',
    root_id: deliveryId,
    mode: 'queue',
    front: 0,
    state: 'done',
    turn_id: turnId,
    first_turn_id: turnId,
    pos: startedAt,
    plan: 0,
    created_at: startedAt,
    updated_at: endedAt,
  })
  insert(db, 'turns', {
    ...(before && { rowid: one<{ n: number | null }>(db, 'SELECT min(rowid) - 1 n FROM turns')?.n ?? 1 }),
    id: turnId,
    delivery_id: deliveryId,
    lane: ln,
    agent_id: o.agentId,
    conversation_id: o.convId,
    session_id: sessionId,
    provider: resolveProvider(run.providerInstanceId, o.instances) ?? resolveProvider(run.provider, o.instances) ?? o.provider,
    model: run.model ?? o.model,
    effort: null,
    kind: 'normal',
    level: 'ask',
    state,
    end_reason: state === 'interrupted' ? 'stopped' : null,
    acted: 1,
    acted_outward: items.some((it) => OUTWARD.has(mapTurnItem(it, o.cwd).kind)) ? 1 : 0,
    open_tools: '[]',
    failure: state === 'failed' ? failureOf(items) : null,
    created_at: startedAt,
    ended_at: endedAt,
    plan: 0,
    todos: todos.length ? JSON.stringify(todos.slice(0, MAX.todos)) : null,
  })
  if (anchor) insert(db, 'sends', { delivery_id: deliveryId, session_id: sessionId, turn_id: turnId, at: startedAt })
  fillTurn(o, run, turnId, startedAt, endedAt)
  kvSet(db, mapKey('run', run.runId), turnId)
  return turnId
}

/** Files of the previous app's own folders that a message or a step only names, without attaching them: from here on they are
 *  attachments, of that message or of the run's answer. Each file comes once per chat; one that is gone is left as it was named. */
export function attachNamedFiles(state: SourceState, sourceDir: string, attachments: ReadonlyMap<string, string>): void {
  const root = path.resolve(sourceDir).replaceAll('\\', '/')
  const named = new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/((?:attachments|browser-artifacts)/[^\\s"'\`<>|()\\[\\]{}*?]+)`, 'gi')
  const find = (text: string): SourceAttachmentRef[] => {
    const out: SourceAttachmentRef[] = []
    for (const m of text.replace(/\\+/g, '/').matchAll(named)) {
      const rel = m[1]!.replace(/[.,;:!]+$/, '')
      const file = path.join(sourceDir, ...rel.split('/'))
      if (rel.split('/').includes('..') || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue
      out.push({ id: path.parse(file).name, name: path.basename(file), mimeType: '', file })
    }
    return out
  }
  for (const [threadId, msgs] of state.messagesByThread) {
    const seen = new Set(msgs.flatMap((m) => m.attachments.map((a) => a.id)))
    const add = (m: SourceMessage, refs: SourceAttachmentRef[]): void => {
      for (const r of refs) if (!seen.has(r.id)) (seen.add(r.id), m.attachments.push(r))
    }
    for (const m of msgs) add(m, find(m.text))
    const runs = new Set([...(state.runsByThread.get(threadId) ?? []).map((r) => r.runId), noRun(threadId)])
    for (const runId of runs) for (const it of state.itemsByRun.get(runId) ?? []) {
      const json = JSON.stringify(it.payload)
      const byId = [...json.matchAll(/"attachmentId":"([\w-]+)"/g)].flatMap((x) => {
        const file = attachments.get(x[1]!)
        return file ? [{ id: x[1]!, name: path.basename(file), mimeType: '', file }] : []
      })
      const refs = [...byId, ...find(json)]
      if (refs.length) add(msgs.findLast((m) => m.runId === runId && m.role === 'assistant') ?? msgs.at(-1)!, refs)
    }
  }
}

/** The versions a note had in the previous app go under the one that came, once per note. A note deleted here keeps what it has. */
export function bringNoteVersions(db: Db, dirs: { dataDir: string; chatsDir: string }, indexOf: (srcScope: string) => string | undefined, tmpRoot: string): number {
  const srcProject = new Map(many<{ key: string; value: string }>(db, "SELECT key, value FROM kv WHERE key LIKE 'import:project:%'")
    .map((r) => [JSON.parse(r.value) as string, r.key.slice(mapKey('project', '').length)]))
  const byScope = new Map<string, { rel: string; dest: string; mark: string }[]>()
  for (const r of many<{ key: string; value: string }>(db, "SELECT key, value FROM kv WHERE key LIKE 'import:note:%'")) {
    const id = r.key.slice(mapKey('note', '').length)
    const at = id.indexOf(':')
    const mark = mapKey('note_versions', id)
    if (at > 0 && kvGet(db, mark) === undefined) byScope.set(id.slice(0, at), [...(byScope.get(id.slice(0, at)) ?? []), { rel: id.slice(at + 1), dest: (JSON.parse(r.value) as { destPath: string }).destPath, mark }])
  }
  let brought = 0
  for (const [key, notes] of byScope) {
    const index = indexOf(key === 'geral' ? 'personal' : (srcProject.get(key) ?? key))
    if (!index || !fs.existsSync(index)) continue
    const scope = srcProject.has(key) ? key : 'geral'
    const root = brainDir(dirs.chatsDir, scope)
    const vault = openVault({ data: dirs.dataDir, chats: dirs.chatsDir }, scope)
    vault.sync()
    type Rev = { hash: string | null; action: string; author_kind: string; created_at: number; content: Uint8Array | null }
    const old = readSource(index, tmpRoot, (src) => (!hasTable(src, 'revisions') || !hasTable(src, 'notes') ? null : notes.map((n) => src.prepare(`SELECT hash, action, author_kind, created_at, content FROM revisions
      WHERE note_id = (SELECT id FROM notes WHERE path = ? AND deleted = 0) ORDER BY rev`).all(n.rel) as unknown as Rev[])))
    if (!old) continue
    vault.db.exec('BEGIN IMMEDIATE')
    try {
      notes.forEach((n, i) => {
        const rel = path.relative(root, n.dest).replaceAll('\\', '/')
        // By its first version here, so a note renamed since then is still found.
        const here = vault.db.prepare(`SELECT r.note_id id, r.hash FROM revisions r JOIN notes n ON n.id = r.note_id
          WHERE r.path = ? AND r.rev = 1 AND n.deleted = 0`).get(rel) as { id: number; hash: string } | undefined
        if (!here) return
        const revs = old[i]!.filter((r) => r.content !== null && readable(r.content))
        if (revs.at(-1)?.hash === here.hash) revs.pop() // the version that came
        // Numbered down from 0: the versions made here keep their numbers, and history reads in order.
        revs.forEach((r, k) => {
          brought += Number(vault.db.prepare(`INSERT OR IGNORE INTO revisions (note_id, rev, path, hash, action, author_kind, agent_id, task_id, commit_sha, proposal_id, created_at, content)
            VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`).run(here.id, k - revs.length + 1, rel, r.hash, r.action,
            ['user', 'agent', 'external'].includes(r.author_kind) ? r.author_kind : 'unknown', parseTimestamp(r.created_at, 0), r.content).changes)
        })
      })
      vault.db.exec('COMMIT')
    } catch (e) {
      vault.db.exec('ROLLBACK')
      throw e
    }
    tx(db, () => notes.forEach((n, i) => { if (old[i]!.length) kvSet(db, n.mark, 1) })) // one this source does not know may be in another
  }
  return brought
}
const readable = (b: Uint8Array): boolean => {
  try {
    return inflateSync(b).length >= 0
  } catch {
    return false
  }
}

/** Finds a non-conflicting destination path when a different file already exists at destPath. */
function uniqueImportNotePath(destPath: string, srcHash: string): { path: string; identical: boolean } {
  if (!fs.existsSync(destPath)) return { path: destPath, identical: false }
  try {
    if (sha256Buf(fs.readFileSync(destPath)) === srcHash) return { path: destPath, identical: true }
  } catch {
    // unreadable existing file: pick a new name rather than overwriting
  }
  const dir = path.dirname(destPath)
  const ext = path.extname(destPath)
  const stem = path.basename(destPath, ext)
  for (let i = 1; i < 1000; i++) {
    const suffix = ` ${say(i === 1 ? 'say.imp.copy' : 'say.imp.copyN', { i })}`
    const candidate = path.join(dir, `${stem}${suffix}${ext}`)
    if (!fs.existsSync(candidate)) return { path: candidate, identical: false }
    try {
      if (sha256Buf(fs.readFileSync(candidate)) === srcHash) return { path: candidate, identical: true }
    } catch {
      // keep trying
    }
  }
  return { path: path.join(dir, `${stem} (${randomUUID().slice(0, 8)})${ext}`), identical: false }
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Runs the full idempotent import from a snapshot into `target`.
 * Order: (a) projects -> (b) agents -> (c) chats/messages/attachments/tool steps -> (d) notes/cards ->
 * (e) memory facts -> (f) routines -> (g) settings. Stores the last report in kv.
 */
export async function run(snap: ImportSnapshot, target: ImportTarget): Promise<ImportReport> {
  const { db, clock, dataDir, chatsDir, onProgress } = target
  const startedAt = clock.now()
  const report = emptyReport(snap.sourceDir, startedAt)
  const planned = plan(snap)
  report.warnings.push(...(snap.warnings ?? []), ...planned.warnings)
  const lastReport = kvGet<ImportReport>(db, KV_LAST_REPORT)
  const importedBefore = lastReport !== undefined

  const total = Math.max(1, totalImportCounts(planned.counts))
  let done = 0
  const progress = (step: ImportStep, inc = 0): void => {
    done += inc
    onProgress?.({ step, done: Math.min(done, total), total })
  }

  const state = snap.stateDbPath && fs.existsSync(snap.stateDbPath)
    ? readStateDb(snap.stateDbPath)
    : {
        projects: [] as SourceProject[],
        deletedProjectIds: new Set<string>(),
        threads: [] as SourceThread[],
        subagentParents: new Map<string, string>(),
        messagesByThread: new Map<string, SourceMessage[]>(),
        runsByThread: new Map<string, SourceRun[]>(),
        itemsByRun: new Map<string, SourceTurnItem[]>(),
        todosByRun: new Map<string, { threadId: string; todos: TodoView[] }>(),
        checkpointsByRun: new Map<string, SourceCheckpoint>(),
        prsByThread: new Map<string, SourcePrLink[]>(),
        reviewGuides: [] as SourceReviewGuide[],
        prViewed: [] as SourcePrViewed[],
        usageRecords: [] as SourceUsageRecord[],
        peerEnvironments: [] as SourcePeerEnvironment[],
        routines: [] as SourceRoutine[],
        internalMessages: 0,
        titles: new Map<string, string>(),
        leftOut: { reasoning: 0, notices: 0 },
      }
  const snaps = await readSnapshots(target.git, state)

  if (state.internalMessages > 0) report.warnings.push(say('say.imp.internal', { n: state.internalMessages }))

  const extras = report.extras!
  const provCfg = readSourceProviderConfig(snap.sourceDir)
  const fullSettings = readSourceSettingsFull(snap.sourceDir, provCfg.instances)
  const projectMap = new Map<string, string>() // source project_id -> our project id
  const agentByProvider = new Map<ProviderId, string>() // ProviderId -> our agent id
  const instanceAccountMap = new Map<string, string>() // lower source instanceId -> our account id

  const saveProjectMeta = (projectId: string, p: SourceProject): void => {
    const metaKey = mapKey('project_meta', projectId)
    if (kvGet(db, metaKey) !== undefined) return
    const overrides = fullSettings.projectOverrides[p.projectId]
    const meta: Record<string, unknown> = {}
    if (isSet(p.pinnedAt)) meta.pinnedAt = parseTimestamp(p.pinnedAt, clock.now())
    if (p.defaultModelSelection) meta.defaultModelSelection = p.defaultModelSelection
    if (p.defaultThreadEnvMode) meta.defaultThreadEnvMode = p.defaultThreadEnvMode
    if (p.autoPull) meta.autoPull = true
    if (p.projectIcon) meta.projectIcon = p.projectIcon
    if (p.scripts.length > 0) meta.scripts = p.scripts
    if (overrides && Object.keys(overrides).length > 0) meta.overrides = overrides
    if (Object.keys(meta).length > 0) kvSet(db, metaKey, meta)
  }

  // --- (a) Projects ----------------------------------------------------------------------------------
  progress('projects')
  for (const p of state.projects) {
    const existingMapped = kvGet<string>(db, mapKey('project', p.projectId))
    if (existingMapped && one(db, 'SELECT 1 FROM projects WHERE id = ?', existingMapped)) {
      projectMap.set(p.projectId, existingMapped)
      tx(db, () => saveProjectMeta(existingMapped, p))
      report.kinds.projects.skipped++
      addReason(report.kinds.projects, p.title || p.projectId, say('say.imp.already'))
      progress('projects', 1)
      continue
    }
    if (!p.workspaceRoot) {
      fail(report.kinds.projects, p.title || p.projectId, say('say.imp.noFolder'))
      progress('projects', 1)
      continue
    }
    const folder = path.resolve(p.workspaceRoot)
    try {
      const id = tx(db, () => {
        const w: W = { db, clock, now: clock.now() }
        const sameFolder = many<Project>(db, 'SELECT * FROM projects').find((x) => folderKey(x.folder) === folderKey(folder))
        if (sameFolder) {
          kvSet(db, mapKey('project', p.projectId), sameFolder.id)
          saveProjectMeta(sameFolder.id, p)
          return { id: sameFolder.id, reused: true, existingName: sameFolder.name }
        }
        const newId = randomUUID()
        const name = (p.title || path.basename(folder) || say('say.imp.project')).trim()
        const createdAt = parseTimestamp(p.createdAt, w.now)
        const archivedAt = isSet(p.archivedAt) ? parseTimestamp(p.archivedAt, w.now) : null
        insert(db, 'projects', { id: newId, name, folder, created_at: createdAt, archived_at: archivedAt })
        trustExisting(db, { projects: [{ id: newId }], chats: [] }) // already in use there
        const row = one<Project>(db, 'SELECT * FROM projects WHERE id = ?', newId)!
        emit(w, 'engine', 'project.changed', { project: projectView(row) })
        kvSet(db, mapKey('project', p.projectId), newId)
        saveProjectMeta(newId, p)
        return { id: newId, reused: false, existingName: '' }
      })
      projectMap.set(p.projectId, id.id)
      if (id.reused) {
        report.kinds.projects.skipped++
        addReason(report.kinds.projects, p.title || p.projectId, say('say.imp.sameFolder', { name: id.existingName }))
      } else {
        report.kinds.projects.imported++
      }
    } catch (e) {
      fail(report.kinds.projects, p.title || p.projectId, e instanceof Error ? e.message : String(e))
    }
    progress('projects', 1)
  }
  await yieldEventLoop()

  // --- (a2) Provider Accounts, Login Prefs, State Dirs, Sealed Secrets, and Model Prefs ----------------
  if (provCfg.instances.size > 0 || provCfg.weights.size > 0 || provCfg.modelPrefs.size > 0) {
    const pendingCopies: Array<{ src: string; dst: string }> = []
    const pendingKeys: Record<string, string> = {}

    tx(db, () => {
      const w: W = { db, clock, now: clock.now() }
      const modelsByProvider = new Map<ProviderId, ModelPrefs>()
      const getModelPrefs = (p: ProviderId): ModelPrefs => {
        let cur = modelsByProvider.get(p)
        if (!cur) {
          const row = one<{ data: string }>(db, 'SELECT data FROM provider_models WHERE provider = ?', p)
          const parsed = row ? parseJson<ModelPrefs>(row.data) : null
          cur = parsed
            ? { custom: [...parsed.custom], hidden: [...parsed.hidden], order: [...parsed.order] }
            : { custom: [...EMPTY_MODEL_PREFS.custom], hidden: [...EMPTY_MODEL_PREFS.hidden], order: [...EMPTY_MODEL_PREFS.order] }
          modelsByProvider.set(p, cur)
        }
        return cur
      }

      for (const inst of provCfg.instances.values()) {
        const key = inst.instanceId.toLowerCase()
        let loginKey = `default:${inst.provider}`
        if (!inst.isDefault) {
          let accountId = kvGet<string>(db, mapKey('account', inst.instanceId))
          if (!accountId || !one(db, 'SELECT 1 FROM accounts WHERE id = ?', accountId)) {
            accountId = randomUUID()
            insert(db, 'accounts', {
              id: accountId,
              provider: inst.provider,
              label: inst.displayName,
              created_at: w.now,
            })
            kvSet(db, mapKey('account', inst.instanceId), accountId)
            if (inst.homePath) kvSet(db, mapKey('account_home', accountId), inst.homePath)
            emit(w, 'engine', 'account.changed', { accountId, provider: inst.provider })
            extras.accounts++
          }
          instanceAccountMap.set(key, accountId)
          loginKey = accountId

          if (inst.provider === 'antigravity') {
            const hash = sha256Buf(inst.instanceId)
            pendingCopies.push({
              src: path.join(snap.sourceDir, 'providers', 'antigravity', hash),
              dst: accountHome({ chatsDir }, accountId),
            })
          } else if (inst.homePath) {
            pendingCopies.push({
              src: inst.homePath,
              dst: accountHome({ chatsDir }, accountId),
            })
          }
        } else {
          if (inst.explicitDisplayName && kvGet(db, mapKey('provider_label', inst.provider)) === undefined) {
            kvSet(db, mapKey('provider_label', inst.provider), inst.explicitDisplayName)
          }
          if (inst.provider === 'antigravity') {
            const hash = sha256Buf(inst.instanceId)
            pendingCopies.push({
              src: path.join(snap.sourceDir, 'providers', 'antigravity', hash),
              dst: defaultAntigravityHome({ chatsDir }),
            })
          }
        }

        const instKvKey = mapKey('provider_instance', inst.instanceId)
        if (kvGet(db, instKvKey) === undefined) {
          kvSet(db, instKvKey, loginKey)
          extras.providerInstances = (extras.providerInstances ?? 0) + 1
        }

        if (inst.apiKey) {
          pendingKeys[`provider:${loginKey}`] = inst.apiKey
          if (inst.authMethod) kvSet(db, mapKey('antigravity_auth', loginKey), inst.authMethod)
        }

        const weight = provCfg.weights.get(key) ?? 50
        const enabled = inst.enabled ? 1 : 0
        if (inst.accentColor || weight !== 50 || enabled === 0) {
          sqlRun(
            db,
            'INSERT OR IGNORE INTO login_prefs (login, enabled, color, weight) VALUES (?, ?, ?, ?)',
            loginKey,
            enabled,
            inst.accentColor,
            weight,
          )
        }

        if (inst.customModels.length > 0 && !importedBefore) {
          const mp = getModelPrefs(inst.provider)
          for (const cm of inst.customModels) {
            if (!mp.custom.some((x) => x.id === cm.id)) mp.custom.push(cm)
          }
        }
      }

      for (const [k, weight] of provCfg.weights) {
        const p = resolveProvider(k, provCfg.instances)
        if (!p) continue
        const loginKey = instanceAccountMap.get(k) ?? `default:${p}`
        sqlRun(
          db,
          'INSERT OR IGNORE INTO login_prefs (login, enabled, color, weight) VALUES (?, ?, ?, ?)',
          loginKey,
          1,
          null,
          weight,
        )
      }

      if (!importedBefore) for (const [k, pref] of provCfg.modelPrefs) {
        const p = resolveProvider(k, provCfg.instances)
        if (!p) continue
        const mp = getModelPrefs(p)
        for (const h of pref.hidden) if (!mp.hidden.includes(h)) mp.hidden.push(h)
        for (const o of pref.order) if (!mp.order.includes(o)) mp.order.push(o)
      }

      for (const [p, mp] of modelsByProvider) {
        if (mp.custom.length === 0 && mp.hidden.length === 0 && mp.order.length === 0) continue
        sqlRun(
          db,
          'INSERT INTO provider_models (provider, data) VALUES (?, ?) ON CONFLICT(provider) DO UPDATE SET data = excluded.data',
          p,
          JSON.stringify(mp),
        )
      }
    })

    const loginFiles = pendingCopies.reduce((n, c) => n + copyDirSafe(c.src, c.dst), 0)
    if (loginFiles > 0) report.warnings.push(say('say.imp.loginFiles', { n: loginFiles }))
    try {
      sealImportedKeys(dataDir, pendingKeys)
    } catch (e) {
      report.warnings.push(say('say.imp.keys', { why: e instanceof Error ? e.message : String(e) }))
    }
  }

  // --- (b) Agents (one plain agent per source provider) ----------------------------------------------
  progress('agents')
  const neededProviders = new Set<ProviderId>()
  const providerForThread = (t: SourceThread): ProviderId | null =>
    resolveThreadProvider(t, state.runsByThread.get(t.threadId) ?? [], provCfg.instances)
  for (const t of state.threads) neededProviders.add(providerForThread(t) ?? UNKNOWN_AI)
  for (const rt of state.routines) {
    if (rt.provider || rt.fallbackProvider) neededProviders.add(resolveRoutineProvider(rt, provCfg.instances) ?? UNKNOWN_AI)
  }
  if (state.routines.length > 0 && neededProviders.size === 0) neededProviders.add('claude')

  const ensureAgent = (provider: ProviderId): string => {
    const cached = agentByProvider.get(provider)
    if (cached) return cached
    const res = tx(db, () => {
      const w: W = { db, clock, now: clock.now() }
      const existing =
        one<Agent>(db, 'SELECT * FROM agents WHERE provider = ? AND archived_at IS NULL AND persona IS NULL ORDER BY created_at, id LIMIT 1', provider) ??
        one<Agent>(db, 'SELECT * FROM agents WHERE provider = ? AND archived_at IS NULL ORDER BY created_at, id LIMIT 1', provider)
      if (existing) return { id: existing.id, created: false, name: existing.name }
      const id = getAgent(db, provider) ? randomUUID() : provider
      const model = provider === 'claude' ? 'sonnet' : null
      insert(db, 'agents', {
        id,
        name: PROVIDER_NAMES[provider],
        instructions: '',
        provider,
        model,
        effort: null,
        level: 'ask',
        fallbacks: '[]',
        endpoint: null,
        api_key_env: null,
        created_at: w.now,
        color: leastUsedColor(db),
        account_id: null,
        persona: null,
      })
      emit(w, 'engine', 'agent.changed', { agent: agentView(getAgent(db, id)!) })
      return { id, created: true, name: PROVIDER_NAMES[provider] }
    })
    agentByProvider.set(provider, res.id)
    if (res.created) report.kinds.agents.imported++
    else {
      report.kinds.agents.skipped++
      addReason(report.kinds.agents, res.name, say('say.imp.agentReused'))
    }
    return res.id
  }

  for (const p of neededProviders) ensureAgent(p)
  await yieldEventLoop()

  // --- (c) Chats, Messages, Attachments, Tool Steps, Checkpoints, and PR Links -----------------------
  progress('chats')
  const attIndex = indexSourceAttachments(snap.sourceDir)
  attachNamedFiles(state, snap.sourceDir, attIndex)
  const projectAgentFallback = new Map<string, string>()

  const insertPrLinksForConv = (w: W, convId: string, threadId: string): void => {
    const links = state.prsByThread.get(threadId)
    if (!links?.length) return
    let added = 0
    const known = getConv(db, convId)?.imported_at === w.now ? 0 : (lastReport?.startedAt ?? 0) // linked before the last import: taken off here since
    for (const pr of links) {
      if (known && parseTimestamp(pr.linkedAt, known) <= known) continue
      const repo = normalizePrRepo(pr.host, pr.repository, pr.url)
      if (!repo) continue
      const existing = one(db, 'SELECT 1 FROM conv_prs WHERE conversation_id = ? AND url = ?', convId, pr.url)
      if (existing) continue
      insert(db, 'conv_prs', {
        conversation_id: convId,
        url: pr.url,
        number: pr.number,
        repo,
        title: pr.title,
        state: pr.state,
        created_at: parseTimestamp(pr.linkedAt, w.now),
        draft: pr.draft === null ? null : pr.draft ? 1 : 0,
        review: pr.review,
        checks: pr.checks,
        head_sha: pr.headSha,
        updated_at: isSet(pr.updatedAt) ? parseTimestamp(pr.updatedAt, w.now) : null,
        synced_at: isSet(pr.syncedAt) ? parseTimestamp(pr.syncedAt, w.now) : null,
      })
      added++
      extras.prs++
    }
    if (added > 0) emit(w, conv(convId), 'conversation.prs', { conversationId: convId, prs: convPrs(db, convId) })
  }

  // Topological order (parents before children, supporting multi-level subagents & side chats).
  const threadById = new Map(state.threads.map((t) => [t.threadId, t]))
  const depthOf = (id: string): number => {
    let depth = 0
    let cur: string | null = id
    const seen = new Set<string>()
    while (cur && !seen.has(cur) && depth < 16) {
      seen.add(cur)
      const th = threadById.get(cur)
      const parent = th ? subagentParentOf(th, state.subagentParents) : null
      if (!parent) break
      depth++
      cur = parent
    }
    return depth
  }
  const ordered = [...state.threads].sort((a, b) => depthOf(a.threadId) - depthOf(b.threadId))

  const copyAttachments = (m: SourceMessage, atts: SourceAttachmentRef[], convId: string, baseAttachDir: string, copied: string[]): PreparedAtt[] =>
    atts.flatMap((a) => {
      const got = copyFile(m, a, attIndex.get(a.id), convId, baseAttachDir, clock.now(), copied)
      if (typeof got === 'string') fail(report.kinds.attachments, a.name || a.id, got)
      progress('chats', 1)
      return typeof got === 'string' ? [] : [got]
    })

  for (const t of ordered) {
    const msgs = state.messagesByThread.get(t.threadId) ?? []
    const runs = state.runsByThread.get(t.threadId) ?? []
    const known = providerForThread(t)
    const provider = known ?? UNKNOWN_AI
    if (!known) t.model = null // the other AI's model means nothing to this one
    const agentId = ensureAgent(provider)
    const mappedProjectId = t.projectId ? (projectMap.get(t.projectId) ?? null) : null
    if (mappedProjectId && !projectAgentFallback.has(mappedProjectId)) projectAgentFallback.set(mappedProjectId, agentId)
    const mappedAccountId = t.providerInstanceId ? (instanceAccountMap.get(t.providerInstanceId.toLowerCase()) ?? null) : null
    const worktreeJson = t.worktreePath
      ? JSON.stringify({ branch: t.branch || 'HEAD', base: 'HEAD', path: t.worktreePath })
      : null

    const existingConvId = kvGet<string>(db, mapKey('chat', t.threadId))
    const existingConv = existingConvId ? getConv(db, existingConvId) : undefined
    let todo = msgs // the messages still to bring
    if (existingConvId && existingConv) {
      // Said in the previous app after the last import, or finished being written since. A chat deleted here stays as it is.
      todo = []
      let late = 0
      for (const m of existingConv.deleted_at === null ? msgs : []) {
        const id = kvGet<string>(db, mapKey('message', m.messageId))
        if (id === undefined) {
          todo.push(m)
          continue
        }
        const here = one<Message>(db, 'SELECT * FROM messages WHERE id = ?', id)
        // Files the last import could not copy: tried again, and named again when they are still missing.
        const lost = here?.deleted_batch === null ? m.attachments.filter((a) => kvGet(db, mapKey('attachment', `${m.messageId}:${a.id}`)) === undefined) : []
        if (here && lost.length > 0) {
          late += lost.length
          const list = copyAttachments(m, lost, existingConvId, attachDir(db, existingConvId) ?? path.join(dataDir, 'attachments', existingConvId), [])
          if (list.length > 0) {
            tx(db, () => {
              for (const a of list) {
                insert(db, 'attachments', { ...a.row, message_id: id })
                kvSet(db, mapKey('attachment', `${m.messageId}:${a.srcId}`), a.row.id)
              }
              const w: W = { db, clock, now: clock.now() }
              const atts = many<Attachment>(db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', id)
              emit(w, conv(existingConvId), 'message.created', { message: msgView(here, atts.map((x) => attachmentView(x))) })
              emit(w, 'engine', 'conversation.changed', { conversation: convView(existingConv) })
            })
            report.kinds.attachments.imported += list.length
          }
        }
        if (m.role !== 'assistant' || !here || m.text.length <= here.text.length || !m.text.startsWith(here.text)) continue
        tx(db, () => {
          patch(db, 'messages', id, { text: m.text, rev: here.rev + 1 })
          emit({ db, clock, now: clock.now() }, conv(existingConvId), 'message.edited', { id, rev: here.rev + 1, text: m.text })
        })
      }
      // Repair subagent chats imported by an older version as loose top-level conversations,
      // and backfill any newly supported metadata fields without touching user content.
      const parent = subagentParentOf(t, state.subagentParents)
      const parentConv = parent ? kvGet<string>(db, mapKey('chat', parent)) : undefined
      const needsNest = !!(parentConv && parentConv !== existingConvId && getConv(db, parentConv) && !hasWorkerOf(existingConv.channel))
      const backfill: Record<string, SQLInputValue> = {}
      // A chat brought by a version that did not know these: later ones already had them, and what they are now was chosen here.
      if (existingConv.imported_at == null) {
        if (existingConv.pinned_at === null && isSet(t.pinnedAt)) backfill.pinned_at = parseTimestamp(t.pinnedAt, clock.now())
        if (existingConv.snoozed_until === null && isSet(t.snoozedUntil)) backfill.snoozed_until = parseTimestamp(t.snoozedUntil, clock.now())
        if (existingConv.snoozed_at === null && isSet(t.snoozedAt)) backfill.snoozed_at = parseTimestamp(t.snoozedAt, clock.now())
        if (existingConv.worktree === null && worktreeJson) backfill.worktree = worktreeJson
        if (existingConv.model === null && t.model) backfill.model = t.model
        if (existingConv.account_id === null && mappedAccountId) backfill.account_id = mappedAccountId
        backfill.imported_at = clock.now()
        // Settled in production: settled as of the import, so anything said here since then keeps it open.
        if (existingConv.settled_at == null && t.settled) backfill.settled_at = backfill.imported_at
      }
      const hasPrs = (state.prsByThread.get(t.threadId)?.length ?? 0) > 0

      if (needsNest) {
        try {
          const firstUserText = msgs.find((m) => m.role === 'user' && m.text.trim())?.text ?? ''
          const task = existingConv.title || t.title || [...firstUserText.replace(/\s+/g, ' ').trim()].slice(0, 60).join('')
          const channel = JSON.stringify({ worker_of: parentConv, task })
          tx(db, () => {
            const w: W = { db, clock, now: clock.now() }
            patch(db, 'conversations', existingConvId, { ...backfill, channel })
            emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(db, existingConvId)!) })
            insertPrLinksForConv(w, existingConvId, t.threadId)
          })
          report.kinds.chats.reorganized = (report.kinds.chats.reorganized ?? 0) + 1
          addReason(report.kinds.chats, t.title || t.threadId, say('say.imp.nested'))
        } catch (e) {
          fail(report.kinds.chats, t.title || t.threadId, e instanceof Error ? e.message : String(e))
        }
      } else {
        if (Object.keys(backfill).length > 0 || hasPrs) {
          tx(db, () => {
            const w: W = { db, clock, now: clock.now() }
            if (Object.keys(backfill).length > 0) {
              patch(db, 'conversations', existingConvId, backfill)
              emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(db, existingConvId)!) })
            }
            insertPrLinksForConv(w, existingConvId, t.threadId)
          })
        }
        report.kinds.chats.skipped++
        addReason(report.kinds.chats, t.title || t.threadId, say(existingConv.deleted_at !== null ? 'say.imp.deletedHere' : todo.length ? 'say.imp.alreadyNew' : 'say.imp.already', { n: todo.length }))
      }
      const attCount = (list: SourceMessage[]): number => list.reduce((s, m) => s + m.attachments.length, 0)
      report.kinds.messages.skipped += msgs.length - todo.length
      report.kinds.attachments.skipped += attCount(msgs) - attCount(todo) - late
      progress('chats', 1 + msgs.length - todo.length + attCount(msgs) - attCount(todo) - late)
      if (!todo.length) continue
    }

    const copied: string[] = [] // attachment folders, taken back if the chat does not get in
    try {
      const convId = existingConv?.id ?? randomUUID()
      const project = mappedProjectId ? one<Project>(db, 'SELECT * FROM projects WHERE id = ?', mappedProjectId) : undefined
      const wtExists = t.worktreePath ? !!fs.statSync(t.worktreePath, { throwIfNoEntry: false })?.isDirectory() : false
      const cwd = existingConv?.cwd ?? ((wtExists && t.worktreePath) ? path.resolve(t.worktreePath) : (project?.folder ?? path.join(chatsDir, convId)))
      if (!existingConv && !project && !wtExists) fs.mkdirSync(cwd, { recursive: true })
      const baseAttachDir = attachDir(db, convId) ?? path.join(dataDir, 'attachments', convId)

      const preparedByMsg = new Map(todo.map((m) => [m.messageId, copyAttachments(m, m.attachments, convId, baseAttachDir, copied)]))

      const runById = runsOf(state, t)

      tx(db, () => {
        const w: W = { db, clock, now: clock.now() }
        const convCreatedAt = parseTimestamp(t.createdAt, w.now)
        const convArchivedAt = isSet(t.archivedAt) ? parseTimestamp(t.archivedAt, w.now) : null
        const convPinnedAt = isSet(t.pinnedAt) ? parseTimestamp(t.pinnedAt, w.now) : null
        const convSnoozedUntil = isSet(t.snoozedUntil) ? parseTimestamp(t.snoozedUntil, w.now) : null
        const convSnoozedAt = isSet(t.snoozedAt) ? parseTimestamp(t.snoozedAt, w.now) : null
        const firstUserText = msgs.find((m) => m.role === 'user' && m.text.trim())?.text ?? ''
        const title = t.title || [...firstUserText.replace(/\s+/g, ' ').trim()].slice(0, 60).join('')

        if (!existingConv) {
          insert(db, 'conversations', {
            id: convId,
            agent_id: agentId,
            title,
            cwd,
            created_at: convCreatedAt,
            archived_at: convArchivedAt,
            pinned_at: convPinnedAt,
            snoozed_until: convSnoozedUntil,
            snoozed_at: convSnoozedAt,
            imported_at: w.now,
            settled_at: t.settled ? w.now : null,
            model: t.model,
            account_id: mappedAccountId,
            project_id: mappedProjectId,
            worktree: worktreeJson,
            // A subagent's or side chat's thread nests under the chat that spawned it (a worker sub-chat), instead of a loose row in the list.
            channel: (() => {
              const parent = subagentParentOf(t, state.subagentParents)
              const parentConv = parent ? kvGet<string>(db, mapKey('chat', parent)) : undefined
              return parentConv ? JSON.stringify({ worker_of: parentConv, task: title }) : null
            })(),
          })
          if (wtExists) trustExisting(db, { projects: [], chats: [{ projectId: mappedProjectId, cwd }] })
          emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(db, convId)!) })
          kvSet(db, mapKey('chat', t.threadId), convId)
        }

        // Retired session to anchor imported historical turns without blocking future open sessions.
        let retiredSessionId: string | null = null
        const ensureRetiredSession = (): string => {
          if (retiredSessionId) return retiredSessionId
          retiredSessionId = randomUUID()
          insert(db, 'sessions', {
            id: retiredSessionId,
            conversation_id: convId,
            agent_id: agentId,
            provider,
            provider_session_id: null,
            started: 0,
            model: t.model,
            system_prompt: '',
            instructions_seen: '',
            seen_n: 0,
            state: 'retired',
            retired_reason: 'archived',
            created_at: convCreatedAt,
            last_turn_at: parseTimestamp(t.updatedAt, convCreatedAt),
          })
          return retiredSessionId
        }

        // Track which runs got a turn row (and whether an agent message already claimed that turn_id).
        const turnIdByRun = new Map<string, string>()
        const claimedTurnIds = new Set<string>()
        const place: TurnPlace = { db, state, snaps, instances: provCfg.instances, convId, agentId, provider, model: t.model, cwd, session: ensureRetiredSession }
        for (const r of existingConv ? runById.keys() : []) {
          const turnId = kvGet<string>(db, mapKey('run', r))
          if (!turnId) continue
          turnIdByRun.set(r, turnId)
          if (one(db, 'SELECT 1 FROM messages WHERE turn_id = ?', turnId)) claimedTurnIds.add(r)
        }

        const createHistoricalTurn = (srcRun: SourceRun, lastMsgId: string | null, fallbackAt: number): string => {
          const existingTurn = turnIdByRun.get(srcRun.runId)
          if (existingTurn) return existingTurn
          const asked = srcRun.userMessageId ? kvGet<string>(db, mapKey('message', srcRun.userMessageId)) : undefined
          const turnId = writeTurn(place, srcRun, asked ?? lastMsgId, fallbackAt, !!existingConv)
          if (one(db, "SELECT 1 FROM checkpoints WHERE turn_id = ? AND state = 'ok'", turnId)) extras.checkpoints++
          emit(w, conv(convId), 'turn.changed', { turn: turnView(getTurn(db, turnId)!, w.now) })
          for (const tv of toolRows(db, [turnId])) {
            emit(w, conv(convId), 'tool.changed', {
              turnId,
              tool: { phase: 'end', id: tv.id, name: tv.name, kind: tv.kind, ok: tv.state === 'ok' },
              view: tv,
            })
          }
          turnIdByRun.set(srcRun.runId, turnId)
          return turnId
        }

        // Insert messages in chronological order, creating historical turns for their runs as we go.
        let lastUserMsgId: string | null = null
        for (const m of todo) {
          const msgId = randomUUID()
          const msgCreatedAt = parseTimestamp(m.createdAt, convCreatedAt)
          const author: Message['author'] = m.role === 'assistant' ? 'agent' : m.origin ? 'system' : 'person'
          let assignedTurnId: string | null = null

          if (author === 'agent') {
            const srcRun = m.runId ? runById.get(m.runId) : undefined
            if (srcRun && !claimedTurnIds.has(srcRun.runId)) {
              const turnId = createHistoricalTurn(srcRun, lastUserMsgId, msgCreatedAt)
              assignedTurnId = turnId
              claimedTurnIds.add(srcRun.runId)
            } else {
              // Synthetic unique turn_id satisfies messages_one_reply_per_turn & author='agent' check.
              assignedTurnId = `import:${convId}:${msgId}`
            }
          }

          insert(db, 'messages', {
            id: msgId,
            conversation_id: convId,
            author,
            agent_id: author === 'agent' ? agentId : null,
            turn_id: assignedTurnId,
            kind: 'text',
            text: m.text,
            meta: m.origin ? originMeta(state, m.origin) : '{}',
            status: 'done',
            rev: 0,
            created_at: msgCreatedAt,
          })

          const atts = preparedByMsg.get(m.messageId) ?? []
          for (const a of atts) {
            insert(db, 'attachments', { ...a.row, message_id: msgId })
            kvSet(db, mapKey('attachment', `${m.messageId}:${a.srcId}`), a.row.id)
          }
          const savedMsg = one<Message>(db, 'SELECT * FROM messages WHERE id = ?', msgId)!
          const savedAtts = atts.length ? many<Attachment>(db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', msgId) : []
          emit(w, conv(convId), 'message.created', { message: msgView(savedMsg, savedAtts.map((x) => attachmentView(x))) })
          kvSet(db, mapKey('message', m.messageId), msgId)

          if (author !== 'agent') lastUserMsgId = msgId
        }

        // Runs without a reply: only steps, or stopped before anything was said.
        for (const r of runById.values()) if (!turnIdByRun.has(r.runId) && leftSomething(state, r)) createHistoricalTurn(r, null, convCreatedAt)
        if (!existingConv) kvSet(db, mapKey('complete', t.threadId), 1)

        // Linked pull requests for this conversation.
        insertPrLinksForConv(w, convId, t.threadId)

        // Mark all imported messages as read so historical chats do not appear as unread (one with news from here stays so).
        const unreadHere = existingConv && one(db, "SELECT 1 FROM messages WHERE conversation_id = ? AND author = 'agent' AND n > ? AND id NOT IN (SELECT json_extract(value, '$') FROM kv WHERE key LIKE 'import:message:%')", convId, existingConv.read_n)
        const maxN = one<{ n: number | null }>(db, 'SELECT max(n) n FROM messages WHERE conversation_id = ?', convId)?.n ?? 0
        if (maxN > 0 && !unreadHere) {
          patch(db, 'conversations', convId, { read_n: maxN })
          emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(db, convId)!) })
        }
      })

      if (!existingConv) report.kinds.chats.imported++
      report.kinds.messages.imported += todo.length
      report.kinds.attachments.imported += [...preparedByMsg.values()].flat().length
      progress('chats', (existingConv ? 0 : 1) + todo.length)
    } catch (e) {
      const title = t.title || t.threadId
      const why = e instanceof Error ? e.message : String(e)
      if (!existingConv) fail(report.kinds.chats, title, why)
      if (todo.length) fail(report.kinds.messages, title, why, todo.length)
      if (copied.length) fail(report.kinds.attachments, title, why, copied.length)
      for (const dir of copied) fs.rmSync(dir, { recursive: true, force: true })
      progress('chats', (existingConv ? 0 : 1) + todo.length)
    }
    await yieldEventLoop()
  }

  // --- (c2) PR Review Guides, PR Viewed Files, and Usage History -------------------------------------
  if (state.reviewGuides.length > 0 || state.prViewed.length > 0 || state.usageRecords.length > 0) {
    tx(db, () => {
      const now = clock.now()
      for (const g of state.reviewGuides) {
        const repo = normalizePrRepo(g.host, g.repository).toLowerCase()
        if (!repo) continue
        if (one(db, 'SELECT 1 FROM pr_review_guides WHERE repo = ? AND number = ?', repo, g.number)) continue
        sqlRun(db, 'INSERT OR IGNORE INTO pr_review_guides (repo, number, guide) VALUES (?, ?, ?)', repo, g.number, g.guideJson)
        extras.reviewGuides++
      }
      for (const v of state.prViewed) {
        const repo = normalizePrRepo(v.host, v.repository).toLowerCase()
        if (!repo) continue
        if (one(db, 'SELECT 1 FROM pr_viewed WHERE repo = ? AND number = ? AND path = ?', repo, v.number, v.path)) continue
        sqlRun(db, 'INSERT OR IGNORE INTO pr_viewed (repo, number, path) VALUES (?, ?, ?)', repo, v.number, v.path)
        extras.prViewed++
      }
      for (const u of state.usageRecords) {
        const turnKey = `import:pt:${u.providerTurnId}`
        if (one(db, 'SELECT 1 FROM usage WHERE turn_id = ?', turnKey)) continue
        const convId = kvGet<string>(db, mapKey('chat', u.threadId)) ?? null
        const c = convId ? getConv(db, convId) : undefined
        const ag = c ? getAgent(db, c.agent_id) : undefined
        const prov = resolveProvider(u.provider, provCfg.instances) ?? ag?.provider ?? 'claude'
        const resolvedModel = u.model ?? c?.model ?? null
        const est = u.costUsd === null
          ? estimate(resolvedModel, {
              ...(u.input !== null ? { input: u.input } : {}),
              ...(u.output !== null ? { output: u.output } : {}),
              ...(u.cacheRead !== null ? { cacheRead: u.cacheRead } : {}),
              ...(u.cacheWrite !== null ? { cacheWrite: u.cacheWrite } : {}),
              ...(u.reasoning !== null ? { reasoning: u.reasoning } : {}),
            })
          : null
        const costUsd = u.costUsd ?? est?.costUsd ?? null
        const costBasis = u.costUsd !== null ? 'reported' : est ? 'estimated' : null
        const priceRef = est?.ref ?? null
        sqlRun(
          db,
          'INSERT OR IGNORE INTO usage (turn_id, agent_id, conversation_id, session_id, provider, model, call_kind, input, output, cache_read, cache_write, reasoning, context_tokens, cost_usd, cost_basis, price_ref, at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          turnKey,
          c?.agent_id ?? null,
          convId,
          prov,
          resolvedModel,
          'agent',
          u.input,
          u.output,
          u.cacheRead,
          u.cacheWrite,
          u.reasoning,
          u.contextTokens,
          costUsd,
          costBasis,
          priceRef,
          parseTimestamp(u.at, now),
        )
        extras.usage++
      }
    })
  }

  // --- (d) Notes, Kanban Cards, Vault Attachments, and Pending Vault Proposals -----------------------
  progress('notes')
  const noteScopes: Array<{ srcDir: string; srcScopeKey: string; scope: string; label: string; under: string }> = [
    { srcDir: path.join(snap.sourceDir, 'brain', 'personal', 'notes'), srcScopeKey: 'personal', scope: 'geral', label: 'geral', under: '' },
  ]
  for (const p of state.projects) {
    const mapped = projectMap.get(p.projectId)
    noteScopes.push({
      srcDir: path.join(snap.sourceDir, 'brain', 'projects', p.projectId, 'notes'),
      srcScopeKey: p.projectId,
      scope: mapped ?? 'geral',
      label: p.title || p.projectId,
      // A project that could not come still has its notes: they go to the general ones, in a folder with its name.
      under: mapped ? '' : `${(safeName((p.title || p.projectId).replace(/\.{2,}/g, '.').slice(0, 120)) ?? 'Projeto').replace(/[. ]+$/, '')}/`,
    })
  }
  const projectsDir = path.join(snap.sourceDir, 'brain', 'projects')
  const live = new Set(state.projects.map((p) => p.projectId))
  const gone = fs.existsSync(projectsDir)
    ? fs.readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !live.has(e.name) && walkMarkdown(path.join(projectsDir, e.name, 'notes')).length > 0).length
    : 0
  if (gone > 0) report.warnings.push(say('say.imp.goneNotes', { n: gone }))

  for (const ns of noteScopes) {
    const files = walkMarkdown(ns.srcDir)
    const vaultAtts = walkNoteFiles(ns.srcDir)
    const srcIdxPath = snap.vaultIndexPaths?.[ns.srcScopeKey]
    if (!files.length && !vaultAtts.length && !srcIdxPath) continue
    const destRoot = brainDir(chatsDir, ns.scope)
    fs.mkdirSync(destRoot, { recursive: true })
    let touched = false
    for (const rel of files) {
      const bucket = isKanbanRel(rel) ? report.kinds.cards : report.kinds.notes
      const itemLabel = `${ns.label}/${rel}`
      const srcPath = path.join(ns.srcDir, ...rel.split('/'))
      try {
        const buf = fs.readFileSync(srcPath)
        const srcHash = sha256Buf(buf)
        const noteKvKey = mapKey('note', `${ns.under ? ns.srcScopeKey : ns.scope}:${rel}`)
        const prev = kvGet<{ destPath: string; sha256: string }>(db, noteKvKey)
        // Not there any more: deleted, moved or renamed here, and it stays that way.
        if (prev && (prev.sha256 === srcHash || !fs.existsSync(prev.destPath))) {
          bucket.skipped++
          addReason(bucket, itemLabel, say(fs.existsSync(prev.destPath) ? 'say.imp.alreadyF' : 'say.imp.goneHere'))
          progress('notes', 1)
          continue
        }
        const desiredDest = path.join(destRoot, ...`${ns.under}${rel}`.split('/'))
        const resolved = uniqueImportNotePath(desiredDest, srcHash)
        if (resolved.identical) {
          tx(db, () => kvSet(db, noteKvKey, { destPath: resolved.path, sha256: srcHash }))
          bucket.skipped++
          addReason(bucket, itemLabel, say('say.imp.sameFile'))
        } else {
          writeWhole(resolved.path, buf)
          tx(db, () => kvSet(db, noteKvKey, { destPath: resolved.path, sha256: srcHash }))
          bucket.imported++
          touched = true
        }
      } catch (e) {
        fail(bucket, itemLabel, e instanceof Error ? e.message : String(e))
      }
      progress('notes', 1)
    }
    for (const rel of vaultAtts) {
      const srcPath = path.join(ns.srcDir, ...rel.split('/'))
      try {
        const buf = fs.readFileSync(srcPath)
        const srcHash = sha256Buf(buf)
        const attKvKey = mapKey('note_att', `${ns.under ? ns.srcScopeKey : ns.scope}:${rel}`)
        const prev = kvGet<{ destPath: string; sha256: string }>(db, attKvKey)
        // Not there any more: deleted, moved or renamed here, and it stays that way.
        if (prev && (prev.sha256 === srcHash || !fs.existsSync(prev.destPath))) continue
        const desiredDest = path.join(destRoot, ...`${ns.under}${rel}`.split('/'))
        const resolved = uniqueImportNotePath(desiredDest, srcHash)
        if (resolved.identical) {
          tx(db, () => kvSet(db, attKvKey, { destPath: resolved.path, sha256: srcHash }))
        } else {
          writeWhole(resolved.path, buf)
          tx(db, () => kvSet(db, attKvKey, { destPath: resolved.path, sha256: srcHash }))
          extras.noteAttachments++
        }
      } catch {
        report.warnings.push(say('say.imp.noteFile', { name: `${ns.label}/${rel}` }))
      }
    }
    let vault: ReturnType<typeof openVault> | null = null
    if (touched) {
      try {
        vault = openVault({ data: dataDir, chats: chatsDir }, ns.scope)
        vault.sync()
      } catch (e) {
        report.warnings.push(say('say.imp.noteIndex', { name: ns.label, why: e instanceof Error ? e.message : String(e) }))
      }
    }
    if (srcIdxPath && fs.existsSync(srcIdxPath)) {
      try {
        const pendingProposals = readVaultProposals(srcIdxPath)
        if (pendingProposals.length > 0) {
          vault ??= openVault({ data: dataDir, chats: chatsDir }, ns.scope)
          for (const prop of pendingProposals) {
            const notePath = `${ns.under}${prop.path}`
            const propKvKey = mapKey('proposal', `${ns.under ? ns.srcScopeKey : ns.scope}:${prop.id}`)
            if (kvGet<number>(db, propKvKey) !== undefined) continue
            const dup = vault.db
              .prepare("SELECT id FROM proposals WHERE status = 'pending' AND path = ? AND content = ?")
              .get(notePath, prop.content) as { id?: number } | undefined
            if (dup?.id !== undefined) {
              tx(db, () => kvSet(db, propKvKey, Number(dup.id)))
              continue
            }
            const mappedConvId = prop.threadId ? (kvGet<string>(db, mapKey('chat', prop.threadId)) ?? null) : null
            const newPropId = Number(
              vault.db
                .prepare(
                  'INSERT INTO proposals (path, content, base_hash, agent_id, task_id, conversation_id, message_id, status, created_at) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?)',
                )
                .run(notePath, prop.content, prop.baseHash, prop.agentId, mappedConvId, 'pending', prop.createdAt)
                .lastInsertRowid,
            )
            tx(db, () => kvSet(db, propKvKey, newPropId))
            extras.vaultProposals++
          }
        }
      } catch {
        if (!report.warnings.includes(say('say.imp.proposalsUnread'))) report.warnings.push(say('say.imp.proposalsUnread'))
      }
    }
    await yieldEventLoop()
  }

  try {
    extras.noteVersions = bringNoteVersions(db, { dataDir, chatsDir }, (scope) => snap.vaultIndexPaths?.[scope], snap.tmpDir)
  } catch {
    report.warnings.push(say('say.imp.versionsUnread'))
  }

  // --- (e) Memory Facts ------------------------------------------------------------------------------
  progress('memory')
  if (snap.memoryDbPath && fs.existsSync(snap.memoryDbPath)) {
    let sourceFacts: SourceMemoryFact[] = []
    try {
      sourceFacts = readMemoryDb(snap.memoryDbPath, snap.tmpDir)
    } catch (e) {
      fail(report.kinds.memory, 'memory.sqlite', e instanceof Error ? e.message : String(e))
    }
    if (sourceFacts.length > 0) {
      // Import essential/pinned facts first and honor higher production memoryCap so no personal facts are dropped.
      const brainCapRaw = fullSettings.brainSettings?.memoryCap
      const brainCap = typeof brainCapRaw === 'number' && Number.isFinite(brainCapRaw) ? Math.trunc(brainCapRaw) : PERSONAL_MEMORY_CAP
      const mem = openMemory(dataDir)
      const importCap = Math.max(PERSONAL_MEMORY_CAP, brainCap, mem.list().length + sourceFacts.length) // the ones already here do not push any out
      const orderedFacts = [...sourceFacts].sort((a, b) => Number(b.essential) - Number(a.essential))
      const noted: { key: string; line: string }[] = []
      for (const f of orderedFacts) {
        const clean = f.text.trim().replace(/\s+/g, ' ')
        const key = mapKey('memory', sha256Buf((f.bot ? `${f.bot}\n` : '') + clean.toLowerCase()))
        if (kvGet<number>(db, key) !== undefined) {
          report.kinds.memory.skipped++
          addReason(report.kinds.memory, clean.slice(0, 80), say('say.imp.alreadyF'))
          progress('memory', 1)
          continue
        }
        const secret = findSecrets(clean, 'memory').length > 0
        if (f.bot && !secret) {
          noted.push({ key, line: `- (bot ${f.bot}) ${clean}` })
          progress('memory', 1)
          continue
        }
        try {
          if (secret) throw new KnowledgeError('secret', 422, { code: 'brain_secret' })
          const added = mem.add({ text: clean, author: { kind: f.authorKind }, essential: f.essential, createdAt: parseTimestamp(f.createdAt, clock.now()) }, importCap)
          tx(db, () => kvSet(db, key, added.id))
          report.kinds.memory.imported++
        } catch (e) {
          if (e instanceof KnowledgeError && e.status === 409) {
            report.kinds.memory.skipped++
            if (e.message.includes('already remembered')) {
              tx(db, () => kvSet(db, key, -1))
              addReason(report.kinds.memory, clean.slice(0, 80), say('say.imp.sameFact'))
            } else {
              addReason(report.kinds.memory, clean.slice(0, 80), say('say.imp.memoryFull'))
            }
          } else if (e instanceof KnowledgeError && e.extra.code === 'brain_secret') {
            fail(report.kinds.memory, say('say.imp.secret'), say('say.imp.secretWhy'))
          } else if (e instanceof KnowledgeError) {
            noted.push({ key, line: `- ${clean}` })
          } else {
            fail(report.kinds.memory, clean.slice(0, 80), e instanceof Error ? e.message : String(e))
          }
        }
        progress('memory', 1)
      }
      // A bot's own memories (its bot is not here) and facts this memory refuses, too long or worded as orders: kept to read.
      if (noted.length > 0) {
        const title = say('say.imp.oldMemories')
        const name = `${title}.md`
        try {
          const text = `# ${title}\n\n${say('say.imp.oldMemoriesText')}\n\n${noted.map((n) => n.line).join('\n')}\n`
          const dest = uniqueImportNotePath(path.join(brainDir(chatsDir, 'geral'), name), sha256Buf(text))
          if (!dest.identical) writeWhole(dest.path, text)
          tx(db, () => noted.forEach((n) => kvSet(db, n.key, -1)))
          openVault({ data: dataDir, chats: chatsDir }, 'geral').sync()
          report.kinds.memory.imported += noted.length
          report.warnings.push(say('say.imp.memoriesToNote', { n: noted.length, name: path.basename(dest.path, '.md') }))
        } catch (e) {
          fail(report.kinds.memory, name, e instanceof Error ? e.message : String(e), noted.length)
        }
      }
    }
  }
  await yieldEventLoop()

  // --- (f) Routines ----------------------------------------------------------------------------------
  progress('routines')
  const routineNotifyMap = readSourceRoutineNotify(snap.sourceDir)
  const defaultRoutineAgent = (): string => {
    const first = [...agentByProvider.values()][0]
    if (first) return first
    const existing = one<Agent>(db, 'SELECT * FROM agents WHERE archived_at IS NULL ORDER BY created_at, id LIMIT 1')
    if (existing) return existing.id
    return ensureAgent('claude')
  }

  const routineViewOf = (saved: Routine): RoutineView => ({
    id: saved.id,
    name: saved.name,
    conversationId: saved.conversation_id,
    prompt: saved.prompt,
    schedule: saved.schedule,
    quiet: !!saved.quiet,
    enabled: !!saved.enabled,
    nextAt: saved.next_at,
    lastAt: saved.last_at,
    skipped: saved.skipped,
    steps: JSON.parse(saved.steps) as FlowStep[],
    layout: JSON.parse(saved.layout) as FlowLayout,
    runs: [],
    notify: notifyViewOf(saved.notify),
    webhook: !!saved.webhook_token,
  })

  for (const rt of state.routines) {
    const label = rt.title || rt.taskId
    const notifyRaw = routineNotifyMap.get(rt.taskId) ?? null
    const existingId = kvGet<string>(db, mapKey('routine', rt.taskId))
    const existingRoutine = existingId ? one<Routine>(db, 'SELECT * FROM routines WHERE id = ?', existingId) : undefined
    if (existingId) {
      if (existingRoutine?.notify === null && notifyRaw !== null) {
        tx(db, () => {
          const w: W = { db, clock, now: clock.now() }
          patch(db, 'routines', existingId, { notify: notifyRaw })
          const saved = one<Routine>(db, 'SELECT * FROM routines WHERE id = ?', existingId)!
          emit(w, 'engine', 'routine.changed', { routine: routineViewOf(saved) })
        })
        extras.routineNotify++
      }
      report.kinds.routines.skipped++
      addReason(report.kinds.routines, label, say(existingRoutine ? 'say.imp.alreadyF' : 'say.imp.goneHere'))
      progress('routines', 1)
      continue
    }
    const prompt = rt.prompt.trim()
    if (!prompt) {
      fail(report.kinds.routines, label, say('say.imp.noPrompt'))
      progress('routines', 1)
      continue
    }
    const mappedProjectId = rt.projectId ? (projectMap.get(rt.projectId) ?? null) : null
    const prov = rt.provider || rt.fallbackProvider ? resolveRoutineProvider(rt, provCfg.instances) : null
    const unknownAi = !prov && !!(rt.provider || rt.fallbackProvider)
    const agentId = prov || unknownAi
      ? ensureAgent(prov ?? UNKNOWN_AI)
      : (mappedProjectId ? projectAgentFallback.get(mappedProjectId) : undefined) ?? defaultRoutineAgent()
    const sched = scheduleToCron(rt.scheduleJson)
    if (sched.warning) report.warnings.push(say('say.imp.routine', { name: label, why: sched.warning }))
    else if (sched.approximated) report.warnings.push(say('say.imp.routineNear', { name: label }))
    if (unknownAi) report.warnings.push(say('say.imp.routinePaused', { name: label, ai: rt.provider || rt.fallbackProvider || '' }))
    if (rt.checked) report.warnings.push(say('say.imp.routineCheck', { name: label }))
    const parsed = parseCron(sched.cron)
    if (!parsed) {
      fail(report.kinds.routines, label, say('say.imp.badCron', { cron: sched.cron }))
      progress('routines', 1)
      continue
    }

    try {
      tx(db, () => {
        const w: W = { db, clock, now: clock.now() }
        const routineId = randomUUID()
        const conversationId = `routine-${routineId}`
        const name = (rt.title || prompt.slice(0, 60)).trim()
        const createdAt = parseTimestamp(rt.createdAt, w.now)
        const lastAt = isSet(rt.lastRunAt) ? parseTimestamp(rt.lastRunAt, w.now) : null
        const project = mappedProjectId ? one<Project>(db, 'SELECT * FROM projects WHERE id = ?', mappedProjectId) : undefined
        const cwd = project?.folder ?? path.join(chatsDir, conversationId)
        if (!project) fs.mkdirSync(cwd, { recursive: true })

        insert(db, 'conversations', {
          id: conversationId,
          agent_id: agentId,
          title: name,
          cwd,
          created_at: createdAt,
          project_id: mappedProjectId,
          worktree: null,
          channel: null,
        })
        emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(db, conversationId)!) })

        const steps: FlowStep[] = [{ id: 's1', kind: 'agent', prompt }]
        const enabled = rt.enabled && !unknownAi && !rt.checked ? 1 : 0
        const nextAt = enabled && !sched.webhookOnly ? nextRun(parsed, w.now) : null
        insert(db, 'routines', {
          id: routineId,
          name,
          conversation_id: conversationId,
          prompt,
          schedule: sched.cron,
          quiet: 0,
          enabled,
          next_at: nextAt,
          last_at: lastAt,
          steps: JSON.stringify(steps),
          layout: '{}',
          created_at: createdAt,
          notify: notifyRaw,
          webhook_token: rt.webhookToken,
        })
        const saved = one<Routine>(db, 'SELECT * FROM routines WHERE id = ?', routineId)!
        emit(w, 'engine', 'routine.changed', { routine: routineViewOf(saved) })
        kvSet(db, mapKey('routine', rt.taskId), routineId)
      })
      if (notifyRaw !== null) extras.routineNotify++
      report.kinds.routines.imported++
    } catch (e) {
      fail(report.kinds.routines, label, e instanceof Error ? e.message : String(e))
    }
    progress('routines', 1)
  }
  await yieldEventLoop()

  // --- (g) Settings, Keybindings, Themes, and Peer Environments --------------------------------------
  progress('settings')
  report.settings = { ...(!importedBefore && fullSettings.basic), ...screenChoices(fullSettings) } // a later import never changes what was chosen here since
  const keybindings = readSourceKeybindings(snap.sourceDir)
  const themeFiles = readSourceThemeFiles(snap.sourceDir)

  tx(db, () => {
    const w: W = { db, clock, now: clock.now() }
    const cur = kvGet<Partial<Settings>>(db, KV.settings) ?? {}
    const curPrefs: Record<string, SettingValue> = isObj(cur.prefs) ? { ...(cur.prefs as Record<string, SettingValue>) } : {}
    let settingsChanged = false

    const next: Partial<Settings> = { ...cur }
    if (fullSettings.basic.lang && cur.lang === undefined) {
      next.lang = fullSettings.basic.lang as Lang
      settingsChanged = true
    }
    if (fullSettings.worktreePrefix && !cur.worktreePrefix) {
      next.worktreePrefix = fullSettings.worktreePrefix
      settingsChanged = true
    }
    if (!importedBefore) for (const [k, v] of Object.entries(fullSettings.envPrefs)) {
      if (!Object.hasOwn(curPrefs, k)) {
        curPrefs[k] = v
        extras.settingsPrefs++
        settingsChanged = true
      }
    }
    if (settingsChanged) {
      next.prefs = curPrefs
      const merged: Settings = { ...DEFAULT_SETTINGS, ...next, prefs: curPrefs }
      kvSet(db, KV.settings, next)
      const worktrees = path.join(path.dirname(chatsDir), 'worktrees')
      emit(w, 'engine', 'settings.changed', { settings: settingsView(merged, worktrees) })
    }

    if (Object.keys(fullSettings.clientPrefs).length > 0 && kvGet(db, `${KV_PREFIX}client_settings`) === undefined) {
      kvSet(db, `${KV_PREFIX}client_settings`, fullSettings.clientPrefs)
    }
    if (fullSettings.brainSettings && kvGet(db, `${KV_PREFIX}brain_settings`) === undefined) {
      kvSet(db, `${KV_PREFIX}brain_settings`, fullSettings.brainSettings)
    }
    if (fullSettings.favorites.length > 0 && kvGet(db, `${KV_PREFIX}model_favorites`) === undefined) {
      kvSet(db, `${KV_PREFIX}model_favorites`, fullSettings.favorites)
    }
    if (Object.keys(fullSettings.extraSettings).length > 0 && kvGet(db, `${KV_PREFIX}extra_settings`) === undefined) {
      kvSet(db, `${KV_PREFIX}extra_settings`, fullSettings.extraSettings)
    }
    if (keybindings.length > 0 && kvGet(db, mapKey('keybindings', 'v1')) === undefined) {
      if (kvGet(db, 'keybindings') === undefined) kvSet(db, 'keybindings', keybindings)
      kvSet(db, mapKey('keybindings', 'v1'), keybindings.length)
      extras.keybindings = keybindings.length
    }
    if (state.peerEnvironments.length > 0 && kvGet(db, mapKey('peer_environments', 'v1')) === undefined) {
      kvSet(db, `${KV_PREFIX}peer_environments`, state.peerEnvironments)
      kvSet(db, mapKey('peer_environments', 'v1'), state.peerEnvironments.length)
      extras.peerEnvironments = state.peerEnvironments.length
    }
  })

  if (themeFiles.length > 0) {
    const destThemesDir = path.join(dataDir, 'themes')
    for (const fileName of themeFiles) {
      const srcPath = path.join(snap.sourceDir, 'themes', fileName)
      try {
        const buf = fs.readFileSync(srcPath)
        const srcHash = sha256Buf(buf)
        const kvKey = mapKey('theme', fileName)
        const prev = kvGet<{ destPath: string; sha256: string }>(db, kvKey)
        if (prev && (prev.sha256 === srcHash || !fs.existsSync(prev.destPath))) continue
        const resolved = uniqueImportNotePath(path.join(destThemesDir, fileName), srcHash)
        if (resolved.identical) {
          tx(db, () => kvSet(db, kvKey, { destPath: resolved.path, sha256: srcHash }))
        } else {
          writeWhole(resolved.path, buf)
          tx(db, () => kvSet(db, kvKey, { destPath: resolved.path, sha256: srcHash }))
          extras.themes++
        }
      } catch {
        report.warnings.push(say('say.imp.theme', { name: fileName }))
      }
    }
  }

  report.warnings.push(...whatStayed(db, snap.sourceDir, state, fullSettings))
  report.finishedAt = clock.now()
  tx(db, () => {
    kvSet(db, KV_LAST_REPORT, report)
    kvSet(db, mapKey('complete_notes', 'v1'), 1)
  })
  onProgress?.({ step: '', done: total, total })
  return report
}

/** Choices that live on the person's screen, not in the engine: the app applies them once, where nothing was chosen yet. */
export function screenChoices(s: SourceSettingsFull): Pick<ImportSettingsResult, 'client' | 'favModels'> {
  return { ...(Object.keys(s.clientPrefs).length > 0 && { client: s.clientPrefs }), ...(s.favModels.length > 0 && { favModels: s.favModels }) }
}

/** What the person should know stayed behind, in plain words, and why the old folder must not go yet. */
function whatStayed(db: Db, sourceDir: string, state: SourceState, settings: SourceSettingsFull): string[] {
  const old = path.basename(sourceDir).toLowerCase() === 'userdata' ? path.dirname(sourceDir) : sourceDir
  const inside = (dirs: { d: string }[]): number => dirs.filter((x) => within(x.d, old)).length
  const chats = inside(many(db, 'SELECT cwd d FROM conversations WHERE deleted_at IS NULL'))
  const projects = inside(many(db, 'SELECT folder d FROM projects WHERE archived_at IS NULL'))
  const n = (sql: string): number => one<{ n: number }>(db, sql)?.n ?? 0
  const noCompare = n("SELECT count(*) n FROM checkpoints WHERE skip = 'imported' AND state = 'skipped'")
  const here = new Set(state.threads.map((t) => t.threadId))
  const loose = state.threads.filter((t) => { const p = subagentParentOf(t, state.subagentParents); return p !== null && !here.has(p) }).length
  const unused = Object.keys(settings.brainSettings ?? {}).length + Object.keys(settings.extraSettings).length
  const metas = n("SELECT count(*) n FROM kv WHERE key LIKE 'import:project_meta:%'")
  return [
    chats + projects > 0 && say('say.imp.keepFolder', { chats, projects, folder: old }),
    state.leftOut.reasoning + state.leftOut.notices > 0 && say('say.imp.leftOut', state.leftOut),
    noCompare > 0 && say('say.imp.noCompare', { n: noCompare }),
    loose > 0 && say('say.imp.loose', { n: loose }),
    metas > 0 && say('say.imp.projectExtras', { n: metas }),
    unused > 0 && say('say.imp.unused', { n: unused }),
    settings.idleCompaction && say('say.imp.idleCompaction'),
  ].filter((x): x is string => !!x)
}

// --- Background job runner & HTTP routes -------------------------------------------------------------

const jobs = new Map<string, ImportStatus>()

function statusFor(dataDir: string, db: Db): ImportStatus {
  const cur = jobs.get(dataDir)
  if (cur) return cur
  const last = kvGet<ImportReport>(db, KV_LAST_REPORT)
  return { phase: 'idle', step: '', done: 0, total: 0, ...(last ? { report: last } : {}) }
}

export const importRoutes: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/import\/detect$/,
    run: async (c, _r, url) => {
      const custom = url.searchParams.get('path') ?? undefined
      return { status: 200, body: detect(c.db, custom, path.join(c.dirs.data, 'import-look')) }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/import\/run$/,
    run: async (c, _r, _u, _m, body) => {
      const b = isObj(body) ? body : {}
      const rawPath = typeof b.path === 'string' && b.path.trim() ? b.path.trim() : defaultSourceDir()
      const sourceDir = path.resolve(rawPath)
      if (!fs.statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory()) {
        return { status: 400, body: { error: 'source_not_found' } }
      }
      const key = c.dirs.data
      const cur = jobs.get(key)
      if (cur?.phase === 'running') {
        return { status: 409, body: { error: 'already_running' } }
      }
      const initial: ImportStatus = { phase: 'running', step: 'snapshot', done: 0, total: 1 }
      jobs.set(key, initial)
      const clock = c.engine.clock ?? systemClock

      void (async () => {
        let snap: ImportSnapshot | null = null
        try {
          clearImportCopy(c.dirs.data)
          snap = snapshot(sourceDir, importCopyDir(c.dirs.data))
          const report = await run(snap, {
            db: c.db,
            clock,
            dataDir: c.dirs.data,
            chatsDir: c.dirs.chats,
            git: c.git,
            onProgress: (p) => {
              jobs.set(key, { phase: 'running', step: p.step, done: p.done, total: p.total })
            },
          })
          const finalTotal = Math.max(1, jobs.get(key)?.total ?? 1)
          jobs.set(key, { phase: 'done', step: '', done: finalTotal, total: finalTotal, report })
          void c.engine.refreshProviders?.().catch(() => {})
        } catch (e) {
          const prev = jobs.get(key)
          jobs.set(key, {
            phase: 'error',
            step: prev?.step ?? '',
            done: prev?.done ?? 0,
            total: prev?.total ?? 0,
            error: e instanceof Error ? e.message : String(e),
          })
        } finally {
          clearImportCopy(c.dirs.data)
        }
      })()

      return { status: 200, body: initial }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/import\/status$/,
    run: async (c) => ({ status: 200, body: statusFor(c.dirs.data, c.db) }),
  },
]
