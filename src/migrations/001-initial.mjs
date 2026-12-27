// The initial structure. Never change a step that has been released: add a new file, and add it to the list
// in ../database.mjs.
export const migration = { id: '001-initial', sql: `
-- The chat itself. Everything else can be derived again or concerns the current state.
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  request_id TEXT
);
CREATE UNIQUE INDEX messages_request_id ON messages(request_id) WHERE request_id IS NOT NULL;
-- After a new start (restart.mjs) the messages up to this one stay for the user to read, but no model is shown
-- them any more. Whatever goes into a request reads current_messages.
CREATE TABLE fresh_start (id INTEGER PRIMARY KEY CHECK(id=1), last_message_id INTEGER NOT NULL);
INSERT INTO fresh_start VALUES (1, 0);
CREATE VIEW current_messages AS SELECT * FROM messages WHERE id > (SELECT last_message_id FROM fresh_start);
-- Replies written after a web search.
CREATE TABLE grounded_reply (message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
-- Received and not answered yet; survives a restart.
CREATE TABLE web_message_queue (
  request_id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('processing', 'queued', 'completed')),
  kind TEXT NOT NULL DEFAULT 'queued' CHECK(kind IN ('direct', 'queued')),
  attachments_json TEXT
);
CREATE TABLE context_window (id INTEGER PRIMARY KEY CHECK(id=1), state_json TEXT NOT NULL);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','audio')),
  mime TEXT NOT NULL, bytes INTEGER NOT NULL, seconds REAL,
  sha256 TEXT NOT NULL, relative_path TEXT NOT NULL, description TEXT,
  request_id TEXT, message_id INTEGER REFERENCES messages(id), position INTEGER, created_at TEXT NOT NULL
);
CREATE INDEX attachments_message ON attachments(message_id);
CREATE INDEX attachments_hash ON attachments(sha256);
CREATE INDEX attachments_created ON attachments(created_at);

-- Lasting facts about him. A forgotten one stays in its row with confidence 0, so that it can come back.
CREATE TABLE memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  memory_key TEXT NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  evidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  previous_confidence REAL,
  UNIQUE(category, memory_key)
);
CREATE TABLE memory_message_source (
  category TEXT NOT NULL, memory_key TEXT NOT NULL, message_id INTEGER NOT NULL REFERENCES messages(id),
  PRIMARY KEY(category,memory_key,message_id)
);
CREATE TABLE attachment_memory_source (
  category TEXT NOT NULL, memory_key TEXT NOT NULL, attachment_id TEXT NOT NULL REFERENCES attachments(id),
  source TEXT NOT NULL DEFAULT 'attachment' CHECK(source = 'attachment'),
  PRIMARY KEY(category, memory_key, attachment_id)
);
-- Recent events and states he reported.
CREATE TABLE short_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_message_id INTEGER NOT NULL,
  said_at TEXT NOT NULL,
  event_day TEXT,
  time_scope TEXT NOT NULL,
  topic TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence TEXT NOT NULL,
  subject TEXT NOT NULL CHECK(subject = 'user'),
  status TEXT NOT NULL CHECK(status IN ('ongoing', 'completed', 'negated')),
  repeatable INTEGER NOT NULL CHECK(repeatable IN (0, 1)),
  habit_candidate TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 1,
  previous_confidence REAL,
  deleted_at TEXT,
  UNIQUE(source_message_id, topic)
);
CREATE INDEX short_events_said_at ON short_events(said_at);
CREATE INDEX short_events_topic ON short_events(topic, said_at);
CREATE TABLE attachment_event_source (
  event_id INTEGER NOT NULL REFERENCES short_events(id), attachment_id TEXT NOT NULL REFERENCES attachments(id),
  source TEXT NOT NULL DEFAULT 'attachment' CHECK(source = 'attachment'), PRIMARY KEY(event_id,attachment_id)
);
-- What she said about her own life.
CREATE TABLE self_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL CHECK(category IN ('possession','preference','ongoing','identity')),
  fact_key TEXT NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  previous_confidence REAL,
  evidence TEXT NOT NULL,
  source_message_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE(category, fact_key)
);
CREATE TABLE diary (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('night','daybreak','backfill')),
  source_first_id INTEGER NOT NULL,
  source_last_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  model TEXT,
  written_at TEXT NOT NULL,
  deleted_at TEXT NULL
);
CREATE INDEX diary_day ON diary(day);

-- Mood and relationship. A closed relationship leaves a mark; only a new start removes it.
CREATE TABLE emotional_state (
  id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL,
  state_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE emotional_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, input_hash TEXT NOT NULL,
  kind TEXT NOT NULL, intensity REAL NOT NULL, confidence REAL NOT NULL,
  evidence TEXT NOT NULL, blocked INTEGER NOT NULL
);
CREATE INDEX emotional_events_input ON emotional_events(input_hash, at);
CREATE TABLE relation_tombstone (
  kind TEXT PRIMARY KEY CHECK(kind='closed'),
  at INTEGER NOT NULL,
  source_message_id INTEGER,
  state_digest TEXT NOT NULL
);
CREATE TRIGGER relation_tombstone_no_update BEFORE UPDATE ON relation_tombstone
  BEGIN SELECT RAISE(ABORT, 'relation_tombstone 不可更新'); END;
CREATE TABLE proactive_state (
  id INTEGER PRIMARY KEY CHECK(id = 1), version INTEGER NOT NULL,
  state_json TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- What was chosen at the first setup and cannot be changed afterwards.
CREATE TABLE locked_choices (id INTEGER PRIMARY KEY CHECK(id = 1), neglect INTEGER NOT NULL CHECK(neglect IN (0, 1)));

-- What each turn did: codes, numbers and ids, never text.
CREATE TABLE turn (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL CHECK(channel IN ('direct','queued','proactive','api')),
  status  TEXT NOT NULL CHECK(status IN ('committed','failed','abandoned')),
  started_at TEXT NOT NULL,
  received_first_at TEXT, received_last_at TEXT,
  gen_started_at TEXT, gen_ended_at TEXT,
  ended_at TEXT NOT NULL,
  user_message_count INTEGER NOT NULL DEFAULT 0,
  first_user_message_id INTEGER, last_user_message_id INTEGER,
  assistant_message_count INTEGER NOT NULL DEFAULT 0,
  first_assistant_message_id INTEGER, last_assistant_message_id INTEGER,
  llm_calls INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  error_code TEXT,
  versions_json TEXT NOT NULL,
  turn_signals_json TEXT
);
CREATE TABLE turn_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id INTEGER NOT NULL REFERENCES turn(id),
  seq INTEGER NOT NULL, at TEXT NOT NULL,
  stage TEXT NOT NULL,
  code TEXT NOT NULL,
  duration_ms INTEGER, detail_json TEXT
);
-- One extraction job per message of his.
CREATE TABLE projection_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projector TEXT NOT NULL,
  version TEXT NOT NULL,
  source_message_id INTEGER NOT NULL REFERENCES messages(id),
  turn_id INTEGER REFERENCES turn(id),
  status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(projector, version, source_message_id)
);
` };
