// What the engine shows the UI (HTTP JSON, snapshot, SSE event data). Pure types plus a few constants:
// no node types and nothing from engine/, because the UI compiles this file too. engine/model.ts re-exports it.
import type { Lang } from './i18n/index.js'
import type { NotifyTarget, NotifyWhen } from './routineNotify.js'
import { guestMessage } from './guestMessage.js'

export type ProviderId = 'claude' | 'codex' | 'opencode' | 'gemini' | 'openai'
  | 'cursor' | 'copilot' | 'grok' | 'kiro' | 'antigravity' | 'qwen' | 'goose' | 'auggie' | 'droid' // ACP CLIs
export const PROVIDERS: readonly ProviderId[] = ['claude', 'codex', 'opencode', 'gemini', 'cursor', 'copilot', 'grok', 'kiro', 'antigravity',
  'qwen', 'goose', 'auggie', 'droid', 'openai']
export type Level = 'ask' | 'edits' | 'full' // default 'ask'; 'full' only by the person's choice
export type ToolKind = 'read' | 'command' | 'file_change' | 'mcp' | 'subagent' | 'other'

export type DeliveryState = 'queued' | 'starting' | 'running' | 'done' | 'failed' | 'interrupted' | 'cancelled'
export type DeliveryKind = 'message' | 'continue' | 'compact'
export type TurnState = 'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'interrupted'
export type TurnKind = 'normal' | 'continue' | 'retry' | 'fallback' | 'compact'
export type AttentionState = 'pending' | 'answered' | 'expired' | 'cancelled'
export type AttentionKind = 'approval' | 'question'
export type HoldReason = 'lane_busy' | 'rest' | 'steer_failed' | 'stopped'
  | 'editing' /* the person is editing it: its lane waits until hold_until */
  | 'no_ai' /* bot has no AI chosen yet */
export type DeliveryReason = 'stopped' | 'steered' | 'uncertain' | 'cut' | 'continue_limit' | 'acted' | 'retry_spent'
  | 'closed' | 'exhausted' | 'superseded' | 'empty_answer'
export type TurnEndReason = 'stopped' | 'steered' | 'killed' | 'cut' | 'never_sent' | 'uncertain' | 'stalled' | 'lost'
  | 'quiet' /* only while stopping: this task's end is not told to the chat that asked */
export type SessionRetiredReason = 'session_lost' | 'context_overflow' | 'compact_handoff' | 'stateless_repeat' | 'archived'
  | 'drain_timeout' | 'cleared'
export type CallKind = 'agent' | 'continue' | 'retry' | 'fallback' | 'compact' | 'platform' // usage.call_kind
export type MessageAuthor = 'person' | 'agent' | 'system'
export type MessageKind = 'text' | 'handoff' | 'notice' | 'continue'
export type MessageStatus = 'streaming' | 'done' | 'interrupted' | 'failed'
export type RestReason = 'limit' | 'billing' | 'rate' | 'auth' | 'no_start' | 'network' | 'stalled' | 'provider'

export type FailureClass = 'limit' | 'billing' | 'rate' | 'auth' | 'network' | 'no_start' | 'model_missing'
  | 'context_overflow' | 'too_many_files' | 'session_lost' | 'stalled' | 'crashed' | 'provider' | 'refused' | 'protocol' | 'other'
  | 'empty_answer' /* a bot turn ended with no text and no NO_REPLY */
export type Failure = { class: FailureClass; message: string /* redacted, <= MAX.failureMessage */; code?: string /* <= 128 */
  resetsAt?: number; source: 'protocol' | 'status' | 'text' }

export type NoticeCode = 'fallback' | 'back' | 'rest' | 'exhausted' | 'uncertain' | 'cut_attention'
  | 'cut_off' | 'continue_limit' | 'acted' | 'retry_spent' | 'limit' | 'max_tokens' | 'max_steps' | 'model_refused' | 'version_untested' | 'recovered'
  | 'rewound' /* {files 0|1, batchId} */ | 'forked' /* {from, title, n} */ | 'worktree' /* {branch, base, path, deps 0|1} */
  | 'same_file' /* {file, name, chat}: another AI changed the same file while this one worked */
  | 'prWake' /* {pr}: a text message, the news of the chat's pull request */ | 'prPaused' /* {n} */
  | 'botCreated' /* by an AI */ | 'botAdded' | 'botRemoved' /* {agentId, name} */ | 'botNoAnswer' /* {names}: bots another bot called that did not answer it */
  | 'background' /* {what?}: work left running ended, the agent went on by itself */ | 'backgroundFailed' /* {what} */ | 'backgroundCut' /* the agent got less access */
  | 'compacted' /* {turn, before?, after?, note? + scope? | private? | unsaved?, memo?} */ | 'compact_failed' /* {note?} */ | 'compact_unsaved'
export type Notice = { code: NoticeCode; params?: Record<string, string | number> } // text via i18n, never stored

/** "Confiar nesta pasta": what a project's own Claude settings would run by themselves. ask = the person has not said; off = chose to go on without. */
export type TrustItem = { id: string; kind: 'hook' | 'command' | 'env' | 'plugin' | 'skill' | 'allow' | 'setting' | 'other'; text: string }
export type FolderTrust = { folder: string; state: 'ok' | 'ask' | 'off'; items: TrustItem[] }

export type Caps = {
  verified: boolean // a real first-turn recording exists; else the UI says "não verificado"
  resume: boolean
  steer: 'native' | 'tool' | 'restart' // restart = interrupt, then a new turn first; tool = native only while a tool runs
  interruptAck: boolean // the ack is NOT the end
  approvals: boolean // structured requests arrive; false => only the level's sandbox
  compact: 'native' | 'handoff' // handoff = retire the session, no model call
  compactSummary?: true // its compaction reports the summary it wrote (end.summary)
  usage: 'per_turn' | 'cumulative' | 'none'
  effort: boolean
  process: 'per_lane' | 'per_folder_level' | 'none'
  respawnOn: Array<'model' | 'level' | 'effort' | 'plan' | 'untrusted'> // fixed at spawn: changed => close + resume
  wakes?: true // work it left in the background makes it go on by itself when that ends
  // ponytail: optional so every existing Caps literal still compiles; absent = false.
  plan?: boolean // plan-only turns (message.send {plan})
  questions?: boolean // structured questions arrive (attention kind 'question')
  chatOnly?: boolean // text only: no tools, no file edits, no commands
}

export type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number
  costUsd?: number; costBasis?: 'reported' | 'estimated' | 'local'; contextTokens?: number; contextWindow?: number
  cacheTtlMs?: number; model?: string /* the resolved model id the provider reported (prices key) */ } // undefined = unknown, never 0

/** The settings the UI reads and writes. */
// E3 fields marked "engine: always" are optional only so literals written before them still compile; the engine always sets them.
export type ViewSettings = { continueCutTurns: boolean; lang: Lang
  worktreePrefix?: string /* engine: always */; worktreesDir?: string /* read-only; engine: always */
  prefs?: Record<string, boolean | number | string> /* environment settings of the Settings pages; only what was changed; engine: always */ }

export const MAX = {
  flushBytes: 8_192,
  sseBacklog: 10_000, // further behind -> event: reset
  sseBufferBytes: 1_048_576, // slow client dropped
  continues: 3, // per lane within MS.continueWindow
  retrying: 3,
  runningEffects: 8,
  warm: 3, // AIs open ahead of a message, at once
  keptServers: 5, // idle chats kept open for a server their AI started
  instructionsBytes: 8_192,
  personaChars: 2_048,
  textBytes: 262_144,
  bodyBytes: 1_048_576,
  stderrTail: 2_048,
  failureMessage: 4_096,
  cutNoteItems: 10,
  cutNoteChars: 160,
  fallbacks: 3,
  compactChipTokens: 20_000,
  toolInput: 8_192, // stored tool input (pretty JSON), redacted
  toolOutput: 8_192, // stored tool output tail, redacted
  attachBytes: 500 * 2 ** 20, // one file
  attachImageBytes: 30 * 2 ** 20, // one image
  searchQuery: 200,
  searchHits: 1_000,
  comments: 20, // line comments in one draft
  commentBytes: 2_000,
  snippetLines: 20,
  questions: 32, // per question request
  questionOptions: 9,
  fieldOptions: 100, // choices of one field of a connector's form
  questionText: 2_000,
  questionLabel: 120,
  todos: 50,
  answerBytes: 2_000, // free text of one answer
  worktreePrefix: 40,
  flowSteps: 20,
  stepResult: 2_000, // what a step hands the next and shows on its node; the whole reply stays in the conversation
} as const

// --- views ------------------------------------------------------------------------------------------

export type AttachmentView = { id: string; name: string; size: number; mime: string; messageId: string | null; createdAt: number
  missing?: true }
export type MessageAuthorDevice = { id: string; name: string; role: DeviceRole }
export type MessageView = { n: number; id: string; author: MessageAuthor; agentId: string | null; kind: MessageKind
  text: string; meta: Record<string, unknown>; status: MessageStatus; rev: number; turnId: string | null; createdAt: number
  attachments: AttachmentView[]
  authorDevice?: MessageAuthorDevice /* present only when sent by a paired device (cookie auth) */
  steered?: 'native' | 'restart' /* sent with "Guiar agora": into the running turn, or by restarting it */
  qpos?: number /* its delivery's queue position: a batch's messages follow it */
  turnStart?: true /* the first message a turn delivered: "Editar a partir daqui" */
  deliveredIn?: string /* the first turn that took it (person messages): it reads right before that turn, not its retry */ }
export type QueueItemView = { deliveryId: string; messageId: string | null; agentId?: string /* engine: always */; kind: DeliveryKind; state: DeliveryState
  holdReason: HoldReason | null; holdUntil: number | null; reason?: DeliveryReason | null; turnId?: string | null
  mode: 'queue' | 'steer'; pos: number; plan: boolean; front?: true /* runs before the rest (absent = false) */
  steered?: 'native' | 'restart' /* once it is in a turn: how it steered (same rule as MessageView.steered) */
  firstTurnId?: string /* the first turn that took it, when a retry or fallback moved it on (MessageView.deliveredIn) */ }
export type TodoView = { text: string; state: 'pending' | 'active' | 'done' }
export type TurnView = { id: string; state: TurnState; provider: ProviderId; model: string | null; agentId?: string /* engine: always */; kind: TurnKind
  level: Level; slow: boolean; endReason?: TurnEndReason | null; failure?: Failure | null
  plan?: boolean /* engine: always */; todos?: TodoView[] | null /* engine: always */
  quietSince?: number | null /* last provider frame while 90 s quiet (turn.quiet, snapshot) */ }
export type QuestionView = { id: string; header?: string; text: string; options: { label: string; description?: string }[]; multi: boolean
  /* a field of a connector's form: its value goes to the connector, not to the AI ('boolean': the options are 'true' and 'false') */
  field?: 'text' | 'number' | 'integer' | 'choice' | 'boolean'; required?: true }
export type AnswerView = { id: string /* QuestionView.id */; choices: string[] /* option labels */; text?: string }
/** What "allow in this chat" covers: one command (more: also longer ones that start with it), changing files of the folder, opening
 *  one site, searching the web. */
export type GrantView = { kind: 'command' | 'edits' | 'site' | 'search'; text?: string; more?: true }
export type AttentionView = { id: string; turnId: string; kind: AttentionKind; summary: string; options: string[]
  state: AttentionState; decision?: 'allow' | 'deny' | null; expiresAt: number; note: string | null; decidedBy: 'person' | null
  createdAt?: number /* engine: always */
  closedAt: number | null; toolId: string | null
  detail: { tool?: string; input?: unknown; starts?: string /* the command start the AI's own program offers to allow */ } /* redacted */
  grant?: GrantView /* allowed for the whole chat and not taken back (ADR-058) */
  level?: Level /* its turn's; engine: always */
  ownerOnly?: true /* asked by the app itself: a guest never answers it, not even in a turn of their own AI */
  questions?: QuestionView[] /* kind 'question' */; answers?: AnswerView[] /* once answered */ }
export type SessionView = { id: string; provider: ProviderId; model: string | null; state: 'open' | 'retired'
  contextTokens: number | null; contextWindow: number | null; compactChip: { tokens: number } | null }
export type RestView = { provider: ProviderId; accountId?: string | null /* null = default login; engine: always */; model: string; reason: RestReason; until: number }
export type AgentView = { id: string; name: string; instructions: string; provider: ProviderId | ''; model: string | null
  effort: string | null; level: Level; fallbacks: { provider: ProviderId; model?: string }[]
  endpoint: string | null; apiKeyEnv: string | null /* a NAME, never a value */; archived: boolean; color: number /* 1-8 */
  accountId?: string | null /* null = the provider's default login; engine: always */
  persona?: string | null /* bots: JSON { template, avatar }; null = a plain agent; engine: always */
  peer?: { personId: string; name: string } | null /* a share guest's AI: its turns run on their machine; engine: always */ }
export type ConversationView = { id: string; agentId: string; title: string; cwd: string; archived: boolean
  projectId: string | null; readN: number; worktree?: { branch: string; base: string; path: string } | null /* engine: always */
  channel?: string | null /* channels: JSON {name, members} | {of} | {worker_of, task}; engine: always */
  pinnedAt?: number | null /* epoch ms when pinned; engine: always */
  deleted?: boolean /* true = soft-deleted and hidden; engine: always */
  model?: string | null /* this conversation's own model (overrides the agent's); engine: always */
  provider?: ProviderId | null /* this conversation's own provider (overrides the agent's); engine: always */
  accountId?: string | null /* this conversation's own account (overrides the agent's); engine: always */
  snoozedUntil?: number | null /* epoch ms the conversation is snoozed until (the client decides if that is still ahead); engine: always */
  snoozedAt?: number | null /* when it was snoozed; engine: always */
  importedAt?: number | null /* imported from the production app at this time: auto-settle counts idle time from here at the earliest; engine: always */
  settledAt?: number | null /* settled explicitly; new activity after it brings it back; engine: always */
  autoSettle?: boolean /* false = per-conversation opt-out of auto-settle; engine: always */
  titlePending?: boolean /* true = title regeneration queued or running; engine: always */ }
export type TeamMember = { id?: string /* unique node id in the org chart; defaults to agentId */; agentId: string
  name?: string | null; provider?: ProviderId | null; accountId?: string | null
  model?: string | null; level?: Level | null; role?: string | null
  owner?: string | null /* 'local' or omitted = local person; guest identifier when a shared project has guests */ }
/** The icons a team can wear (drawn by ui/src/TeamIcon.tsx). */
export const TEAM_ICONS = ['team', 'code', 'product', 'writing', 'data', 'support', 'compare', 'design', 'launch', 'shield'] as const
export type TeamIconId = (typeof TEAM_ICONS)[number]
export type TeamEdge = { from: string; to: string }
export type TeamLayout = Record<string, { x: number; y: number }>
export type TeamConfig = { leaderId: string | null; members: TeamMember[]; edges?: TeamEdge[]; layout?: TeamLayout
  name?: string; icon?: TeamIconId }
export type ProjectView = { id: string; name: string; folder: string; archived: boolean
  team?: TeamConfig | null /* project team override; null = inherits personal default; engine: always */ }
/** An extra login for a provider (the default one is the CLI's own). login/plan come from the CLI's status command. */
export type AccountView = { id: string; provider: ProviderId; label: string; folder: string /* its own CLI home */; login: 'ok' | 'no' | 'unknown'; plan: string | null
  email?: string | null /* authenticated account e-mail, never a token; engine: always */
  enabled?: boolean /* off: not offered in the pickers, never picked by load balancing; engine: always */
  color?: string | null /* accent colour #rrggbb; engine: always */
  weight?: number /* load-balancing preference 100 | 50 | 25 | 0; engine: always */
  signingIn?: SignInView /* a login running now: the URL it printed, if any, and a one-time code on a server */
  limits?: LimitWindow[]
  limitsAt?: number /* when they were last read */ }
/** Which env var points a CLI at an account folder; providers without one have only their default login. */
// Checked against each CLI: gemini 0.66 reads GEMINI_CLI_HOME as its home (~/.gemini under it); opencode 1.19 keeps its logins
// under XDG_DATA_HOME (opencode auth list showed the account's own auth.json).
export const ACCOUNT_ENV: Partial<Record<ProviderId, string>> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', gemini: 'GEMINI_CLI_HOME',
  opencode: 'XDG_DATA_HOME', antigravity: 'GEMINI_HOME' }
/** One step of a routine's flow, after its trigger. Agent steps run in the routine's conversation, each fed the previous result. */
export type FlowStep = { id: string } & (
  | { kind: 'agent'; prompt: string; agentId?: string | null; provider?: ProviderId | null; accountId?: string | null; model?: string | null }
  | { kind: 'approval'; question: string } // the flow waits for the person
  | { kind: 'notify'; title: string }) // a system notification (and the result stays in the conversation)
export type StepState = 'pending' | 'running' | 'done' | 'waiting' | 'approved' | 'denied' | 'failed' | 'sent'
export type RunStepView = { state: StepState; result?: string /* agent reply, <= MAX.stepResult */; at?: number }
export type RunView = { id: string; state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped'; startedAt: number; endedAt: number | null
  step: number; steps: RunStepView[] }
export type FlowLayout = Record<string, { x: number; y: number }> // node id ('trigger' or a step id) -> canvas position
export type RoutineNotifyView = { target: NotifyTarget; on: NotifyWhen; host: string }
export type RoutineNotifyLast = { at: number; ok: boolean; detail?: string }
/** A scheduled flow into its own conversation. schedule: five-field cron in the engine machine's local time. */
export type RoutineView = { id: string; name: string; conversationId: string; prompt: string /* the first agent step's */; schedule: string
  quiet: boolean; enabled: boolean; nextAt: number | null; lastAt: number | null; skipped: number /* runs skipped while the last one was still busy */
  steps?: FlowStep[] /* engine: always */; layout?: FlowLayout /* engine: always */; runs?: RunView[] /* newest first, up to 10; engine: always */
  notify?: RoutineNotifyView | null /* engine: always; never the URL */; notifyLast?: RoutineNotifyLast
  webhook?: boolean /* engine: always; never the token */
  check?: RoutineCheckView | null /* engine: always, for the person only */ }
/** The command a person set to run before each scheduled run: whether the AI is worth starting. */
export type RoutineCheckView = { command: string; give: boolean /* what it printed goes to the AI */; off?: number /* it came with a restored copy: it waits for the person */
  log: RoutineCheckLog[] /* newest first, up to 10; the times it let the AI run are the runs themselves */ }
/** The same outcome several times in a row is one line: `n` times, from the first to the last. */
export type RoutineCheckLog = { state: 'skipped' | 'failed'; n: number; from: number; at: number; why?: 'exit' | 'timeout' | 'folder' | 'start' | 'confirm'; code?: number | null; text?: string }
/** What a check's exit says: 0 runs the AI, 1 with no error text skips quietly, anything else is a problem to show (and no AI runs). */
export type RoutineCheckResult = { state: 'passed' | 'skipped' | 'failed'; why?: RoutineCheckLog['why']; code?: number | null; text: string }
/** Quiet routines: the agent answers exactly this when there is nothing new; the run then counts as read. */
export const QUIET_MARK = '[sem novidades]'
/** Providers whose CLI supports plan-usage probing and rate-limit windows. */
export const USAGE_PROBE_PROVIDERS: readonly ProviderId[] = ['claude', 'codex', 'antigravity', 'opencode' /* its Go plan; the other models have none */]
/** One plan-usage window the provider reported (Claude five_hour/seven_day, Codex primary/secondary). */
export type LimitWindow = { mins: number /* window length: 300 = 5 h, 10080 = 7 d */; usedPercent: number; resetsAt: number | null
  label?: string /* a window of its own inside that length ("opus" in seven_day_opus); absent for the plain 5 h / weekly ones */ }
export type ProviderModelView = { id: string; name: string; description?: string
  /** Effort/thinking levels this model supports (from the session). Absent = follow provider caps.effort; [] = none. */
  efforts?: string[]
  /** Default effort level for this model, when reported by the session. */
  defaultEffort?: string }
/** What a provider's model list is made of besides what its CLI reports: own models added, built-in ones hidden, the order shown. */
export type ModelPrefs = { custom: { id: string; name: string }[]; hidden: string[]; order: string[] }
export const EMPTY_MODEL_PREFS: ModelPrefs = { custom: [], hidden: [], order: [] }
export const MODEL_PREFS_MAX = { custom: 50, hidden: 500, order: 500, name: 100, id: 200 } as const
export type InstallKind = 'npm' | 'self' | 'manager' | 'unknown'
export type ProviderStatus = { id: ProviderId; found: boolean; path: string | null; version: string | null
  pathError?: 'cli_path_missing' | 'cli_path_not_found' | 'cli_path_unusable' /* the custom binary (Settings) is invalid; path is the configured one */
  install?: InstallKind /* how the CLI was installed (from its resolved binary path); engine: when found */
  testedVersion: string | null; caps: Caps; status: 'ok' | 'missing' | 'needs_login' | 'unverified'; rests: RestView[]
  limits?: LimitWindow[] /* engine: always */
  limitsProbed?: boolean /* true once the initial usage probe finished */
  limitsAt?: number /* when the windows were last read; absent until the first read */
  login?: 'ok' | 'no' | 'unknown' /* the CLI's own status command; engine: always */
  account?: string | null /* "Team", "ChatGPT", "API"…: the plan or method; engine: always */
  email?: string | null /* authenticated account e-mail, never a token; engine: always */
  models?: ProviderModelView[] /* live model list when the adapter reports one (e.g. codex model/list) */
  latest?: string; updateCommand?: string /* a newer release of the CLI exists; updateCommand only when safe to run in-app */
  updateUrl?: string /* install/update docs page for the CLI when no safe in-app command exists */
  update?: { status: 'running' | 'succeeded' | 'failed' | 'unchanged'; message: string | null; finishedAt: number | null } /* the last in-app update: memory only */
  setup?: { status: 'running' | 'failed'; code?: 'blocked' | 'timeout' | 'not_found' | 'failed'; message?: string | null } /* its first install from the app: memory only */
  checking?: true /* the engine has not finished looking for the CLIs yet: `found` says nothing */
  modelPrefs?: ModelPrefs /* own, hidden and ordered models; engine: always */
  label?: string | null /* custom display name for the default login (e.g. imported from production) */
  enabled?: boolean /* off: not offered in pickers, never spawned; engine: always */
  weight?: number; color?: string | null /* the default login's load-balancing preference and accent colour; engine: always */ }

export type ToolVerb = 'read' | 'search' | 'edit' | 'create' | 'command' | 'web' | 'agent' | 'mcp' | 'other'
export type ToolState = 'running' | 'ok' | 'failed' | 'denied' | 'cut'
export type ToolView = { id: string; turnId: string; name: string; kind: ToolKind; verb: ToolVerb; target: string | null
  state: ToolState; textAt: number /* agent text length when it started */; startedAt: number; endedAt: number | null
  added: number | null; removed: number | null; attentionId: string | null
  cp?: { files: number; added: number; removed: number; coalesced: number } /* from its restore point (display only) */
  sig?: string /* 12 hex of sha1(name + NUL + redacted input); absent while the input is unknown. Equal sig = same call. Never the input itself */ }
export type ToolDetail = { input: string | null /* pretty JSON <= 8 KiB, redacted */; output: string | null /* tail, redacted */
  outputCut: boolean; exitCode: number | null }
export type TurnSummaryView = { id: string
  provider?: ProviderId /* engine: always */; model?: string | null /* engine: always */; agentId?: string /* engine: always */
  anchorN: number | null /* max n of the messages this turn delivered; else its reply's n; else null (order by startedAt) */
  state: TurnState; endReason: TurnEndReason | null; failure: Failure | null; startedAt: number; endedAt: number | null
  counts: Partial<Record<ToolVerb, number>>; failed: number; denied: number; steps: number
  lastTextAt: number | null /* max textAt of its tools */; changedFiles: string[] /* ok create/edit targets, max 10 */
  deletedFiles?: string[] /* changedFiles present at turn end (checkpoint) that were deleted from disk later */
  logged?: boolean /* true when an ok log_entry tool ran in this turn */
  kind?: TurnKind /* engine: always */
  plan?: boolean; todos?: TodoView[] | null; cp?: CheckpointView | null /* engine: always */ }
export type CheckpointView = { state: 'pending' | 'ok' | 'skipped'; skip?: string; files: number; added: number; removed: number
  notTracked: number /* big + secret */ }
export type RewindState = 'checking' | 'restoring' | 'done' | 'refused' | 'failed' | 'undoing' | 'undone'
export type RewindView = { batchId: string; messageId: string; state: RewindState; files: boolean; paths: number; undoable: boolean
  error?: { code: string; paths?: string[] } }
export type DiffFile = { path: string; oldPath?: string; status: 'A' | 'M' | 'D' | 'R' | 'T'; added: number | null; removed: number | null
  blob: string | null; big?: true }
export type DiffView = { scope: 'turn' | 'tool' | 'conversation' | 'uncommitted'; turnId?: string; toolId?: string; coalesced?: number
  files: DiffFile[]; notTracked: NotTrackedView[]; unavailable?: string }
export type NotTrackedView = { path: string; why: 'ignored' | 'big' | 'secret' } // never captured, so never restored
export type PatchView = { path: string; text: string /* unified, <= 1 MiB, 4 MiB with full */; cut: boolean }
export type FileView = { path: string; text: string; size: number; rev: string /* content hash: the editor's save sends it back */; outside?: true; base?: 'root' /* asked by its repository path, in a project that is a subfolder of it */; readOnly?: true; encoding?: 'other' /* not UTF-8: shown, never saved */; deleted?: true; fromTurnId?: string; kind?: 'dir' }
export type RewindPreview = { turnId: string; files: string[]; notTracked: NotTrackedView[]
  canFiles: boolean; why?: string; blockers: { path: string; why: string }[] }
export type GitView = { repo: boolean; shadow: boolean; branch: string | null; detached: boolean; op: 'merge' | 'rebase' | 'cherry-pick' | null
  defaultBranch: string | null; onDefault: boolean; upstream: string | null; ahead: number; behind: number
  aheadDefault: number | null /* vs origin/<default>; null = unknown */; files: number; added: number; removed: number
  remote: boolean; github: boolean; lfs: boolean; gh: 'ok' | 'missing' | 'no_login'
  pr: { number: number; url: string; state: string } | null; busy: boolean; agentBusy: boolean }
export type GitReason = 'not_repo' | 'git_busy' | 'busy_agent' | 'in_progress' | 'detached' | 'no_remote' | 'up_to_date' | 'lfs'
  | 'diverged' | 'behind' | 'not_github' | 'gh_missing' | 'gh_login'
export type GitNext = { action: 'commit' | 'push' | 'pr' | 'view_pr' | null; reason?: GitReason }
export type ActionView = { name: string; command: string; state: 'idle' | 'running' | 'exited' | 'stopped'; code: number | null
  startedAt: number | null; disabled?: 'pm_missing' }
export type SearchHit = { n?: number; turnId?: string; toolId?: string; count: number }

/** syncedAt: when the host was last read for it (null = never). The rest is what that read said. */
export type ConversationPrView = { url: string; number: number; repo: string; title: string | null; state: string | null
  draft?: boolean; review?: string | null; checks?: string | null; headSha?: string | null; updatedAt?: number | null; syncedAt?: number | null
  wake?: 'on' | 'paused' /* the chat goes on by itself when its pull requests have news; the same on every one of the chat */ }
export type ConversationHandoffView = { from: string; summary: string; at: number }
export type ConversationEntry = ConversationView & { lastMessageAt: number | null; activeTurn?: TurnView; queued: number
  activeTurns?: { turn: TurnView; at: number }[] /* only while several AIs work here: all of them, activeTurn included, and when each started */
  unread: number; preview: string; previewAuthor: MessageAuthor | null; pendingAttention: number; lastTurn: 'failed' | 'stopped' /* badEnd */ | null
  asks?: AttentionView[] /* a task another chat handed out: what it waits for the person to answer (its chat shows it too); absent when nothing */
  prs: ConversationPrView[]
  prior?: ProviderId[] /* providers earlier sessions ran on (a hand-off), oldest first, never the current one; engine: state() */
  contextTokens?: number | null /* latest session context tokens used; engine: state() */
  contextWindow?: number | null /* latest session context window limit; engine: state() */
  toolVerbs?: ToolVerb[] /* distinct recent non-neutral tool verbs used in this conversation; engine: state() */
  lastStep?: string | null /* latest non-neutral tool call label; engine: state() */
  handoff?: ConversationHandoffView | null /* latest [Do chat "..."] delegation message received; engine: state() */
  sameFile?: { file: string; name: string; chat: string } /* another AI changed this file while the chat's last turn worked on it too */
  costUsd?: number /* cumulative reported/estimated cost in USD for this conversation; engine: state() */
  turnStartedAt?: number | null /* epoch ms when activeTurn started; engine: state() */
  lastTurnMs?: number | null /* duration in ms of the most recent finished turn; engine: state() */
  createdAt?: number /* epoch ms the conversation was created (imported: production's own time); engine: state() */ }
export type DeviceRole = 'owner' | 'member'
export type DeviceView = { id: string; name: string; role: DeviceRole; createdAt: number; lastSeenAt: number; current: boolean }

// --- sharing (projects / conversations with guests; turns on each other's AIs) -------------------------
/** view: read; chat: write (held for the owner without run); team: edit the project team; run: turns on the owner's AIs. */
export type ShareScope = 'view' | 'chat' | 'team' | 'run'
export type ShareKind = 'project' | 'conversation'
export type ShareAuditAction = 'created' | 'scopes' | 'invited' | 'joined' | 'person_revoked' | 'revoked' | 'ran' | 'held' | 'sent'
  | 'dismissed' | 'team' | 'peer_linked' | 'peer_online' | 'peer_offline' | 'left'
export type ShareDeviceView = { id: string; name: string; lastSeenAt: number }
/** peer: their own app linked its AIs to this share ('none' = never linked). */
export type SharePersonView = { id: string; name: string; joinedAt: number; devices: ShareDeviceView[]; peer: 'online' | 'offline' | 'none'
  agentIds: string[] /* their AIs, as agents here */ }
export type ShareRequestView = { id: string; conversationId: string; personName: string; text: string; createdAt: number }
export type ShareAuditView = { id: number; at: number; actor: string; action: ShareAuditAction; detail: string }
export type ShareView = { id: string; kind: ShareKind; targetId: string; title: string; scopes: ShareScope[]; createdAt: number
  people: SharePersonView[]; invites: { expiresAt: number }[] /* links not yet used */; pending: ShareRequestView[] }
/** What a guest's own session can do: one person, one share. */
export type GuestView = { personId: string; name: string; shareId: string; kind: ShareKind; targetId: string; title: string; scopes: ShareScope[]
  owner?: string /* the owner's name, '' when they set none */ }
/** People in the shares, for the Team org chart and the offline lines (owner and guests see it). */
export type SharePeopleView = { personId: string; name: string; shareId: string; kind: ShareKind; targetId: string; peer: 'online' | 'offline' | 'none' }
/** This machine's AIs linked to someone else's share (the other side of a peer link). */
export type PeerLinkView = { id: string; base: string; title: string; personName: string; state: 'online' | 'connecting' | 'offline'
  createdAt: number }
/** A share this machine joined from its own app ("Compartilhados comigo"): the host's address, what was shared, whose it is,
 *  and whether this machine's AIs work in it (peer: its link's state, null when off). */
export type JoinedShareView = { id: string; base: string; title: string; kind: ShareKind; scopes: ShareScope[]; ownerName: string
  personName: string; useAIs: boolean; aisAllowed: boolean; peer: PeerLinkView['state'] | null; createdAt: number
  via: ShareVia /* through the relay, or the host's own address */ }
/** How a guest reaches the host: through the relay (over the internet) or straight to its address (same network, own server). */
export type ShareVia = 'relay' | 'direct'
export type SignInView = {
  url: string | null
  userCode?: string /* the one-time code a link-and-code login printed (a server's sign-in) */
  expiresAt?: number
  error?: string
}
export type StateView = { engine: { runId: string; version: string; recovered: EventData['engine.recovered'] | null
  replaced?: { from: number | null } | null /* the database was damaged: the date of the copy in its place, null = none, it began empty */
  lost?: ('keys' | 'connectors')[] /* our own files that did not open in this run: the saved API keys, the connectors and their sign-ins */ }
  settings: ViewSettings; agents: AgentView[]; providers: ProviderStatus[]; projects: ProjectView[]
  conversations: ConversationEntry[]; seq: number; routines?: RoutineView[] /* engine: always */; accounts?: AccountView[] /* engine: always */
  defaultSignIn?: Partial<Record<ProviderId, SignInView>> /* a login of a default account running now; engine: always */
  caller?: { role: DeviceRole; deviceId: string | null; guest?: GuestView & { via?: ShareVia } /* a guest of one share: everything else is hidden */ }
  sharing?: { mode: 'peer' | 'host'; people: SharePeopleView[]; pending: ShareRequestView[] /* owner only: guests' held messages */
    dismissed?: string[] /* a guest only: ids of their own held messages the owner did not send */ } /* from the API */
  joined?: JoinedShareView[] /* from the API, owner only: other people's shares this machine joined */
  personalTeam?: TeamConfig | null /* personal default team (chats without a project and projects without an override); engine: always */ }
export type Snapshot = { seq: number; conversation: ConversationView; messages: MessageView[]; hasMore: boolean
  queue: QueueItemView[]; turn: TurnView | null /* mainTurn of active */; active?: TurnView[] /* every AI at work here, first started first; engine: always */
  attention: AttentionView[]; session: SessionView | null; rests: RestView[]
  turns: TurnSummaryView[]; tools: ToolView[] /* active and failed turns only */; project: ProjectView | null
  rewind?: RewindView | null /* latest rewind of the conversation, if open or still undoable; engine: always */ }
export type HelperUsageKind = 'title' | 'suggest' | 'branch' | 'commit' | 'pr' | 'review_guide' | 'other'
export type HelperUsageDay = { day: string /* YYYY-MM-DD in the viewer's zone */; calls: number; cached: number; input: number; output: number
  cacheRead: number; cacheWrite: number; costUsd: number }
export type HelperUsageByKind = { kind: HelperUsageKind; calls: number; cached: number; input: number; output: number
  cacheRead: number; cacheWrite: number; costUsd: number }
export type HelperUsageSummary = {
  byDay: HelperUsageDay[]
  byKind: HelperUsageByKind[]
  totals: { calls: number; cached: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }
}
export type UsageTokens = { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }
export type UsageReport = {
  byAgent: { agentId: string; model: string | null; turns: number; input: number; output: number; cacheRead: number
    cacheWrite: number; costUsd: number; unknownCost: number }[]
  byDay: { day: string /* YYYY-MM-DD in the viewer's zone */; costUsd: number; turns: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }[]
  byProject?: { projectId: string | null; turns: number; tokens: number; costUsd: number }[] /* engine: always */
  sessions?: number /* engine: always */
  byProvider?: (UsageTokens & { provider: ProviderId; sessions: number; unknownCost: number })[] /* engine: always */
  byPeriod?: (UsageTokens & { period: string /* YYYY-MM-DD, or YYYY-MM-DDTHH when hourly */; provider: ProviderId })[] /* engine: always */
  calls: Record<CallKind, number>
  helper?: HelperUsageSummary /* engine: always; separate from conversation usage */
}

/** Counts toward a conversation's unread badge (plus n > readN; deleted messages never reach views). */
export const countsAsUnread = (m: Pick<MessageView, 'author' | 'kind'>): boolean => m.author === 'agent' && m.kind === 'text'

// --- event catalog (old events always readable; data shapes only grow, upcasters in engine/db.ts) ---

/** tool.changed data. Never the tool's input or output: those stay in the db, read on demand. */
export type ToolEventData = { turnId: string; tool: { phase: 'start' | 'end'; id: string; name: string; kind: ToolKind
  summary?: string /* redacted */; ok?: boolean; undoOutward?: true; denied?: true }; view?: ToolView /* absent in old events */ }

// Streams: `conv:<id>` for conversation events, `engine` for the rest. Events a command writes carry its commandId.
export type EventData = {
  'message.created': { message: MessageView }
  'message.delta': { id: string; rev: number; append: string }
  'message.done': { id: string; rev: number; status: Exclude<MessageStatus, 'streaming'> }
  'delivery.changed': { delivery: QueueItemView }
  'turn.changed': { turn: TurnView }
  'turn.slow': { turnId: string }
  'turn.quiet': { turnId: string; since: number | null } // since = the last provider frame (ms); null = it spoke again
  'tool.changed': ToolEventData
  'attention.changed': { attention: AttentionView }
  'session.changed': { session: SessionView }
  'usage.recorded': { turnId: string; callKind: CallKind; usage: Usage }
  'engine.recovered': { neverSent: number; uncertain: number; cut: number; continued: number; repeated: number
    notResumed: number; attentionExpired: number; effectsRetired: number; clean: boolean }
  'engine.closing': Record<string, never>
  'agent.changed': { agent: AgentView }
  'conversation.changed': { conversation: ConversationView }
  'rest.changed': { rest: RestView | null; provider: ProviderId; model: string } // rest null = cleared
  'provider.changed': { provider: ProviderStatus }
  'settings.changed': { settings: ViewSettings }
  // Never message bodies: a single delete names its ids, a clear says all; a restore makes the client refetch.
  'message.deleted': { conversationId: string; batchId: string; ids?: string[]; all?: true; fromN?: number /* rewind: n >= fromN */ }
  'message.restored': { conversationId: string; batchId: string }
  'project.changed': { project: ProjectView }
  'team.changed': { team: TeamConfig | null }
  'routine.changed': { routine: RoutineView; deleted?: true }
  'account.changed': { accountId: string | null; provider: ProviderId } // created, renamed, deleted, signed in or out: refetch
  'message.edited': { id: string; rev: number; text: string } // a queued message's text changed
  'checkpoint.changed': { conversationId: string; turnId: string; cp: CheckpointView | null
    tools?: { id: string; cp: NonNullable<ToolView['cp']> }[]
    changedFiles?: string[]; deletedFiles?: string[] }
  'rewind.changed': { conversationId: string; rewind: RewindView }
  'action.changed': { conversationId: string; action: ActionView } // start/exit only, never output (GET is the truth)
  'conversation.prs': { conversationId: string; prs: ConversationPrView[] }
  'share.changed': { shareId: string } // people, links, requests or a peer going on/offline: refetch (never names or texts)
}
export type EventType = keyof EventData
export const EVENT_TYPES = ['message.created', 'message.delta', 'message.done', 'delivery.changed', 'turn.changed',
  'turn.slow', 'tool.changed', 'attention.changed', 'session.changed', 'usage.recorded', 'engine.recovered',
  'engine.closing', 'agent.changed', 'conversation.changed', 'rest.changed', 'provider.changed', 'settings.changed',
  'message.deleted', 'message.restored', 'project.changed', 'team.changed', 'message.edited', 'checkpoint.changed', 'rewind.changed',
  'action.changed', 'turn.quiet', 'routine.changed', 'account.changed', 'conversation.prs', 'share.changed'] as const satisfies readonly EventType[]
export type EventStream = `conv:${string}` | 'engine'
export type AnyEvent = { [K in EventType]: { seq: number; stream: EventStream; type: K; at: number
  data: EventData[K] & { commandId?: string } } }[EventType]
/** Sidebar preview: the "from chat X" header and Markdown marks dropped, whitespace collapsed, 120 chars. Engine and UI share it so a refetch never changes the row. */
export function previewOf(raw: string): string {
  raw = raw.slice(0, 1000) // 120 are shown; headers inside headers or endless blank lines would cost much more
  const g = guestMessage(raw)
  return (g ? `${g.name}: ${previewOf(g.text)}` : raw).replace(/^\[(?:Do chat|Delegado por) "[^\n]*"\]\n/, '').replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '').replace(/`+|\*\*|__|~~/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

/** Images by mime or extension (the engine sees only the name). */
export const isImageFile = (name: string, mime?: string): boolean =>
  (!!mime && mime.startsWith('image/')) || /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(name)
export const attachLimit = (name: string, mime?: string): number => (isImageFile(name, mime) ? MAX.attachImageBytes : MAX.attachBytes)
