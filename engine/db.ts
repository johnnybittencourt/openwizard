import { DatabaseSync } from 'node:sqlite'
import type { Clock } from './clock.js'
import { type AnyEvent, Crash, crashed, EVENT_TYPES, type EventData, type EventType } from './model.js'
import { hideFieldValues, hideTyped, hideTypedRequest, readsFields, typedName, typesText } from '../shared/agentTools.js'
import { estimate, inputWithoutCache } from './usage.js'

export type Db = DatabaseSync

// Append only: a shipped migration never changes. user_version = how many have run.
const MIGRATIONS: (string | ((db: Db) => void))[] = [
  `CREATE TABLE events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     stream TEXT NOT NULL,
     type TEXT NOT NULL,
     at INTEGER NOT NULL,
     data TEXT NOT NULL CHECK (json_valid(data))
   );
   CREATE INDEX events_stream ON events (stream, seq);
   CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // E1. CHECKs only on state machines, booleans and sets fixed by the spec; open types are validated in TS
  // (SQLite cannot widen a CHECK without rebuilding the table).
  `CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events_append_only'); END;
   CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events_append_only'); END;

   CREATE TABLE receipts (
     command_id   TEXT PRIMARY KEY,                  -- same command id -> same receipt
     type         TEXT NOT NULL,
     payload_hash TEXT NOT NULL,                     -- sha256(canonical payload); same id + other hash -> 409
     receipt      TEXT NOT NULL CHECK (json_valid(receipt)),
     at           INTEGER NOT NULL
   );
   CREATE TRIGGER receipts_immutable BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT,'receipt_immutable'); END;

   CREATE TABLE agents (
     id           TEXT PRIMARY KEY,
     name         TEXT NOT NULL,
     instructions TEXT NOT NULL DEFAULT '',          -- 8 KiB cap checked by the command (Windows argv)
     provider     TEXT NOT NULL,
     model        TEXT,                              -- NULL = provider default (claude stores 'sonnet' on create)
     effort       TEXT,
     level        TEXT NOT NULL DEFAULT 'ask' CHECK (level IN ('ask','edits','full')),
     slots        INTEGER NOT NULL DEFAULT 1 CHECK (slots BETWEEN 1 AND 4),
     fallbacks    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(fallbacks) AND json_array_length(fallbacks) <= 3),
     endpoint     TEXT,
     api_key_env  TEXT,                              -- the variable NAME; its value never enters the db (ADR-003 exception)
     created_at   INTEGER NOT NULL,
     archived_at  INTEGER
   );

   CREATE TABLE conversations (
     id          TEXT PRIMARY KEY,
     agent_id    TEXT NOT NULL REFERENCES agents(id),
     title       TEXT NOT NULL DEFAULT '',          -- first 60 chars of the first message (no model call)
     cwd         TEXT NOT NULL,                      -- default ~/<dataDir>/chats/<id>; fixed
     created_at  INTEGER NOT NULL,
     archived_at INTEGER
   );

   CREATE TABLE messages (
     n               INTEGER PRIMARY KEY AUTOINCREMENT,  -- global order = handoff cursor
     id              TEXT NOT NULL UNIQUE,               -- person: client nonce (idempotent send)
     conversation_id TEXT NOT NULL REFERENCES conversations(id),
     author          TEXT NOT NULL,                      -- person|agent|system
     agent_id        TEXT REFERENCES agents(id),
     turn_id         TEXT,
     kind            TEXT NOT NULL DEFAULT 'text',       -- text|handoff|notice|continue
     text            TEXT NOT NULL DEFAULT '',           -- handoff: exactly what was sent
     meta            TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),  -- notice: Notice; handoff: HandoffMeta
     status          TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('streaming','done','interrupted','failed')),
     rev             INTEGER NOT NULL DEFAULT 0,
     created_at      INTEGER NOT NULL,
     CHECK (author <> 'agent' OR (turn_id IS NOT NULL AND agent_id IS NOT NULL))
   );
   CREATE INDEX messages_conv ON messages (conversation_id, n);
   CREATE UNIQUE INDEX messages_one_reply_per_turn ON messages (turn_id) WHERE author = 'agent';

   CREATE TABLE deliveries (
     id              TEXT PRIMARY KEY,
     message_id      TEXT REFERENCES messages(id),       -- NULL only for kind 'compact'
     conversation_id TEXT NOT NULL REFERENCES conversations(id),
     agent_id        TEXT NOT NULL REFERENCES agents(id),
     lane            TEXT NOT NULL,                      -- '<conversation>:<agent>'
     kind            TEXT NOT NULL DEFAULT 'message',    -- message|continue|compact
     sender_kind     TEXT NOT NULL,                      -- person|system|agent|routine
     origin          TEXT NOT NULL DEFAULT 'chat',
     root_id         TEXT NOT NULL,
     parent_id       TEXT REFERENCES deliveries(id),
     mode            TEXT NOT NULL DEFAULT 'queue' CHECK (mode IN ('queue','steer')),
     front           INTEGER NOT NULL DEFAULT 0 CHECK (front IN (0,1)),
     state           TEXT NOT NULL DEFAULT 'queued'
                     CHECK (state IN ('queued','starting','running','done','failed','interrupted','cancelled')),
     turn_id         TEXT,
     pin_session     TEXT,                               -- a continuation runs only in this session
     attempt         INTEGER NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 1),   -- repeat at most once
     tried           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tried) AND json_array_length(tried) <= 4),
     note            TEXT,                               -- cut note (<= 10 lines of <= 160 chars)
     hold_reason     TEXT,                               -- HoldReason
     hold_until      INTEGER,
     reason          TEXT,                               -- DeliveryReason (final)
     error           TEXT CHECK (error IS NULL OR json_valid(error)),
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL,
     UNIQUE (message_id, agent_id),
     CHECK (state <> 'running' OR turn_id IS NOT NULL),
     CHECK (state <> 'queued' OR turn_id IS NULL)
   );
   CREATE INDEX deliveries_open ON deliveries (state, created_at) WHERE state IN ('queued','starting','running');
   CREATE INDEX deliveries_turn ON deliveries (turn_id) WHERE turn_id IS NOT NULL;
   CREATE UNIQUE INDEX deliveries_one_continue ON deliveries (parent_id) WHERE kind = 'continue';
   CREATE TRIGGER deliveries_final BEFORE UPDATE OF state ON deliveries
     WHEN OLD.state IN ('done','failed','interrupted','cancelled') AND NEW.state <> OLD.state
     BEGIN SELECT RAISE(ABORT,'delivery_final'); END;

   CREATE TABLE sessions (
     id                  TEXT PRIMARY KEY,
     conversation_id     TEXT NOT NULL REFERENCES conversations(id),
     agent_id            TEXT NOT NULL REFERENCES agents(id),
     provider            TEXT NOT NULL,
     provider_session_id TEXT,                           -- claude: our uuid; codex thread; ses_; ACP id; NULL when stateless
     started             INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0,1)),
     model               TEXT,
     system_prompt       TEXT NOT NULL,                  -- FROZEN at creation (cache prefix)
     instructions_seen   TEXT NOT NULL,
     seen_n              INTEGER NOT NULL DEFAULT 0,     -- last messages.n this session saw (advances in markSent)
     state               TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','retired')),
     retired_reason      TEXT,
     context_tokens      INTEGER, context_window INTEGER, cache_expires_at INTEGER,
     usage_mark          TEXT CHECK (usage_mark IS NULL OR json_valid(usage_mark)),   -- cumulative checkpoint (codex)
     created_at          INTEGER NOT NULL,
     last_turn_at        INTEGER
   );
   CREATE UNIQUE INDEX sessions_one_open ON sessions (conversation_id, agent_id, provider) WHERE state = 'open';
   CREATE UNIQUE INDEX sessions_native ON sessions (provider, provider_session_id) WHERE provider_session_id IS NOT NULL;

   CREATE TABLE turns (
     id                TEXT PRIMARY KEY,
     delivery_id       TEXT NOT NULL REFERENCES deliveries(id),
     lane              TEXT NOT NULL,
     agent_id          TEXT NOT NULL REFERENCES agents(id),
     conversation_id   TEXT NOT NULL REFERENCES conversations(id),
     session_id        TEXT NOT NULL REFERENCES sessions(id),
     provider          TEXT NOT NULL, model TEXT, effort TEXT,
     kind              TEXT NOT NULL,                     -- TurnKind
     level             TEXT NOT NULL CHECK (level IN ('ask','edits','full')),   -- the level actually used
     state             TEXT NOT NULL CHECK (state IN ('starting','running','stopping','completed','failed','interrupted')),
     end_reason        TEXT,                              -- TurnEndReason
     provider_turn_id  TEXT,
     acted             INTEGER NOT NULL DEFAULT 0 CHECK (acted IN (0,1)),
     acted_outward     INTEGER NOT NULL DEFAULT 0 CHECK (acted_outward IN (0,1)),
     open_tools        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(open_tools)),
     failure           TEXT CHECK (failure IS NULL OR json_valid(failure)),
     stop_requested_at INTEGER,
     written_at        INTEGER,                           -- write resolved (ack deadline)
     acked_at          INTEGER,
     first_output_at   INTEGER,
     created_at        INTEGER NOT NULL,
     ended_at          INTEGER,
     CHECK (acted_outward <= acted),
     CHECK ((state IN ('completed','failed','interrupted')) = (ended_at IS NOT NULL)),
     CHECK (state <> 'failed' OR failure IS NOT NULL)
   );
   CREATE UNIQUE INDEX turns_one_active_per_lane ON turns (lane) WHERE state IN ('starting','running','stopping');
   CREATE INDEX turns_agent_active ON turns (agent_id) WHERE state IN ('starting','running','stopping');
   CREATE INDEX turns_lane_recent ON turns (lane, created_at);
   CREATE TRIGGER turns_slot_limit BEFORE INSERT ON turns
     WHEN (SELECT count(*) FROM turns WHERE agent_id = NEW.agent_id AND state IN ('starting','running','stopping'))
          >= (SELECT slots FROM agents WHERE id = NEW.agent_id)
     BEGIN SELECT RAISE(ABORT,'no_free_slot'); END;
   CREATE TRIGGER turns_final BEFORE UPDATE OF state ON turns
     WHEN OLD.state IN ('completed','failed','interrupted') AND NEW.state <> OLD.state
     BEGIN SELECT RAISE(ABORT,'turn_final'); END;

   -- A delivery reaches a session at most once, by constraint. Row exists <=> maybe written.
   CREATE TABLE sends (
     delivery_id TEXT NOT NULL REFERENCES deliveries(id),
     session_id  TEXT NOT NULL REFERENCES sessions(id),
     turn_id     TEXT NOT NULL REFERENCES turns(id),
     at          INTEGER NOT NULL,
     PRIMARY KEY (delivery_id, session_id)
   ) WITHOUT ROWID;
   CREATE INDEX sends_turn ON sends (turn_id);

   CREATE TABLE effects (                                -- all bound to the process: run at most once
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     kind       TEXT NOT NULL,                           -- EffectKind
     lane       TEXT NOT NULL,
     dedupe_key TEXT UNIQUE,                             -- steer:<dlv> | interrupt:<turn> | answer:<attention>
     payload    TEXT NOT NULL CHECK (json_valid(payload)),
     state      TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','done','failed','retired')),
     error      TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX effects_open ON effects (lane, id) WHERE state IN ('pending','running');
   CREATE UNIQUE INDEX effects_one_running_per_lane ON effects (lane) WHERE state = 'running';
   CREATE TRIGGER effects_final BEFORE UPDATE OF state ON effects
     WHEN OLD.state IN ('done','failed','retired') AND NEW.state <> OLD.state
     BEGIN SELECT RAISE(ABORT,'effect_final'); END;
   CREATE TRIGGER effects_once BEFORE UPDATE OF state ON effects
     WHEN OLD.state = 'running' AND NEW.state = 'pending'
     BEGIN SELECT RAISE(ABORT,'effect_runs_once'); END;

   CREATE TABLE attention (
     id                  TEXT PRIMARY KEY,
     turn_id             TEXT NOT NULL REFERENCES turns(id),
     conversation_id     TEXT NOT NULL,
     kind                TEXT NOT NULL,                  -- approval|question (login, secret, review later)
     provider_request_id TEXT NOT NULL,
     summary             TEXT NOT NULL,                  -- redacted
     options             TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(options)),
     detail              TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
     level               TEXT NOT NULL,                  -- the turn's level when asked (evidence the level held)
     state               TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','answered','expired','cancelled')),
     decision            TEXT CHECK (decision IN ('allow','deny')),
     expires_at          INTEGER NOT NULL,
     created_at          INTEGER NOT NULL,
     closed_at           INTEGER,
     UNIQUE (turn_id, provider_request_id),
     CHECK ((state = 'pending') = (closed_at IS NULL)),
     CHECK (state <> 'answered' OR (decision IS NOT NULL AND closed_at <= expires_at)),   -- expired never becomes allowed
     CHECK (state <> 'expired' OR decision = 'deny')
   );
   CREATE INDEX attention_pending ON attention (expires_at) WHERE state = 'pending';
   CREATE TRIGGER attention_final BEFORE UPDATE OF state ON attention WHEN OLD.state <> 'pending'
     BEGIN SELECT RAISE(ABORT,'attention_final'); END;

   CREATE TABLE rests (                                  -- per computer; never per account
     provider TEXT NOT NULL,
     model    TEXT NOT NULL DEFAULT '',                  -- '' = whole provider/account
     reason   TEXT NOT NULL,                             -- limit|billing|rate|auth|no_start|network|stalled|provider
     until    INTEGER NOT NULL,
     strikes  INTEGER NOT NULL DEFAULT 1,
     detail   TEXT NOT NULL DEFAULT '',
     at       INTEGER NOT NULL,
     PRIMARY KEY (provider, model)
   );

   CREATE TABLE usage (                                  -- no FKs: outlives conversations
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     turn_id         TEXT UNIQUE,
     agent_id        TEXT, conversation_id TEXT, session_id TEXT,
     provider        TEXT NOT NULL, model TEXT,          -- model = resolved id when the provider reports it
     call_kind       TEXT NOT NULL,                      -- agent|continue|retry|fallback|compact|platform
     input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, reasoning INTEGER,   -- NULL = unknown
     context_tokens  INTEGER,
     cost_usd        REAL,
     cost_basis      TEXT,                               -- reported|estimated|local
     price_ref       TEXT,                               -- "prices.json@<date>:<model>"
     at              INTEGER NOT NULL
   );
   CREATE INDEX usage_at ON usage (at);`,
  // E2: chat. Soft delete (deleted_batch), projects from a folder, tool rows (redacted, details on demand), attachments by path.
  `CREATE TABLE projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL,
     folder TEXT NOT NULL UNIQUE,                      -- normalized: path.resolve, lowercase on win32
     created_at INTEGER NOT NULL, archived_at INTEGER);
   ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id);   -- NULL = no project
   ALTER TABLE conversations ADD COLUMN read_n INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE conversations ADD COLUMN cleared_at INTEGER;                         -- the next send retires open sessions
   ALTER TABLE messages ADD COLUMN deleted_batch TEXT;                              -- NULL = visible
   CREATE INDEX messages_batch ON messages (deleted_batch) WHERE deleted_batch IS NOT NULL;
   ALTER TABLE agents ADD COLUMN color INTEGER NOT NULL DEFAULT 1 CHECK (color BETWEEN 1 AND 8);
   ALTER TABLE attention ADD COLUMN note TEXT;
   ALTER TABLE attention ADD COLUMN decided_by TEXT;                                -- 'person'
   ALTER TABLE attention ADD COLUMN tool_id TEXT;
   CREATE TABLE tool_calls (
     turn_id TEXT NOT NULL REFERENCES turns(id), id TEXT NOT NULL,
     name TEXT NOT NULL, kind TEXT NOT NULL, verb TEXT NOT NULL, target TEXT,      -- target redacted
     state TEXT NOT NULL CHECK (state IN ('running','ok','failed','denied','cut')),
     text_at INTEGER NOT NULL,                         -- agent message length when the tool started
     input TEXT, output TEXT, output_cut INTEGER NOT NULL DEFAULT 0, exit_code INTEGER,   -- redacted, <= 8 KiB each
     added INTEGER, removed INTEGER, started_at INTEGER NOT NULL, ended_at INTEGER,
     PRIMARY KEY (turn_id, id));
   CREATE TABLE attachments (
     id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL,                            -- no FK: draft uploads precede the conversation
     message_id TEXT REFERENCES messages(id), name TEXT NOT NULL, mime TEXT NOT NULL,
     size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX attachments_conv ON attachments (conversation_id);
   CREATE INDEX attachments_msg ON attachments (message_id);
   UPDATE agents SET color = 1 + ((rowid - 1) % 8);`,
  // E3: queue order, plan, todos, checkpoints, rewinds, questions, worktree.
  `ALTER TABLE deliveries ADD COLUMN pos REAL NOT NULL DEFAULT 0;
   UPDATE deliveries SET pos = created_at;
   ALTER TABLE deliveries ADD COLUMN plan INTEGER NOT NULL DEFAULT 0 CHECK (plan IN (0,1));
   CREATE INDEX deliveries_lane_queue ON deliveries (lane, pos) WHERE state = 'queued';
   ALTER TABLE turns ADD COLUMN plan INTEGER NOT NULL DEFAULT 0 CHECK (plan IN (0,1));
   ALTER TABLE turns ADD COLUMN todos TEXT CHECK (todos IS NULL OR json_valid(todos));          -- TodoView[] <= 50
   ALTER TABLE tool_calls ADD COLUMN cp TEXT CHECK (cp IS NULL OR json_valid(cp));              -- {c, a, r, f, n}
   ALTER TABLE attention ADD COLUMN answers TEXT CHECK (answers IS NULL OR json_valid(answers)); -- AnswerView[]
   ALTER TABLE attachments ADD COLUMN attention_id TEXT;                                         -- files of a question answer
   ALTER TABLE conversations ADD COLUMN worktree TEXT CHECK (worktree IS NULL OR json_valid(worktree)); -- {branch, base, path}
   CREATE TABLE checkpoints (
     turn_id TEXT PRIMARY KEY REFERENCES turns(id),
     git_dir TEXT NOT NULL, root TEXT NOT NULL, shadow INTEGER NOT NULL CHECK (shadow IN (0,1)),
     before TEXT, after TEXT,
     state TEXT NOT NULL CHECK (state IN ('pending','ok','skipped')),
     skip TEXT,       -- no_git|git_old|home|untrusted|too_many|too_big|slow|late|error
     big TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(big)),      -- [{path,size,mtimeMs}] > 25 MiB
     secret TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(secret)), -- untracked secret-looking paths left out
     files INTEGER, added INTEGER, removed INTEGER, at INTEGER NOT NULL,
     CHECK (state <> 'ok' OR before IS NOT NULL)) WITHOUT ROWID;
   CREATE INDEX checkpoints_root ON checkpoints (root);
   CREATE TABLE cp_raw (                       -- exact bytes where they differ from Git's clean blob
     commit_id TEXT NOT NULL, path TEXT NOT NULL, blob TEXT NOT NULL,
     PRIMARY KEY (commit_id, path)) WITHOUT ROWID;
   CREATE TABLE turn_files (
     turn_id TEXT NOT NULL REFERENCES turns(id), path TEXT NOT NULL,   -- '/'-separated, relative to root
     status TEXT NOT NULL CHECK (status IN ('A','M','D','R','T')), old_path TEXT,
     added INTEGER, removed INTEGER,                                    -- NULL = binary
     PRIMARY KEY (turn_id, path)) WITHOUT ROWID;
   CREATE INDEX turn_files_path ON turn_files (path);
   CREATE TABLE rewinds (
     batch_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
     message_id TEXT NOT NULL, turn_id TEXT NOT NULL REFERENCES turns(id), from_n INTEGER NOT NULL,
     files INTEGER NOT NULL CHECK (files IN (0,1)),
     state TEXT NOT NULL CHECK (state IN ('checking','restoring','done','refused','failed','undoing','undone')),
     root TEXT,                                                     -- folder being rewritten (for locks/pump)
     paths TEXT CHECK (paths IS NULL OR json_valid(paths)),         -- [{path, blob|null, mode, wrote|null}]
     backup TEXT,
     cleared_at INTEGER,
     error TEXT CHECK (error IS NULL OR json_valid(error)),         -- {code, paths?}
     created_at INTEGER NOT NULL, closed_at INTEGER);
   CREATE UNIQUE INDEX rewinds_one_open ON rewinds (conversation_id) WHERE state IN ('checking','restoring','undoing');`,
  // E3 adjustments: a person message reads before the first turn that took it, not before its retry.
  `ALTER TABLE deliveries ADD COLUMN first_turn_id TEXT;                              -- kept by a retry or a fallback
   -- Older rows: the earliest turn it headed or still has a send in. A batched one's retried try left no trace: its last turn.
   UPDATE deliveries SET first_turn_id = COALESCE((SELECT t.id FROM turns t WHERE t.delivery_id = deliveries.id
     OR t.id IN (SELECT s.turn_id FROM sends s WHERE s.delivery_id = deliveries.id) ORDER BY t.created_at, t.rowid LIMIT 1), turn_id);`,
  // Automations: a scheduled flow into its own conversation (agent and project come from that conversation).
  `CREATE TABLE routines (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
     prompt TEXT NOT NULL,                                  -- the first agent step's, for lists
     schedule TEXT NOT NULL,                                -- five-field cron, local time
     quiet INTEGER NOT NULL DEFAULT 0,
     enabled INTEGER NOT NULL DEFAULT 1,
     next_at INTEGER,                                       -- null: paused or no future match
     last_at INTEGER,
     skipped INTEGER NOT NULL DEFAULT 0,
     steps TEXT NOT NULL CHECK (json_valid(steps)),         -- FlowStep[]
     layout TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(layout)),
     created_at INTEGER NOT NULL);
   CREATE INDEX routines_due ON routines (next_at) WHERE enabled = 1;
   CREATE TABLE routine_runs (                              -- one per run; the tick moves it step by step
     id TEXT PRIMARY KEY,
     routine_id TEXT NOT NULL,                              -- no FK: runs outlive a deleted routine's row briefly
     state TEXT NOT NULL CHECK (state IN ('running','waiting','done','failed','stopped')),
     step INTEGER NOT NULL DEFAULT 0,
     steps TEXT NOT NULL CHECK (json_valid(steps)),         -- RunStep[] (state, message id, result)
     started_at INTEGER NOT NULL,
     ended_at INTEGER);
   CREATE INDEX routine_runs_by ON routine_runs (routine_id, started_at);
   CREATE UNIQUE INDEX routine_runs_one_active ON routine_runs (routine_id) WHERE state IN ('running','waiting');`,
  // Accounts: more than one login per provider, each in its own app-managed folder (the CLI gets it as CLAUDE_CONFIG_DIR /
  // CODEX_HOME); no row = the CLI's own default login. Credentials stay in that folder, never in the db.
  `CREATE TABLE accounts (
     id TEXT PRIMARY KEY,
     provider TEXT NOT NULL,
     label TEXT NOT NULL,
     created_at INTEGER NOT NULL);
   ALTER TABLE agents ADD COLUMN account_id TEXT REFERENCES accounts(id);`,
  // Bots (optional mode): an agent with a persona (JSON: template, avatar). NULL = a plain agent, as before.
  `ALTER TABLE agents ADD COLUMN persona TEXT CHECK (persona IS NULL OR json_valid(persona));`,
  // Channels: a group of bots in one project (leader: {name, members}, member: {of}). NULL = plain chat.
  `ALTER TABLE conversations ADD COLUMN channel TEXT CHECK (channel IS NULL OR json_valid(channel));`,
  // Routine notifications: JSON {target, url, on} for posting run outcomes externally. NULL = off.
  `ALTER TABLE routines ADD COLUMN notify TEXT CHECK (notify IS NULL OR json_valid(notify));`,
  // Pull requests created by shell commands in a conversation.
  `CREATE TABLE conv_prs (
     conversation_id TEXT NOT NULL,
     url TEXT NOT NULL,
     number INTEGER NOT NULL,
     repo TEXT NOT NULL,
     title TEXT,
     state TEXT,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (conversation_id, url)
   );`,
  // Routine incoming webhook: optional 32-byte base64url secret token (NULL = off) and per-run received body.
  `ALTER TABLE routines ADD COLUMN webhook_token TEXT;
   ALTER TABLE routine_runs ADD COLUMN webhook_body TEXT;`,
  // Remote pairing & device sessions: sha256 hashes only (never raw codes or session tokens).
  `CREATE TABLE devices (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('owner','member')),
     session_hash TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     last_seen_at INTEGER NOT NULL,
     revoked_at INTEGER
   );
   CREATE TABLE pairing_codes (
     code_hash TEXT PRIMARY KEY,
     role TEXT NOT NULL CHECK (role IN ('owner','member')),
     expires_at INTEGER NOT NULL,
     used_at INTEGER
   );`,
  // Team message authors: nullable device id on messages (NULL = owner on this computer / Bearer).
  `ALTER TABLE messages ADD COLUMN author_device_id TEXT;`,
  // Pinned conversations and soft-delete (hidden) flag.
  `ALTER TABLE conversations ADD COLUMN pinned_at INTEGER;
   ALTER TABLE conversations ADD COLUMN deleted_at INTEGER;`,
  // Per-conversation model override (NULL = the agent's model).
  `ALTER TABLE conversations ADD COLUMN model TEXT;`,
  // Pull requests: what the last read of a linked one said (sync status), and the review guide written for one.
  `ALTER TABLE conv_prs ADD COLUMN draft INTEGER;
   ALTER TABLE conv_prs ADD COLUMN review TEXT;
   ALTER TABLE conv_prs ADD COLUMN checks TEXT;
   ALTER TABLE conv_prs ADD COLUMN head_sha TEXT;
   ALTER TABLE conv_prs ADD COLUMN updated_at INTEGER;
   ALTER TABLE conv_prs ADD COLUMN synced_at INTEGER;
   CREATE TABLE pr_review_guides (
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     guide TEXT NOT NULL CHECK (json_valid(guide)),
     PRIMARY KEY (repo, number)
   ) WITHOUT ROWID;`,
  // Snooze (out of the list until a time) and the generated title: 1 while the title is still the first-message placeholder.
  `ALTER TABLE conversations ADD COLUMN snoozed_until INTEGER;
   ALTER TABLE conversations ADD COLUMN snoozed_at INTEGER;
   ALTER TABLE conversations ADD COLUMN title_pending INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX conversations_title_pending ON conversations (id) WHERE title_pending = 1;`,
  // Logins (accounts and each CLI's default login: 'default:<provider>'): on/off, accent colour, load-balancing preference. The
  // models a provider lists (own ones added, built-in ones hidden, order) and the login a balanced conversation started on
  // ('' = the default login, NULL = the agent's own).
  `CREATE TABLE login_prefs (
     login TEXT PRIMARY KEY,
     enabled INTEGER NOT NULL DEFAULT 1,
     color TEXT,
     weight INTEGER NOT NULL DEFAULT 50) WITHOUT ROWID;
   CREATE TABLE provider_models (
     provider TEXT PRIMARY KEY,
     data TEXT NOT NULL CHECK (json_valid(data))) WITHOUT ROWID;
   ALTER TABLE conversations ADD COLUMN account_id TEXT;`,
  // GitLab keeps no viewed marks of its own: the files a person marked as viewed on a merge request (repo lowercase).
  `CREATE TABLE pr_viewed (
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     path TEXT NOT NULL,
     PRIMARY KEY (repo, number, path)
   ) WITHOUT ROWID;`,
  // Project agent team override: JSON {leaderId, members: [{agentId, model?, level?}]}. NULL = inherits personal default.
  `ALTER TABLE projects ADD COLUMN team TEXT CHECK (team IS NULL OR json_valid(team));`,
  // Helper model token usage (titles, prompt suggestions, branch names, commit/PR writing, review guides), separate from conversation usage.
  `CREATE TABLE helper_usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT,
     input INTEGER NOT NULL DEFAULT 0,
     output INTEGER NOT NULL DEFAULT 0,
     cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL,
     cached INTEGER NOT NULL DEFAULT 0,
     at INTEGER NOT NULL
   );
   CREATE INDEX helper_usage_at ON helper_usage (at);`,
  // Sharing: a project or a conversation shared with guests (scopes JSON), one-use invite links (sha256 only), the people who
  // joined (their device session lives in devices; peer_hash = sha256 of their app's link token), held guest messages, an
  // audit log per share, this machine's links into other people's shares, and the agents that are a guest's AIs.
  `CREATE TABLE shares (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL CHECK (kind IN ('project','conversation')),
     target_id TEXT NOT NULL,
     scopes TEXT NOT NULL CHECK (json_valid(scopes)),
     created_at INTEGER NOT NULL,
     revoked_at INTEGER
   );
   CREATE TABLE share_invites (
     code_hash TEXT PRIMARY KEY,
     share_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     used_at INTEGER
   ) WITHOUT ROWID;
   CREATE TABLE share_people (
     id TEXT PRIMARY KEY,
     share_id TEXT NOT NULL,
     name TEXT NOT NULL,
     device_id TEXT,
     peer_hash TEXT UNIQUE,
     peer_code_hash TEXT UNIQUE,
     peer_code_expires_at INTEGER,
     joined_at INTEGER NOT NULL,
     revoked_at INTEGER
   );
   CREATE INDEX share_people_device ON share_people (device_id);
   CREATE TABLE share_requests (
     id TEXT PRIMARY KEY,
     share_id TEXT NOT NULL,
     person_id TEXT NOT NULL,
     conversation_id TEXT NOT NULL,
     message_id TEXT NOT NULL UNIQUE,
     text TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','dismissed')),
     created_at INTEGER NOT NULL,
     resolved_at INTEGER
   );
   CREATE TABLE share_audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     share_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     actor TEXT NOT NULL,
     action TEXT NOT NULL,
     detail TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX share_audit_share ON share_audit (share_id, id);
   CREATE TABLE peer_links (
     id TEXT PRIMARY KEY,
     base TEXT NOT NULL,
     token TEXT NOT NULL,
     title TEXT NOT NULL,
     person_name TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   ALTER TABLE agents ADD COLUMN peer_person_id TEXT;`,
  // Joining from the app: the owner's name as their invites carry it, and the shares this machine joined from its own app
  // (the host's address, the guest session token, the peer link that lends this machine's AIs, if any).
  `ALTER TABLE shares ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';
   CREATE TABLE joined_shares (
     id TEXT PRIMARY KEY,
     base TEXT NOT NULL,
     share_id TEXT NOT NULL,
     person_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('project','conversation')),
     title TEXT NOT NULL,
     scopes TEXT NOT NULL CHECK (json_valid(scopes)),
     owner_name TEXT NOT NULL,
     person_name TEXT NOT NULL,
     session TEXT NOT NULL,
     peer_link_id TEXT,
     use_ais INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL,
     UNIQUE (base, share_id)
   );`,
  // Imported chats: when they arrived (idle time for auto-settle counts from then, so a fresh import does not settle everything)
  // and an explicit settle carried over from production (settled until new activity). Chats imported before this get "now".
  `ALTER TABLE conversations ADD COLUMN imported_at INTEGER;
   ALTER TABLE conversations ADD COLUMN settled_at INTEGER;
   UPDATE conversations SET imported_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
     WHERE id IN (SELECT json_extract(value, '$') FROM kv WHERE key LIKE 'import:chat:%');`,
  // Sharing is per project. Whole-app grants become nothing: member devices from the old "Convidar pessoa" pairing link (any
  // member session that is not a project guest's) are revoked with their unused codes, and conversation shares end with their
  // people (sessions, peer links, AIs), links and held messages. Those people are invited again to a project.
  `UPDATE devices SET revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
     WHERE role = 'member' AND revoked_at IS NULL AND id NOT IN (SELECT p.device_id FROM share_people p JOIN shares s ON s.id = p.share_id
       WHERE p.device_id IS NOT NULL AND p.revoked_at IS NULL AND s.revoked_at IS NULL AND s.kind = 'project');
   DELETE FROM pairing_codes WHERE role = 'member';
   UPDATE agents SET archived_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE archived_at IS NULL AND peer_person_id IN
     (SELECT p.id FROM share_people p JOIN shares s ON s.id = p.share_id WHERE s.kind = 'conversation');
   UPDATE share_people SET revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER), peer_hash = NULL, peer_code_hash = NULL
     WHERE revoked_at IS NULL AND share_id IN (SELECT id FROM shares WHERE kind = 'conversation');
   UPDATE share_invites SET used_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
     WHERE used_at IS NULL AND share_id IN (SELECT id FROM shares WHERE kind = 'conversation');
   UPDATE share_requests SET state = 'dismissed', resolved_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
     WHERE state = 'pending' AND share_id IN (SELECT id FROM shares WHERE kind = 'conversation');
   UPDATE shares SET revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE kind = 'conversation' AND revoked_at IS NULL;`,
  // Per-conversation auto-settle opt-out (1 = follow settings, 0 = never).
  `ALTER TABLE conversations ADD COLUMN auto_settle INTEGER NOT NULL DEFAULT 1 CHECK (auto_settle IN (0,1));`,
  // Per-delivery target override (routine steps choosing their own provider/account/model without fallback to another AI).
  `ALTER TABLE deliveries ADD COLUMN target TEXT CHECK (target IS NULL OR json_valid(target));`,
  // Rests are keyed by provider + account ('' = default login) + model, so one account's rest never blocks another account of the same provider.
  `CREATE TABLE rests_new (
     provider   TEXT NOT NULL,
     account_id TEXT NOT NULL DEFAULT '',
     model      TEXT NOT NULL DEFAULT '',
     reason     TEXT NOT NULL,
     until      INTEGER NOT NULL,
     strikes    INTEGER NOT NULL DEFAULT 1,
     detail     TEXT NOT NULL DEFAULT '',
     at         INTEGER NOT NULL,
     PRIMARY KEY (provider, account_id, model)
   );
   INSERT INTO rests_new (provider, account_id, model, reason, until, strikes, detail, at)
     SELECT provider, '', model, reason, until, strikes, detail, at FROM rests;
   DROP TABLE rests;
   ALTER TABLE rests_new RENAME TO rests;`,
  // Per-conversation provider override (switching AI/model in a bot conversation keeps agent_id on the bot).
  `ALTER TABLE conversations ADD COLUMN provider TEXT;`,
  // sha1 of the bot preamble this session last got; a change re-sends it as a '[rules update]'.
  `ALTER TABLE sessions ADD COLUMN bot_hash TEXT;`,
  // Remove per-agent slot limits: any number of lanes of the same agent may run in parallel.
  `DROP TRIGGER turns_slot_limit; ALTER TABLE agents DROP COLUMN slots; UPDATE deliveries SET hold_reason = NULL WHERE hold_reason = 'no_slot';`,
  // Chat lists and chat opens look rows up by conversation. The tool index covers what state() reads, so the up to 16 KiB of
  // input and output in each row stay unread; the hand-off one holds only the "[Do chat ...]" messages.
  `CREATE INDEX turns_conv ON turns (conversation_id, created_at);
   CREATE INDEX deliveries_conv ON deliveries (conversation_id);
   CREATE INDEX attention_conv ON attention (conversation_id, created_at);
   CREATE INDEX tool_calls_recent ON tool_calls (turn_id, started_at, name, verb);
   CREATE INDEX messages_do_chat ON messages (conversation_id, n) WHERE substr(text, 1, 10) = '[Do chat "';`,
  // Imported usage rows (their turn id says so) had their cache tokens inside the input too, so both counted twice.
  (db) => {
    const fix = db.prepare('UPDATE usage SET input = ?, cost_usd = ?, cost_basis = ?, price_ref = ? WHERE id = ?')
    for (const r of db.prepare(`SELECT id, model, input, output, cache_read, cache_write, cost_usd, cost_basis, price_ref FROM usage WHERE turn_id GLOB 'import:pt:*'`)
      .all() as { id: number; model: string | null; input: number | null; output: number | null; cache_read: number | null; cache_write: number | null; cost_usd: number | null; cost_basis: string | null; price_ref: string | null }[]) {
      const input = inputWithoutCache(r.input, r.cache_read, r.cache_write)
      if (input === r.input) continue
      if (r.cost_basis !== 'estimated') { fix.run(input, r.cost_usd, r.cost_basis, r.price_ref, r.id); continue }
      const est = estimate(r.model, { input: input ?? 0, output: r.output ?? 0, cacheRead: r.cache_read ?? 0, cacheWrite: r.cache_write ?? 0 })
      fix.run(input, est?.costUsd ?? null, est ? 'estimated' : null, est?.ref ?? null, r.id)
    }
  },
  // What an "allow in this chat" covers (GrantView), on the approval that gave it; NULL once taken back (ADR-058). The old wait for an
  // answer (10 min, no screen changes it) was saved along with any other setting: gone, so the default holds.
  `ALTER TABLE attention ADD COLUMN granted TEXT CHECK (granted IS NULL OR json_valid(granted));
   CREATE INDEX attention_granted ON attention (conversation_id) WHERE granted IS NOT NULL;
   UPDATE kv SET value = json_remove(value, '$.attentionTtlMs') WHERE key = 'settings' AND json_extract(value, '$.attentionTtlMs') = 600000;`,
  // The bots a guest called with @ in a message that waits for the owner (ids, JSON).
  `ALTER TABLE share_requests ADD COLUMN mentions TEXT;`,
  // Who else worked since a turn began, asked at every file change.
  `CREATE INDEX turns_ended ON turns (ended_at);`,
  // The newest text of each chat, for the sidebar: created_at is stored after the text, so without it every text was read.
  `CREATE INDEX messages_last ON messages (conversation_id, created_at) WHERE kind = 'text' AND deleted_batch IS NULL;`,
  // Old text chunks may go (trimDeltas): the message row got the same text in the same commit. Every other event stays append only.
  `DROP TRIGGER events_no_delete;
   CREATE TRIGGER events_no_delete BEFORE DELETE ON events WHEN OLD.type <> 'message.delta' BEGIN SELECT RAISE(ABORT,'events_append_only'); END;`,
]

export const SCHEMA_VERSION = MIGRATIONS.length

/** Once: what agents typed into pages before 1.1.1 (a password among it) leaves the calls, the approvals and their events.
 *  No schema step: 1.1.0 still opens this file. secure_delete: the old text is overwritten, not only unlinked. */
function forgetTyped(db: Db, onSlow?: () => void): void {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'attention'`).get() || db.prepare(`SELECT 1 FROM kv WHERE key = 'typed.hidden'`).get()) return
  onSlow?.()
  const parse = (s: string): unknown => {
    try {
      return JSON.parse(s)
    } catch {
      return null // cut at its cap: nothing of it is kept
    }
  }
  const like = (col: string, more = '') => `(${['browser\\_type', 'browser\\_fill', 'preview\\_type', 'preview\\_act', ...(more ? [more] : [])].map((n) => `${col} LIKE '%${n}%' ESCAPE '\\'`).join(' OR ')})`
  db.exec('PRAGMA secure_delete = ON')
  tx(db, () => {
    const call = db.prepare('UPDATE tool_calls SET name = ?, input = ?, output = ? WHERE rowid = ?')
    for (const r of db.prepare(`SELECT rowid AS id, name, input, output, state FROM tool_calls WHERE ${like('name', 'browser\\_read')}
      OR (input LIKE '%ToolName%' AND ${like('input', 'browser\\_read')})`).all() as { id: number; name: string; input: string | null; output: string | null; state: string }[]) {
      const input = r.input && parse(r.input)
      // An input cut at its cap no longer parses: a call named for typing loses it whole.
      if (typesText(r.name, input) || (!input && /preview_act$/i.test(r.name)))
        call.run(typedName(r.name), input ? JSON.stringify(hideTyped(input), null, 2) : null, r.state === 'failed' ? r.output : null, r.id)
      else if (readsFields(r.name, input) && r.output) call.run(r.name, r.input, hideFieldValues(r.output), r.id)
    }
    const ask = db.prepare('UPDATE attention SET detail = ?, summary = ? WHERE rowid = ?')
    for (const r of db.prepare(`SELECT rowid AS id, detail, summary FROM attention WHERE ${like('detail')} OR ${like('summary')}`).all() as { id: number; detail: string; summary: string }[]) {
      const old = { summary: r.summary, detail: parse(r.detail) }, now = hideTypedRequest(old)
      if (now !== old) ask.run(JSON.stringify(now.detail), now.summary, r.id)
    }
    db.exec(`UPDATE turns SET open_tools = '[]' WHERE open_tools LIKE '%browser\\_type%(%' ESCAPE '\\' OR open_tools LIKE '%browser\\_fill%(%' ESCAPE '\\'`)
    // Events are append only for everyone else; this is the one rewrite, inside the same commit.
    const seen = db.prepare(`SELECT seq, data FROM events WHERE type IN ('attention.changed', 'tool.changed') AND ${like('data')}`).all() as { seq: number; data: string }[]
    if (seen.length) {
      const guard = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'events_no_update'`).get() as { sql: string }).sql
      db.exec('DROP TRIGGER events_no_update')
      const event = db.prepare('UPDATE events SET data = ? WHERE seq = ?')
      for (const r of seen) {
        const data = parse(r.data) as { attention?: { summary: string; detail?: unknown }; tool?: { name: string; summary?: string }; view?: { name: string } } | null
        const attention = data?.attention && hideTypedRequest(data.attention)
        if (attention && attention !== data.attention) event.run(JSON.stringify({ ...data, attention }), r.seq)
        else if (data?.tool && typesText(data.tool.name)) {
          const name = typedName(data.tool.name), { summary: _, ...tool } = data.tool
          event.run(JSON.stringify({ ...data, tool: { ...tool, name }, ...(data.view && { view: { ...data.view, name } }) }), r.seq)
        }
      }
      db.exec(guard)
    }
    db.exec(`INSERT OR IGNORE INTO kv (key, value) VALUES ('typed.hidden', '1')`)
  })
  db.exec('PRAGMA secure_delete = OFF; PRAGMA wal_checkpoint(TRUNCATE)')
}

/** Opens (creating if needed) and migrates the engine db. `file` may be ":memory:". The folder must exist.
 *  Safe when two processes open the same file at once (desktop app and `npm start` sharing a data dir).
 *  onSlow: an existing database is about to be changed, which with a lot of data takes minutes and blocks this thread. */
export function openDb(file: string, onSlow?: () => void): Db {
  const db = new DatabaseSync(file)
  try {
    // busy_timeout first: switching a fresh file to WAL needs a lock another opener may hold.
    db.exec('PRAGMA busy_timeout = 5000')
    if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL')
    // FULL: a committed turn survives power loss (5-20 ms per commit on Windows, accepted).
    db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL')
    // Version read inside the write lock: whoever waited on another opener's migration sees it done.
    let made = false
    tx(db, () => {
      const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      if (version > SCHEMA_VERSION)
        throw new Error(`${file}: database schema v${version} is newer than this app knows (v${SCHEMA_VERSION}). Update the app.`)
      made = version === 0
      if (!made && version < SCHEMA_VERSION) onSlow?.()
      for (let v = version; v < SCHEMA_VERSION; v++) {
        const m = MIGRATIONS[v]!
        if (typeof m === 'string') db.exec(m)
        else m(db)
        db.exec(`PRAGMA user_version = ${v + 1}`)
      }
      // Idempotent repair (no schema step): the limit banner's "use <AI>" once rewrote a built-in agent's provider (Codex became Claude).
      if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'`).get()) db.exec(`UPDATE agents SET provider = id, model = NULL WHERE id IN ('claude','codex','gemini','antigravity','opencode') AND persona IS NULL AND provider <> id`)
    })
    forgetTyped(db, made ? undefined : onSlow)
    return db
  } catch (e) {
    db.close()
    throw e
  }
}

/** SQLite's own code of an error (13 = disk full, 11 = damaged...), undefined for anything else. */
export const sqliteCode = (e: unknown): number | undefined => {
  const n = (e as { errcode?: unknown } | null)?.errcode
  return typeof n === 'number' ? n & 0xff : undefined
}

const listeners = new WeakMap<Db, Set<() => void>>()

/** Calls fn after every COMMIT of a tx() on db (SSE reader, worker wake-up). Listeners must not throw. Returns unsubscribe. */
export function onCommit(db: Db, fn: () => void): () => void {
  let set = listeners.get(db)
  if (!set) listeners.set(db, (set = new Set()))
  set.add(fn)
  return () => void set.delete(fn)
}

/** Runs fn in one write transaction (BEGIN IMMEDIATE). Not re-entrant; fn must be synchronous.
 *  After a failpoint fired, refuses with Crash: a "dead" engine writes nothing more. */
let rehearsing: Db | null = null
/** What fn would do, without it happening: its transactions join one that is always rolled back, and nobody hears of it. */
export function dryRun<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) throw new Error('nested transaction')
  db.exec('BEGIN IMMEDIATE')
  rehearsing = db
  try {
    return fn()
  } finally {
    rehearsing = null
    db.exec('ROLLBACK')
  }
}
export function tx<T>(db: Db, fn: () => T): T {
  if (crashed()) throw new Crash('engine crashed')
  if (rehearsing === db) return fn()
  if (db.isTransaction) throw new Error('nested transaction')
  db.exec('BEGIN IMMEDIATE')
  let out: T
  try {
    out = fn()
    db.exec('COMMIT')
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
  for (const l of listeners.get(db) ?? []) l()
  return out
}

export type EngineEvent = { seq: number; stream: string; type: string; at: number; data: unknown }

// Upcasters turn an old event's data into today's shape. Add one when a shape changes; never edit stored rows.
// E2 views grew fields; events written before them get the defaults (tool.changed without `view` stays as is: the UI skips it).
// E3: queue items without mode/pos/plan sort by the event's time; turns without plan/todos; conversations without a worktree.
const UPCASTERS: { [K in EventType]?: (data: any, e: EngineEvent) => EventData[K] } = {
  'message.created': (d) => ({ ...d, message: { attachments: [], ...d.message } }),
  'agent.changed': (d) => ({ ...d, agent: { color: 1, ...d.agent } }),
  'conversation.changed': (d) => ({ ...d, conversation: { projectId: null, readN: 0, worktree: null, channel: null, pinnedAt: null, deleted: false, model: null, provider: null, autoSettle: true, titlePending: false, ...d.conversation } }),
  'attention.changed': (d) => ({ ...d, attention: { note: null, decidedBy: null, closedAt: null, toolId: null, detail: {}, ...d.attention } }),
  'delivery.changed': (d, e) => ({ ...d, delivery: { mode: 'queue', pos: e.at, plan: false, ...d.delivery } }),
  'turn.changed': (d) => ({ ...d, turn: { plan: false, todos: null, ...d.turn } }),
  'routine.changed': (d) => ({ ...d, routine: { notify: null, webhook: false, ...d.routine } }),
  'project.changed': (d) => ({ ...d, project: { team: null, ...d.project } }),
}
const KNOWN = new Set<string>(EVENT_TYPES)

/** Typed view of a stored event in today's shape; null for a type this version does not know (skip it, never fail). */
export function decodeEvent(e: EngineEvent): AnyEvent | null {
  if (!KNOWN.has(e.type)) return null
  const up = UPCASTERS[e.type as EventType]
  return { ...e, data: up ? up(e.data, e) : e.data } as AnyEvent
}

/** Appends one event and returns its seq. */
export function appendEvent(db: Db, clock: Clock, e: { stream: string; type: string; data: unknown }): number {
  const r = db
    .prepare('INSERT INTO events (stream, type, at, data) VALUES (?, ?, ?, ?)')
    .run(e.stream, e.type, clock.now(), JSON.stringify(e.data ?? null))
  return Number(r.lastInsertRowid)
}

/** Deletes the text chunks no screen can ask for any more (all but the newest `keep` events), a small commit at a time while go() says so.
 *  Outside tx(): waking its listeners at every batch would put off the engine's own tick. Cut halfway, the next call starts from the same mark: what is gone costs it nothing. */
export async function trimDeltas(db: Db, keep: number, go: () => boolean): Promise<void> {
  const BATCH = 2_000
  const { top, mark } = db.prepare(`SELECT (SELECT max(seq) FROM events) top, (SELECT value FROM kv WHERE key = 'events.trimmed') mark`).get() as { top: number | null; mark: string | null }
  const last = (top ?? 0) - keep
  const drop = db.prepare(`DELETE FROM events WHERE seq > ? AND seq <= ? AND type = 'message.delta'`)
  const save = db.prepare(`INSERT INTO kv (key, value) VALUES ('events.trimmed', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
  for (let at = Number(mark ?? 0); at < last && go(); await new Promise((ok) => setImmediate(ok))) {
    const to = Math.min(at + BATCH, last)
    drop.run(at, to)
    if (to === last) save.run(String(to)) // not at every batch: that is one more disk sync each
    at = to
  }
}

/** Events in seq order, optionally one stream, after a seq, capped. */
export function readEvents(db: Db, q: { stream?: string; afterSeq?: number; limit?: number } = {}): EngineEvent[] {
  const rows = db
    .prepare(
      `SELECT seq, stream, type, at, data FROM events WHERE seq > $after ${q.stream === undefined ? '' : 'AND stream = $stream'} ORDER BY seq LIMIT $limit`,
    )
    .all({ after: q.afterSeq ?? 0, limit: q.limit ?? -1, ...(q.stream === undefined ? {} : { stream: q.stream }) }) as Array<
    Omit<EngineEvent, 'data'> & { data: string }
  >
  return rows.map((r) => ({ ...r, data: JSON.parse(r.data) }))
}
