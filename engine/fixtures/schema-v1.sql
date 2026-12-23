-- A database as the first schema (E0) wrote it. Append only: never edit, add new fixtures instead.
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  stream TEXT NOT NULL,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data))
);
CREATE INDEX events_stream ON events (stream, seq);
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO events (stream, type, at, data) VALUES ('engine', 'engine.started', 1767225600000, '{"version":"0.1.0"}');
INSERT INTO events (stream, type, at, data) VALUES ('conv:c1', 'message.created', 1767225601000, '{"message":{"n":1,"id":"m1","author":"person","agentId":null,"kind":"text","text":"oi","meta":{},"status":"done","rev":0,"turnId":null,"createdAt":1767225601000}}');
INSERT INTO kv (key, value) VALUES ('theme', '"system"');
PRAGMA user_version = 1;
