// Shared types for importing data from the previous production app (<home>/.t3/userdata).
// Pure types and helpers: no Node imports, shared by engine/importer.ts and the UI.

export type ImportKind =
  | 'projects'
  | 'agents'
  | 'chats'
  | 'messages'
  | 'attachments'
  | 'notes'
  | 'cards'
  | 'memory'
  | 'routines'

export const IMPORT_KINDS: readonly ImportKind[] = [
  'projects',
  'agents',
  'chats',
  'messages',
  'attachments',
  'notes',
  'cards',
  'memory',
  'routines',
]

export interface ImportCounts {
  projects: number
  chats: number
  messages: number
  attachments: number
  notes: number
  cards: number
  memory: number
  routines: number
}

export interface ImportReason {
  item: string
  reason: string
  /** It did not come (a reason without this explains something skipped). */
  failed?: true
}

export interface ImportKindReport {
  imported: number
  skipped: number
  failed: number
  reorganized?: number
  reasons: ImportReason[]
}

export interface ImportSettingsResult {
  theme?: 'system' | 'light' | 'dark'
  lang?: 'pt-BR' | 'en'
  /** Device settings (shared/settingsDefs.ts, scope client) and starred models ('provider:model'). */
  client?: Record<string, boolean | number | string>
  favModels?: string[]
}

export interface ImportExtras {
  accounts: number
  providerInstances?: number
  prs: number
  reviewGuides: number
  prViewed: number
  checkpoints: number
  usage: number
  keybindings: number
  noteAttachments: number
  themes: number
  peerEnvironments: number
  settingsPrefs: number
  routineNotify: number
  vaultProposals: number
  noteVersions?: number
}

export interface ImportReport {
  sourceDir: string
  startedAt: number
  finishedAt: number
  kinds: Record<ImportKind, ImportKindReport>
  warnings: string[]
  settings: ImportSettingsResult
  extras?: ImportExtras
}

export interface ImportDetect {
  found: boolean
  path: string
  counts: ImportCounts
  warnings: string[]
  importedBefore: boolean
}

export type ImportPhase = 'idle' | 'running' | 'done' | 'error'
export type ImportStep = '' | 'snapshot' | 'projects' | 'agents' | 'chats' | 'notes' | 'memory' | 'routines' | 'settings'

export interface ImportStatus {
  phase: ImportPhase
  step: ImportStep
  done: number
  total: number
  error?: string
  report?: ImportReport
}

export function emptyCounts(): ImportCounts {
  return { projects: 0, chats: 0, messages: 0, attachments: 0, notes: 0, cards: 0, memory: 0, routines: 0 }
}

export function totalImportCounts(c: ImportCounts): number {
  return c.projects + c.chats + c.messages + c.attachments + c.notes + c.cards + c.memory + c.routines
}

/**
 * Whether first launch should automatically run the previous-version importer.
 * True only when production data is found, has never been imported before, has at least one item,
 * the person has not moved past the step, and no import is already running, finished, or failed.
 */
export function shouldAutoImport(
  detect: ImportDetect | null,
  status: ImportStatus | null,
  interacted: boolean,
): boolean {
  if (interacted || !detect || !detect.found || detect.importedBefore) return false
  if (totalImportCounts(detect.counts) <= 0) return false
  if (status && status.phase !== 'idle') return false
  return true
}

/** Clamped 0..100 integer progress percentage for an ImportStatus. */
export function importProgressPercent(status: ImportStatus | null): number {
  if (!status || status.total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((100 * status.done) / status.total)))
}
