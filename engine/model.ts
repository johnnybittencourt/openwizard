// The engine contract: types and constants every engine module codes against.
// Row types mirror the migrated columns exactly (snake_case; JSON columns stay strings).
// The only runtime code here is the failpoint hook, because every module calls it.
import { BRAND } from '../shared/brand.js'
import type { Lang } from '../shared/i18n/index.js'
import type { Actions } from './actions.js'
import type { BrowserBridge } from './browserBridge.js'
import type { ToolHost } from './mcpHttp.js'
import type { Checkpoints } from './checkpoint.js'
import type { Clock } from './clock.js'
import type { Db } from './db.js'
import type { AuthContext } from './devices.js'
import type { GhLoginManager } from './ghLogin.js'
import type { M365 } from './m365Auth.js'
import type { Installable, Updates } from './updates.js'
import type { Git } from './gitexec.js'
import type { OAuthManager, OAuthSecurityOpts } from './mcpOAuth.js'
import type { PeerClient, PeerHub } from './peer.js'
import type { Relay } from './relay.js'
import type { Rewinder } from './rewind.js'
import type { HelperLogin, Writer } from './textgen.js'
import type { WorkspaceStore } from './workspace.js'

export * from '../shared/views.js'
import type { AttentionKind, AttentionState, DeliveryKind, DeliveryReason, DeliveryState, Failure, HoldReason, Level, MessageAuthor,
  MessageKind, MessageStatus, Notice, ProviderId, RestReason, SessionRetiredReason, ToolKind, TurnEndReason, TurnKind, TurnState,
  Usage, Caps, StateView, Snapshot, UsageReport, ToolState, ToolVerb, TodoView, QuestionView, AnswerView, ActionView,
  RewindState, LimitWindow, FlowStep, FlowLayout, StepState, RunView, ModelPrefs, TeamConfig, ProviderModelView, RoutineCheckResult } from '../shared/views.js'

export const OUTWARD: ReadonlySet<ToolKind> = new Set<ToolKind>(['command', 'file_change', 'mcp', 'subagent', 'other'])
export type EffectKind = 'startTurn' | 'steer' | 'interrupt' | 'answer' // all bound to the process: run at most once
export type EffectState = 'pending' | 'running' | 'done' | 'failed' | 'retired'
export type SenderKind = 'person' | 'system' | 'agent' | 'routine'
export const FINAL_DELIVERY: ReadonlySet<DeliveryState> = new Set<DeliveryState>(['done', 'failed', 'interrupted', 'cancelled'])
export const ACTIVE_TURN: ReadonlySet<TurnState> = new Set<TurnState>(['starting', 'running', 'stopping'])
export const lane = (conversationId: string, agentId: string): string => `${conversationId}:${agentId}`

// --- providers ---------------------------------------------------------------------------------

export type ProviderEvent =
  | { t: 'session'; id: string }
  | { t: 'ack'; providerTurnId?: string }
  | { t: 'wake'; what?: string } // it went on by itself: something it left in the background (what) ended after the turn
  | { t: 'finished'; what: string; failed?: true } // a command that outlived its turn ended, and the provider does not go on by itself (Codex)
  | { t: 'signal' } // hooks, status, thinking: proof of life only, never "acted"
  | { t: 'text'; delta: string }
  | { t: 'retract'; text: string } // provider retried mid-answer and dropped an abandoned streamed draft
  // undoOutward (end only): the tool was denied and never ran, and no other outward tool of the turn did: acted_outward back to 0
  // A repeated 'start' for the same id updates it (input known later). denied: the person or the level said no.
  // output: the adapter cuts it to the last MAX.toolOutput bytes.
  | { t: 'tool'; phase: 'start' | 'end'; id: string; name: string; kind: ToolKind; summary?: string; ok?: boolean; undoOutward?: true
      denied?: true; input?: unknown; output?: string }
  | { t: 'request'; id: string; kind: AttentionKind; summary: string; options?: string[]; detail?: unknown; toolId?: string
      questions?: QuestionView[] /* kind 'question': normalized, capped by MAX; stored as detail.questions */ }
  | { t: 'requestGone'; id: string } // the provider withdrew a request before any answer
  | { t: 'todos'; items: TodoView[] } // the agent's task list, whole (<= MAX.todos)
  | { t: 'steerRefused'; deliveryIds: string[] } // the provider dropped a native steer it had accepted
  | { t: 'interruptAck' }
  | { t: 'limitInfo'; status: 'ok' | 'warning' | 'rejected'; resetsAt?: number; windows?: LimitWindow[] /* plan usage, for the footer */ }
  | { t: 'models'; models: ProviderModelView[] } // live model list + per-model effort levels from an open session
  | { t: 'retrying'; attempt: number; failure: Failure }
  | { t: 'usage'; usage: Usage; cumulative?: boolean }
  | { t: 'end'; outcome: 'completed' | 'interrupted' | 'failed'; failure?: Failure; permissionDenials?: number; notice?: Notice
      summary?: string /* caps.compactSummary: what the compaction kept */ }
  | { t: 'exit'; code: number | null; signal: string | null; stderrTail: string } // process gone, NOT an end
// Decision: `end.notice` carries end-of-turn notices the adapter alone knows (e.g. ACP max_tokens -> 'max_tokens').

// env: merged over cleanEnv() output, never stripped (testkit passes the fake's knobs this way).
export type Bin = { command: string; args: string[]; env?: Record<string, string> }
export type TurnInput = { turnId: string; deliveryIds: string[]; text: string; model?: string; effort?: string
  level: Level; history?: { role: 'user' | 'assistant'; content: string }[] /* only when stateless */
  compact?: true /* a compact turn: the runtime calls compact(), never send() */
  plan?: true /* a plan-only turn (turns.plan) */
  untrusted?: true /* see OpenOpts */ }
export type OpenOpts = { sessionRowId: string; nativeId?: string; started: boolean; cwd: string; model?: string
  effort?: string; level: Level; systemPrompt: string /* frozen; '' => no flag */; env: NodeJS.ProcessEnv
  bin: Bin; api?: { base: string; keyEnv?: string; key?: string /* pasted in the app, kept in keys.json */ }; secrets: Set<string> /* = redact.knownSecrets; adapters add theirs */
  attachDir?: string /* <dataDir>/attachments/<conversation>: the agent may read files there */
  plan?: true /* spawned for a plan turn */
  introPending?: true /* a started session whose messages so far were all /commands: systemPrompt never went with one */
  untrusted?: true /* Claude, OpenCode, Gemini: the person has not trusted this folder's own settings (engine/trust.ts) */
  promptDir?: string /* private folder for the system prompt as a file, out of the argv any user of the machine may list */
  lent?: true /* another person's machine drives this session (engine/peer.ts): no tool that acts or reads; only adapters with `lends` */
  mcp?: McpServer[] /* our own tools (routines…) and the person's connectors: the only MCP servers an agent gets */
  guest?: true /* opened for a share guest's request, without the owner's connectors: a process of its own */ }
/** An MCP server handed to a CLI: stdio (command/args/env) or remote HTTP (url/headers). */
/** A URL, a command, or both (our own tools): the URL wins where the agent can reach one. */
export type McpServer = { name: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>
  waitMs?: number /* the longest a call may take, when the CLI's own limit is too short */
  team?: true /* ours, for an AI with members to hand work to: the CLI's own helpers stay out of it */ }

export interface ProviderSession {
  readonly pid?: number
  readonly spawned: { model?: string; level: Level; effort?: string; plan?: true; untrusted?: true }
  send(i: TurnInput): Promise<void> // resolves when written/accepted; the ack comes as an event
  steer?(i: TurnInput): Promise<void> // caps.steer 'native' | 'tool'
  interrupt(): Promise<void> // resolves on write; the end comes later
  // cancelled: the person stopped or steered with the request open; not a refusal (allow is false: nothing runs)
  answer(requestId: string, d: { allow: boolean; note?: string; answers?: AnswerView[]; cancelled?: true }): Promise<void>
  compact?(i: TurnInput): Promise<void> // caps.compact === 'native'; resolves like send()
  usage?(): Promise<unknown> // the plan's numbers as the CLI tells them, asked on this same process, also in the middle of a turn; null = no answer
  busy?(): boolean // something it started still runs after the turn (a dev server): closing it would kill that
  close(): Promise<void> // polite (stdin EOF / DELETE), killTree after CLOSE_GRACE; idempotent
}
export interface ProviderAdapter {
  id: ProviderId
  caps: Caps
  lends?: true // honours OpenOpts.lent; without it this provider is never offered to another person's project
  open(o: OpenOpts, emit: (e: ProviderEvent) => void): Promise<ProviderSession> // rejects with a Failure
}

// --- commands and receipts ---------------------------------------------------------------------

export type AgentInput = { agentId: string; name: string; instructions?: string; provider: ProviderId | ''; model?: string
  effort?: string; fallbacks?: { provider: ProviderId; model?: string }[]; level?: Level
  endpoint?: string; apiKeyEnv?: string; color?: number /* 1-8; create: least used */; persona?: string /* bots: JSON; '' clears */
  accountId?: string | null /* null = the provider's default login */ }
export type Command = { id: string } & (
  | { type: 'agent.create'; payload: AgentInput & { conversationId?: string /* writes a botCreated notice there */ } }
  | { type: 'agent.update'; payload: { agentId: string } & Partial<Omit<AgentInput, 'agentId'>> }
  | { type: 'agent.archive'; payload: { agentId: string; archived: boolean /* deleted for good in the UI; false = undo */ } }
  | { type: 'conversation.create'; payload: { conversationId: string; agentId: string; title?: string; cwd?: string; projectId?: string
    worktree?: { branch: string; base: string } /* cwd must be worktreeDir(...) and exist (POST /api/worktrees made it) */
    channel?: string /* channels: JSON {name, members} | {of} */ } }
  | { type: 'conversation.channel'; payload: { conversationId: string; channel: string } }
  | { type: 'conversation.agent'; payload: { conversationId: string; agentId: string } }
  | { type: 'conversation.model'; payload: { conversationId: string; model: string /* '' = the agent's own */; provider?: ProviderId | null /* overrides the agent's provider; null/'' clears */; accountId?: string | null /* this conversation's account; null = default login */ } }
  | { type: 'conversation.archive'; payload: { conversationId: string; archived: boolean } }
  | { type: 'conversation.project'; payload: { conversationId: string; projectId: string | null } }
  | { type: 'conversation.rename'; payload: { conversationId: string; title: string } }
  | { type: 'conversation.pin'; payload: { conversationId: string; pinned: boolean; at?: number } }
  | { type: 'conversation.unread'; payload: { conversationId: string } }
  | { type: 'conversation.snooze'; payload: { conversationId: string; until: number /* epoch ms, ahead of now */ } }
  | { type: 'conversation.unsnooze'; payload: { conversationId: string } }
  | { type: 'conversation.settle'; payload: { conversationId: string; settled: boolean } }
  | { type: 'conversation.autoSettle'; payload: { conversationId: string; enabled: boolean } }
  | { type: 'conversation.regenerateTitle'; payload: { conversationId: string } }
  | { type: 'conversation.delete'; payload: { conversationId: string; deleted?: boolean; archived?: boolean } }
  | { type: 'message.send'; payload: { conversationId: string; messageId: string; text: string; mode?: 'queue' | 'steer'
    attachments?: string[] /* uploaded, not yet sent, same conversation */; plan?: boolean /* needs caps.plan */
    restart?: boolean /* Reiniciar turno: mode steer, stops the running turn now, never native; the queue is not held */
    mentions?: string[] /* bot ids bound by the @ picker; plus a leading @Name address */
    again?: string /* the message this one repeats: a guest's stays the guest's, with their limits */ } }
  | { type: 'message.delete'; payload: { conversationId: string; messageId: string; batchId: string } }
  | { type: 'conversation.clear'; payload: { conversationId: string; batchId: string } }
  | { type: 'message.restore'; payload: { batchId: string } } // undo of a delete or a clear
  | { type: 'conversation.read'; payload: { conversationId: string; n: number } }
  | { type: 'project.create'; payload: { projectId: string } & ({ name: string; conversationId: string; folder?: undefined } /* the conversation's folder */
    | { folder: string; name?: string; conversationId?: undefined } /* an existing folder; the API checks it and names the project after it */) }
  | { type: 'project.update'; payload: { projectId: string; folder?: string /* the project's new place, checked by the API; nothing on disk moves */
    archived?: boolean /* off the list; nothing is deleted */ } }
  | { type: 'project.team'; payload: { projectId: string; team: TeamConfig | null /* null = inherit personal default */
    conversationId?: string /* writes a botAdded/botRemoved notice there */ } }
  | { type: 'team.update'; payload: { team: TeamConfig | null /* personal default team; null = clear */ } }
  | { type: 'turn.stop'; payload: { turnId: string } }
  | { type: 'task.stop'; payload: { conversationId: string } } // a sub-chat and the tasks below it, with no report to who asked
  | { type: 'task.release'; payload: { conversationId: string; messageId: string } } // the tool call that waited for this message's answer is gone
  | { type: 'delivery.cancel'; payload: { deliveryId: string; batchId?: string /* also hides its message; delivery.restore undoes */ } }
  | { type: 'delivery.edit'; payload: { deliveryId: string; editing?: boolean; text?: string } }
  | { type: 'delivery.move'; payload: { deliveryId: string; beforeId: string | null /* null = last */ } }
  | { type: 'delivery.steer'; payload: { deliveryId: string } } // "Guiar agora" on a queued message
  | { type: 'delivery.restore'; payload: { batchId: string } } // undo of delivery.cancel {batchId}
  | { type: 'queue.resume'; payload: { conversationId: string } } // "Retomar fila" after a stop
  | { type: 'delivery.resend'; payload: { deliveryId: string; messageId: string } } // from 'uncertain', or 'failed' without acting
  | { type: 'attention.answer'; payload: { attentionId: string; decision: 'allow' | 'deny'; note?: string
    answers?: AnswerView[] /* kind 'question' */; attachments?: string[] /* bound to the answer */
    chat?: boolean /* "allow in this chat" (ADR-058): the engine works out what that covers */ } }
  | { type: 'attention.revoke'; payload: { attentionId: string } } // takes an "allow in this chat" back
  | { type: 'session.compact'; payload: { conversationId: string; save?: boolean /* "Guardar e resumir": the notes first */ } }
  | { type: 'turn.rewind'; payload: { turnId: string } } // always refused before touching files
  | { type: 'conversation.rewind'; payload: { conversationId: string; messageId: string; batchId: string; files: boolean } }
  | { type: 'rewind.undo'; payload: { batchId: string } }
  | { type: 'conversation.fork'; payload: { conversationId: string; messageId: string; newConversationId: string } }
  | { type: 'conversation.side'; payload: { conversationId: string; newConversationId: string } }
  | { type: 'rest.clear'; payload: { provider: ProviderId; model?: string; accountId?: string | null } }
  | { type: 'settings.update'; payload: Partial<Pick<Settings, 'continueCutTurns' | 'lang' | 'worktreePrefix' | 'prefs'>> }
  // prompt alone = a one-agent flow; steps = the whole flow (prompt then mirrors its first agent step).
  | { type: 'routine.create'; payload: { routineId: string; name: string; agentId: string; prompt?: string; steps?: FlowStep[]; schedule: string
      quiet?: boolean; projectId?: string; layout?: FlowLayout; reportTo?: string /* the chat each result is also posted in */ } }
  | { type: 'routine.update'; payload: { routineId: string; name?: string; agentId?: string; prompt?: string; steps?: FlowStep[]; schedule?: string; quiet?: boolean
      enabled?: boolean; layout?: FlowLayout; notify?: string; webhook?: 'on' | 'off' | 'rotate' } }
  // The person's own command before each scheduled run ('' = none). Never through an agent's token, a guest or an import.
  | { type: 'routine.check'; payload: { routineId: string; command: string; give?: boolean } }
  | { type: 'routine.delete'; payload: { routineId: string } } // its conversation is archived, history kept
  // A run: by the person ("Rodar agora"), by a webhook, or by the engine when due (runId derived from routine + due time: never twice).
  | { type: 'routine.run'; payload: { routineId: string; runId: string; webhookBody?: string; checkOutput?: string } }
  | { type: 'routine.decide'; payload: { runId: string; allow: boolean } } // the approval step the run waits on
  | { type: 'routine.stop'; payload: { runId: string } }
  | { type: 'account.create'; payload: { accountId: string; provider: ProviderId; label: string } }
  | { type: 'account.rename'; payload: { accountId: string; label: string } }
  | { type: 'account.delete'; payload: { accountId: string } } // its folder (credentials) goes too; detaches agents and keeps chat history
  // One login's settings: an account id or 'default:<provider>'. weight: 100 prefer, 50 normal, 25 less often, 0 manual only.
  | { type: 'login.update'; payload: { login: string; enabled?: boolean; color?: string; weight?: number } }
  | { type: 'models.set'; payload: { provider: ProviderId; prefs: ModelPrefs } })
export type Routine = { id: string; name: string; conversation_id: string; prompt: string; schedule: string; quiet: number; enabled: number
  next_at: number | null; last_at: number | null; skipped: number; steps: string; layout: string; created_at: number; notify: string | null
  webhook_token: string | null }
export type RunStep = { state: StepState; result?: string; at?: number; messageId?: string; given?: string /* what the check printed, for this step's AI */ }
export type RoutineRun = { id: string; routine_id: string; state: RunView['state']; step: number; steps: string; started_at: number
  ended_at: number | null; webhook_body: string | null }
export type CommandType = Command['type']
export type CommandOf<K extends CommandType> = Extract<Command, { type: K }>
export type Receipt = { commandId: string; type: CommandType; status: 'accepted' | 'rejected'
  result: Record<string, unknown> | null; error: { code: string; message: string } | null; seq: number; at: number }
// Maps to HTTP: receipt -> 200; command_id_reused -> 409; bad_command -> 400; closing -> 503.
export type CommandResult = { receipt: Receipt; replayed: boolean } | { error: 'command_id_reused' | 'bad_command' | 'closing' }

// --- effects -----------------------------------------------------------------------------------

export type EffectPayload = {
  startTurn: { deliveryIds: string[]; provider: ProviderId; model?: string; pinSession?: string }
  steer: { deliveryId: string; turnId: string }
  interrupt: { turnId: string }
  answer: { attentionId: string; turnId: string; requestId: string; allow: boolean; note?: string; answers?: AnswerView[]; cancelled?: true }
}
// dedupe_key: steer:<delivery> | interrupt:<turn> | answer:<attention>; startTurn has none.

// --- rows (migration 2) ------------------------------------------------------------------------

export type Agent = { id: string; name: string; instructions: string; provider: ProviderId | ''; model: string | null
  effort: string | null; level: Level; fallbacks: string /* JSON {provider, model?}[] */
  endpoint: string | null; api_key_env: string | null; created_at: number; archived_at: number | null; color: number
  account_id: string | null; persona: string | null /* bots: JSON { template, avatar } */
  peer_person_id?: string | null /* a share guest's AI (share_people.id): its turns run on their machine */ }
export type Account = { id: string; provider: ProviderId; label: string; created_at: number }
export type Conversation = { id: string; agent_id: string; title: string; cwd: string; created_at: number; archived_at: number | null
  project_id: string | null; read_n: number; cleared_at: number | null; worktree: string | null /* JSON {branch, base, path} */
  channel: string | null /* JSON {name, members} | {of} */; pinned_at: number | null; deleted_at: number | null
  model: string | null /* overrides the agent's model for this conversation */
  provider: ProviderId | null /* overrides the agent's provider for this conversation */
  snoozed_until: number | null; snoozed_at: number | null; title_pending: number /* 1 = the title is the first-message placeholder, a generated one may replace it */
  account_id: string | null /* the login load balancing picked ('' = default); NULL = the agent's */
  imported_at?: number | null /* came from the production app at this time */; settled_at?: number | null /* settled explicitly at this time */
  auto_settle?: number /* 1 = follow settings, 0 = never */ }
export type Message = { n: number; id: string; conversation_id: string; author: MessageAuthor; agent_id: string | null
  turn_id: string | null; kind: MessageKind; text: string; meta: string /* JSON: Notice | HandoffMeta | {} */
  status: MessageStatus; rev: number; created_at: number; deleted_batch: string | null; author_device_id: string | null }
export type Delivery = { id: string; message_id: string | null; conversation_id: string; agent_id: string; lane: string
  kind: DeliveryKind; sender_kind: SenderKind; origin: string; root_id: string; parent_id: string | null
  mode: 'queue' | 'steer'; front: 0 | 1; state: DeliveryState; turn_id: string | null; pin_session: string | null
  attempt: 0 | 1; tried: string /* JSON "provider/model"[] */; note: string | null; hold_reason: HoldReason | null
  hold_until: number | null; reason: DeliveryReason | null; error: string | null /* JSON Failure */
  created_at: number; updated_at: number; pos: number /* queue order within the lane */; plan: 0 | 1
  first_turn_id: string | null /* the first turn that took it: a retry or fallback moves turn_id on, never this */
  target?: string | null /* JSON {provider, model, accountId}: per-step override (routines) */ }
export type Session = { id: string; conversation_id: string; agent_id: string; provider: ProviderId
  provider_session_id: string | null; started: 0 | 1; model: string | null; system_prompt: string; instructions_seen: string; bot_hash: string | null
  seen_n: number; state: 'open' | 'retired'; retired_reason: SessionRetiredReason | null; context_tokens: number | null
  context_window: number | null; cache_expires_at: number | null; usage_mark: string | null /* JSON Usage */
  created_at: number; last_turn_at: number | null }
export type Turn = { id: string; delivery_id: string; lane: string; agent_id: string; conversation_id: string
  session_id: string; provider: ProviderId; model: string | null; effort: string | null; kind: TurnKind; level: Level
  state: TurnState; end_reason: TurnEndReason | null; provider_turn_id: string | null; acted: 0 | 1; acted_outward: 0 | 1
  open_tools: string /* JSON {id, name, summary?}[] */; failure: string | null /* JSON Failure */
  stop_requested_at: number | null; written_at: number | null; acked_at: number | null; first_output_at: number | null
  created_at: number; ended_at: number | null; plan: 0 | 1; todos: string | null /* JSON TodoView[] */ }
export type Send = { delivery_id: string; session_id: string; turn_id: string; at: number }
export type Effect = { id: number; kind: EffectKind; lane: string; dedupe_key: string | null; payload: string /* JSON EffectPayload[kind] */
  state: EffectState; error: string | null; created_at: number; updated_at: number }
export type Attention = { id: string; turn_id: string; conversation_id: string; kind: AttentionKind
  provider_request_id: string; summary: string; options: string /* JSON string[] */; detail: string /* JSON */
  level: Level; state: AttentionState; decision: 'allow' | 'deny' | null; expires_at: number; created_at: number
  closed_at: number | null; note: string | null; decided_by: 'person' | null; tool_id: string | null
  answers: string | null /* JSON AnswerView[] */; granted: string | null /* JSON GrantView, while it holds */ }
export type ToolCall = { turn_id: string; id: string; name: string; kind: ToolKind; verb: ToolVerb; target: string | null
  state: ToolState; text_at: number; input: string | null; output: string | null; output_cut: 0 | 1; exit_code: number | null
  added: number | null; removed: number | null; started_at: number; ended_at: number | null
  cp: string | null /* JSON ToolCp */ }
export type Attachment = { id: string; conversation_id: string; message_id: string | null; name: string; mime: string; size: number
  sha256: string; path: string /* absolute */; created_at: number; attention_id: string | null /* files of a question answer */ }
export type Project = { id: string; name: string; folder: string /* normalized */; created_at: number; archived_at: number | null
  team: string | null /* JSON TeamConfig; NULL = inherits personal default */ }
export type ToolCp = { c: string /* commit */; a: number; r: number; f: number; n: number /* coalesced tools */
  w?: string[] /* files the turn's commands wrote, relative to the chat's folder; only those no other AI could have written */ }
export type TurnFileRow = { path: string /* '/'-separated, relative to root */; status: 'A' | 'M' | 'D' | 'R' | 'T'
  old_path: string | null; added: number | null; removed: number | null /* null = binary */ }
export type Checkpoint = { turn_id: string; git_dir: string; root: string; shadow: 0 | 1; before: string | null; after: string | null
  state: 'pending' | 'ok' | 'skipped'; skip: string | null; big: string /* JSON {path,size,mtimeMs}[] */; secret: string /* JSON string[] */
  files: number | null; added: number | null; removed: number | null; at: number }
export type Rewind = { batch_id: string; conversation_id: string; message_id: string; turn_id: string; from_n: number; files: 0 | 1
  state: RewindState; root: string | null; paths: string | null /* JSON {path, blob|null, mode, wrote|null}[] */; backup: string | null
  cleared_at: number | null; error: string | null /* JSON {code, paths?} */; created_at: number; closed_at: number | null }
export type Rest = { provider: ProviderId; account_id: string /* '' = default login */; model: string /* '' = whole provider/account */; reason: RestReason; until: number
  strikes: number; detail: string; at: number }
export type ConvPr = { conversation_id: string; url: string; number: number; repo: string; title: string | null; state: string | null
  created_at: number; draft: number | null; review: string | null; checks: string | null; head_sha: string | null; updated_at: number | null
  synced_at: number | null }

// --- the runtime -> store boundary --------------------------------------------------------------

export type HandoffMeta = { sessionId: string; ns: number[]; omitted: number; bytes: number }
export type SentRecord = { deliveryIds: string[]; seenN: number; handoff?: { text: string; meta: HandoffMeta }; botHash?: string }

export interface Facts { // each call = one transaction
  claimStart(effectId: number): { turnId: string; open: OpenOpts; input: TurnInput; sent: SentRecord; account?: string | null /* the login it runs on; null = the default one */ } | null
  markSent(turnId: string, s: SentRecord): boolean // sends + handoff + seen_n; false => PK hit, never write
  effectDone(effectId: number, error?: Failure): void
  wake(sessionRowId: string, what?: string): string | null // a turn for a run nobody asked for (ProviderEvent 'wake'); null: nobody may hear it (stopped, archived)
  finished(sessionRowId: string, what: string, failed?: true): void // a line in the chat (ProviderEvent 'finished')
  cut(sessionRowId: string): boolean // the agent has less access now than this session's last turn ran with: said in the chat
  acked(turnId: string, providerTurnId?: string): void
  sessionId(sessionRowId: string, nativeId: string): void // also started = 1
  text(turnId: string, chunk: string): void // one coalesced flush; the first creates the agent message
  passExpired?(attentionId: string): void // nobody answered whether a bot may call another: a no, and whoever asked goes on
  retract?(turnId: string, text: string): void // removes an abandoned streamed draft suffix before a retried reply
  tool(turnId: string, e: Extract<ProviderEvent, { t: 'tool' }>): void
  request(turnId: string, e: Extract<ProviderEvent, { t: 'request' }>): string // attention id
  requestGone(turnId: string, id: string): void // closes its card, if still open; the provider waits for no answer
  answeredAhead(turnId: string, asked: { summary: string; detail?: unknown }): boolean // an approval the person need not see (ADR-058)
  usage(turnId: string, u: Usage, cumulative: boolean): void
  limits(provider: ProviderId, windows: LimitWindow[], accountId?: string | null): void // of that login (null = the default one); kept in memory, an event tells the UI
  ended(turnId: string, e: { outcome: 'completed' | 'interrupted' | 'failed'; failure?: Failure; reason?: TurnEndReason
    permissionDenials?: number; notice?: Notice; summary?: string }): void
  lost(turnId: string, e: { stderrTail: string; reason: 'exit' | 'ack_timeout' | 'killed' }): void // -> onLost
  slow(turnId: string): void
  quiet(turnId: string, since: number | null): void // turn.quiet; null = it spoke again
  // E3
  todos(turnId: string, items: TodoView[]): void // <= MAX.todos, redacted; turn.changed
  steerRefused(turnId: string, deliveryIds: string[]): void // back to the queue, first; hold steer_failed (stopped after a stop)
  cpOpen(turnId: string, at: { gitDir: string; root: string; shadow: boolean }): boolean // inserts 'pending'; false = compact/unknown/exists
  cpSet(turnId: string, p: { before?: string; after?: string; state?: Checkpoint['state']; skip?: string
    big?: { path: string; size: number; mtimeMs: number }[]; secret?: string[]; files?: TurnFileRow[] }): void // checkpoint.changed when final
  cpRaw(commitId: string, rows: { path: string; blob: string }[]): void
  /** checkpoint.changed {tools}; each id = its newest tool row. wrote: files that differ from the point before (relative to the chat's folder), at: their last write (ms). */
  toolCp(toolIds: string[], cp: ToolCp, wrote?: { path: string; at: number }[]): void
  rewindSet(batchId: string, p: { state: RewindState; root?: string; paths?: unknown[]; backup?: string
    error?: { code: string; paths?: string[] } }): void // rewind.changed
  rewindDone(batchId: string): void // one tx: hide n >= from_n, cleared_at, notice rewound, message.deleted {fromN}, state done
  rewindUndone(batchId: string): void // one tx: un-hide, cleared_at back if unchanged, message.restored, state undone
  action(conversationId: string, a: ActionView): void // action.changed (a hint; GET is the truth)
}
export type LostWhy = 'boot' | 'exit' | 'ack_timeout' | 'killed' // onLost(T, why)

// --- settings, lease, timers -------------------------------------------------------------------

// lang: the app's language for text the engine writes (handoff, continue, cut notes); the UI sends it.
export type Settings = { continueCutTurns: boolean; idleCloseMs: number; attentionTtlMs: number; handoffBudget: number; lang: Lang
  worktreePrefix: string /* new worktree branches: <prefix><slug> */
  prefs: Record<string, boolean | number | string> /* environment settings of the Settings pages (shared/settingsDefs.ts); only what was changed */ }
export const DEFAULT_SETTINGS: Readonly<Settings> = { continueCutTurns: true, idleCloseMs: 180_000, attentionTtlMs: 24 * 3_600_000,
  handoffBudget: 16_000, lang: 'pt-BR', worktreePrefix: `${BRAND.id}/`, prefs: {} }
export type Lease = { runId: string; pid: number; heartbeatAt: number; clean: boolean } // kv 'engine.lease'
export type LoginPrefs = { login: string; enabled: number; color: string | null; weight: number }
export const KV = { lease: 'engine.lease', settings: 'settings', personalTeam: 'personal.team', folderTrust: 'folder.trust', keysRemoved: 'keys.removed',
  autoNotes: 'notes.pending' /* turns that ended and were not looked at for the project log yet (autoNotes.ts) */ } as const

export const PROMPTS = 'prompts' // <dataDir>/prompts: system prompts of the CLIs running now (OpenOpts.promptDir)

export const MS = {
  ready: 60_000, // claude: write -> first stdout line; others: spawn -> banner/initialize. Else no_start
  rpc: 30_000, // per JSON-RPC request -> protocol failure
  usageAsk: 10_000, // the plan's numbers asked of a CLI that is at work
  ack: 300_000, // after written_at without ack -> killTree, interrupted(uncertain), never resent
  firstReply: 20_000, // after ack -> turn.slow once
  quiet: 90_000, // no provider frame, no open tool, no pending attention -> turn.quiet (a notice, never an end)
  silence: 300_000, // no provider frame, no open tool, no pending attention -> interrupt, then stalled
  toolSilence: 1_800_000,
  stopGrace: 10_000, // after stop_requested_at without end -> killTree, interrupted(killed)
  compact: 120_000,
  retryingWindow: 120_000, // provider 'retrying' (non-quota): 3 attempts or this long
  closeGrace: 3_000, // polite close -> killTree
  renewWait: 1_000, // a Claude CLI renewing its sign-in is not killed for this long
  shutdownCap: 5_000,
  drain: 10_000, // opencode: self-abort without session.idle -> retire session
  leaseBeat: 5_000,
  leaseStale: 15_000,
  prSync: 60_000, // the linked pull requests that are due are read again
  flush: 100, // delta coalescing
  ssePing: 15_000,
  toolWait: 65 * 60_000, // the longest one of our tools may take: a person's approval, another chat's answer (production's number)
  toolAsk: 60 * 60_000, // so a question asked inside one ends before its CLI gives up on the tool
  continueWindow: 300_000,
  restMax: 7 * 86_400_000, // rest.until capped at now + this
  tick: 1_000,
  editHold: 600_000, // a queued message being edited holds its lane at most this long
  serverIdle: 60_000, // idle CLIs that are a whole server each (about 200 MB, 1 s to start) close sooner than idleCloseMs
  keptRetry: 5_000, // the same look, when the system took too long to tell (it had TELL_MS already)
  keptCheck: 600_000, // an idle CLI kept for a server its AI started: is it still there?
  idlePin: 4 * 3_600_000, // an idle CLI with something still running stays open at most this long
  warm: 300_000, // an AI opened while the person typed, never used
} as const
// --- the engine ----------------------------------------------------------------------------------

export type LiveSession = { state: 'opening' | 'idle' | 'busy' | 'closing'; provider: ProviderId; lane: string
  session?: ProviderSession; turnId?: string; account?: string | null; stale?: boolean /* its login changed: the next turn opens it again */; toolAt?: number /* computer time its AI first used a tool: no server of its own before that */
  kept?: number /* idle, open only for a server its AI started: when to look at it again */ }
export type EngineOpts = { dataDir: string; clock?: Clock; env?: NodeJS.ProcessEnv
  bins?: Partial<Record<ProviderId | 'git' | 'gh' | 'glab', Bin>> /* tests inject; git absent = findCli; gh and glab absent (with bins) = none */
  sleepGapMs?: number /* default 30_000 */; settings?: Partial<Settings>
  chatsDir?: string /* default ~/<BRAND.dataDir>/chats; tests use a temp dir */
  adapters?: Partial<Record<ProviderId, ProviderAdapter>> /* tests override caps or a whole adapter */
  oauthSecurity?: OAuthSecurityOpts /* tests only: allow loopback http for local OAuth test servers */
  headless?: boolean /* `openwizard serve`: no browser here, so provider sign-ins use their link-and-code login */ }
export interface Engine {
  readonly db: Db
  readonly clock: Clock
  readonly live: ReadonlyMap<string /* sessions.id */, LiveSession>
  command(cmd: unknown, auth?: AuthContext): CommandResult // validated inside; sync, one transaction
  /** The local API, once it listens: agents then get our MCP server (routines…) pointed at it. */
  connect(url: string, token: string): void
  /** The CLI's own sign-in for a provider's default login (accountId null) or an account; one running per account. */
  signIn(provider: ProviderId, accountId: string | null): { ok: boolean; code?: string } | Promise<{ ok: boolean; code?: string; url?: string; userCode?: string; expiresAt?: number; message?: string }>
  signInCode(provider: ProviderId, accountId: string | null, code: string): boolean // a code the CLI asked to paste
  signInCancel(provider: ProviderId, accountId: string | null): void
  /** Installs a missing CLI with its vendor's installer, then starts its sign-in. */
  install(provider: Installable): { ok: boolean; code?: string }
  installCancel(provider: Installable): void
  /** Signs out a provider's default login (accountId null) or an extra account in its own config folder. */
  signOut?(provider: ProviderId, accountId: string | null): Promise<{ ok: boolean; code?: string }>
  /** An API connection's key, pasted in the app (null removes it). Kept in <data>/keys.json, owner-only; never in state or events. */
  setKey(agentId: string, key: string | null): void
  /** Reloads sealed keys and re-checks provider CLIs and accounts (e.g. after importing production data). */
  refreshProviders?(): Promise<void>
  refreshUsage?(): Promise<void> // the plan numbers only
  /** Sends a 'test' notice to a routine's saved destination; null when the routine does not exist. */
  notifyTest(routineId: string): Promise<{ ok: boolean; detail?: string } | null>
  /** Runs a routine's saved check now and says how it ended; nothing is recorded and no AI runs. null when there is none. */
  checkTest(routineId: string): Promise<RoutineCheckResult | null>
  state(): StateView
  snapshot(conversationId: string, before?: number): Snapshot | null
  usage(q: { days: number; tzOffsetMin: number; hourly?: boolean }): UsageReport
  tick(): void
  /** The person is typing: opens the AI their message will go to, so its answer starts sooner. `commands`: the ones the send
   *  will run; they are tried and undone, and what they would open is what opens. */
  warm?(commands: unknown[], auth?: AuthContext): void
  /** Tells the engine whether any UI window is currently visible (pauses or backs off periodic background jobs when false). */
  setVisible?(visible: boolean): void
  idle(): Promise<void> // worker empty, no adapter callback mid-flight, pump() settled
  close(): Promise<void> // clean shutdown: no facts written, turns stay active for the next boot
  abandon(): void // test crash: stop timers, drop the reaper and db without a shutdown tx
  readonly kit?: EngineKit // E3 services the HTTP routes use (absent in fakes: those routes answer 503)
}
export type EngineKit = { git: Git; cp: Checkpoints; rewinder: Rewinder; actions: Actions; bins: { gh: Bin | null; glab?: Bin | null }; updates?: Updates; write?: Writer; helperLogin?: HelperLogin
  dirs: { data: string; chats: string; worktrees: string }; oauth?: OAuthManager; ghLogin?: GhLoginManager; m365?: M365; baseUrl?: () => string | null; workspace?: WorkspaceStore; browser?: BrowserBridge; tools?: ToolHost /* /api/mcp */
  peers?: { hub: PeerHub; client: PeerClient } /* sharing: guests' AIs here, and this machine's AIs in others' shares */
  relay?: Relay /* sharing over the internet: this host on the relay, and tunnels to hosts this machine joined */ }
export type OpenEngine = (o: EngineOpts) => Promise<Engine> // engine.ts; refuses a data dir another live engine leases

// --- failpoints ----------------------------------------------------------------------------------

export type FailpointName = 'cmd.after_commit' | 'pump.after_commit' | 'effect.claimed' | 'turn.after_markSent'
  | 'turn.after_write' | 'turn.after_ack' | 'steer.after_markSent' | 'delta.before_flush' | 'turn.end.before_commit'
  | 'attention.after_answer' | 'recover.mid' | 'cp.after_backup' | 'rewind.mid_restore' | 'rewind.before_done'
/** Thrown by an armed failpoint. Every engine catch must rethrow it: `if (e instanceof Crash) throw e`. */
export class Crash extends Error {}
// Out of process: OPENWIZARD_FAILPOINT=<name> makes the real engine SIGKILL itself there.
let armed: string | undefined = process.env[`${BRAND.envPrefix}_FAILPOINT`]
let fired: FailpointName | null = null
let resolve: ((n: FailpointName) => void) | undefined
/** Arms one in-process failpoint; undefined disarms and revives the engine after a fired one. Resolves when it fires. */
export function armFailpoint(name: FailpointName | undefined): Promise<FailpointName> {
  armed = name
  fired = null
  return new Promise((ok) => void (resolve = ok))
}
/** Call sites name the moment. Armed => crash there; after that every failpoint and tx() throws (the engine is "dead"). */
export function failpoint(name: FailpointName): void {
  if (fired) throw new Crash(fired)
  if (armed !== name) return
  if (process.env[`${BRAND.envPrefix}_FAILPOINT`] === name) process.kill(process.pid, 'SIGKILL')
  fired = name
  resolve?.(name)
  throw new Crash(name)
}
export const crashed = (): boolean => fired !== null
