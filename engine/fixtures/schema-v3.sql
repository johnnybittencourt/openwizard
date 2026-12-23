-- An E2 database (schema v3): the shipped schema, then E2-style rows (queued deliveries, a finished turn, an attention). Append only: never edit, add new fixtures instead.
CREATE TABLE events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     stream TEXT NOT NULL,
     type TEXT NOT NULL,
     at INTEGER NOT NULL,
     data TEXT NOT NULL CHECK (json_valid(data))
   );
CREATE INDEX events_stream ON events (stream, seq);
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events_append_only'); END;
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
   , color INTEGER NOT NULL DEFAULT 1 CHECK (color BETWEEN 1 AND 8));
CREATE TABLE conversations (
     id          TEXT PRIMARY KEY,
     agent_id    TEXT NOT NULL REFERENCES agents(id),
     title       TEXT NOT NULL DEFAULT '',          -- first 60 chars of the first message (no model call)
     cwd         TEXT NOT NULL,                      -- default ~/<dataDir>/chats/<id>; fixed
     created_at  INTEGER NOT NULL,
     archived_at INTEGER
   , project_id TEXT REFERENCES projects(id), read_n INTEGER NOT NULL DEFAULT 0, cleared_at INTEGER);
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
     created_at      INTEGER NOT NULL, deleted_batch TEXT,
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
     closed_at           INTEGER, note TEXT, decided_by TEXT, tool_id TEXT,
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
CREATE INDEX usage_at ON usage (at);
CREATE TABLE projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL,
     folder TEXT NOT NULL UNIQUE,                      -- normalized: path.resolve, lowercase on win32
     created_at INTEGER NOT NULL, archived_at INTEGER);
CREATE INDEX messages_batch ON messages (deleted_batch) WHERE deleted_batch IS NOT NULL;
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
PRAGMA user_version = 3;
INSERT INTO events (stream, type, at, data) VALUES ('engine', 'conversation.changed', 1767225600000, '{"conversation":{"id":"c1","agentId":"a1","title":"oi","cwd":"/tmp/c1","archived":false,"projectId":"p1","readN":0}}');
INSERT INTO events (stream, type, at, data) VALUES ('conv:c1', 'turn.changed', 1767225601000, '{"turn":{"id":"t1","state":"completed","provider":"claude","model":"sonnet","kind":"normal","level":"ask","slow":false,"endReason":null,"failure":null}}');
INSERT INTO events (stream, type, at, data) VALUES ('conv:c1', 'delivery.changed', 1767225604000, '{"delivery":{"deliveryId":"d3","messageId":"m3","kind":"message","state":"queued","holdReason":null,"holdUntil":null,"reason":null,"turnId":null}}');
INSERT INTO events (stream, type, at, data) VALUES ('conv:c1', 'attention.changed', 1767225601800, '{"attention":{"id":"q1","turnId":"t1","kind":"approval","summary":"Bash: ls","options":[],"state":"answered","decision":"allow","expiresAt":1767226201000,"note":null,"decidedBy":"person","closedAt":1767225601800,"toolId":"u1","detail":{"tool":"Bash","input":{"command":"ls"}}}}');
INSERT INTO agents (id, name, provider, model, created_at, color) VALUES ('a1', 'Ana', 'claude', 'sonnet', 1767225600000, 1);
INSERT INTO projects (id, name, folder, created_at) VALUES ('p1', 'Loja', '/tmp/c1', 1767225600000);
INSERT INTO conversations (id, agent_id, title, cwd, created_at, project_id, read_n) VALUES ('c1', 'a1', 'oi', '/tmp/c1', 1767225600000, 'p1', 2);
INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m1', 'c1', 'person', 'oi', 1767225601000);
INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
  VALUES ('d1', 'm1', 'c1', 'a1', 'c1:a1', 'person', 'd1', 'done', 't1', 1767225601000, 1767225603000);
INSERT INTO sessions (id, conversation_id, agent_id, provider, provider_session_id, started, system_prompt, instructions_seen, seen_n, created_at)
  VALUES ('s1', 'c1', 'a1', 'claude', '00000000-0000-4000-8000-000000000001', 1, '', '', 2, 1767225601000);
INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, model, kind, level, state, acted, acted_outward, created_at, ended_at)
  VALUES ('t1', 'd1', 'c1:a1', 'a1', 'c1', 's1', 'claude', 'sonnet', 'normal', 'ask', 'completed', 1, 1, 1767225601000, 1767225603000);
INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES ('d1', 's1', 't1', 1767225601000);
INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, text, created_at) VALUES ('m2', 'c1', 'agent', 'a1', 't1', 'olá', 1767225602000);
INSERT INTO tool_calls (turn_id, id, name, kind, verb, target, state, text_at, started_at, ended_at)
  VALUES ('t1', 'u1', 'Bash', 'command', 'command', 'ls', 'ok', 0, 1767225601500, 1767225601900);
INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, detail, level, state, decision, expires_at, created_at, closed_at, decided_by, tool_id)
  VALUES ('q1', 't1', 'c1', 'approval', 'r1', 'Bash: ls', '{"tool":"Bash","input":{"command":"ls"}}', 'ask', 'answered', 'allow', 1767226201000, 1767225601500, 1767225601800, 'person', 'u1');
INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m3', 'c1', 'person', 'depois isso', 1767225604000);
INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m4', 'c1', 'person', 'e aquilo', 1767225605000);
INSERT INTO attachments (id, conversation_id, message_id, name, mime, size, sha256, path, created_at)
  VALUES ('f1', 'c1', 'm3', 'a.txt', 'text/plain', 2, 'b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c', '/tmp/att/c1/f1/a.txt', 1767225603500);
INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, hold_reason, created_at, updated_at)
  VALUES ('d3', 'm3', 'c1', 'a1', 'c1:a1', 'person', 'd3', 'queued', 'stopped', 1767225604000, 1767225604000);
INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, front, created_at, updated_at)
  VALUES ('d4', 'm4', 'c1', 'a1', 'c1:a1', 'person', 'd4', 'queued', 1, 1767225605000, 1767225605000);
