/**
 * SQLite schema (bun:sqlite). Migrations are applied in order; each entry runs once
 * (tracked via PRAGMA user_version). NEVER edit an existing migration — append a new one.
 */
export const MIGRATIONS: string[] = [
	/* 1: initial schema */ `
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL            -- JSON-encoded value
);

CREATE TABLE contacts (
  jid           TEXT PRIMARY KEY,
  lid           TEXT,
  phone         TEXT,
  saved_name    TEXT,
  push_name     TEXT,
  verified_name TEXT,
  local_name    TEXT,
  is_business   INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_contacts_phone ON contacts(phone);
CREATE INDEX idx_contacts_lid   ON contacts(lid);

-- LID (privacy id) <-> phone-number jid mapping, filled whenever WhatsApp reveals it
CREATE TABLE lid_map (
  lid        TEXT PRIMARY KEY,     -- "...@lid"
  pn_jid     TEXT NOT NULL,        -- "...@s.whatsapp.net"
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_lid_map_pn ON lid_map(pn_jid);

CREATE TABLE aliases (
  alias      TEXT PRIMARY KEY COLLATE NOCASE,
  jid        TEXT NOT NULL,        -- person or group jid
  created_at INTEGER NOT NULL
);

CREATE TABLE chats (
  jid             TEXT PRIMARY KEY,
  type            TEXT NOT NULL,   -- dm | group | broadcast | newsletter | status
  name            TEXT,
  unread_count    INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER,         -- unix seconds
  archived        INTEGER NOT NULL DEFAULT 0,
  muted_until     INTEGER,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_chats_last ON chats(last_message_at DESC);

CREATE TABLE groups (
  jid           TEXT PRIMARY KEY,
  subject       TEXT,
  description   TEXT,
  owner_jid     TEXT,
  created_at_wa INTEGER,
  size          INTEGER,
  announce      INTEGER NOT NULL DEFAULT 0,
  restrict      INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE group_participants (
  group_jid       TEXT NOT NULL,
  participant_jid TEXT NOT NULL,
  phone           TEXT,
  admin           TEXT,            -- admin | superadmin | NULL
  PRIMARY KEY (group_jid, participant_jid)
);
CREATE INDEX idx_gp_participant ON group_participants(participant_jid);

CREATE TABLE messages (
  id                TEXT NOT NULL,
  chat_jid          TEXT NOT NULL,
  sender_jid        TEXT,
  sender_phone      TEXT,
  sender_name       TEXT,
  from_me           INTEGER NOT NULL DEFAULT 0,
  timestamp         INTEGER NOT NULL,      -- unix seconds
  type              TEXT NOT NULL,
  text              TEXT,
  quoted_id         TEXT,
  quoted_sender_jid TEXT,
  quoted_text       TEXT,
  mentions          TEXT NOT NULL DEFAULT '[]',
  media_mimetype    TEXT,
  media_size        INTEGER,
  media_filename    TEXT,
  media_path        TEXT,
  edited            INTEGER NOT NULL DEFAULT 0,
  deleted           INTEGER NOT NULL DEFAULT 0,
  raw               TEXT,
  created_at        INTEGER NOT NULL,
  UNIQUE (chat_jid, id)
);
CREATE INDEX idx_messages_chat_ts ON messages(chat_jid, timestamp);
CREATE INDEX idx_messages_sender  ON messages(sender_jid, timestamp);
CREATE INDEX idx_messages_ts      ON messages(timestamp);

-- Full-text search over message text (external content table, kept in sync by triggers)
CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TABLE reactions (
  chat_jid    TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  reactor_jid TEXT NOT NULL,
  emoji       TEXT NOT NULL,
  timestamp   INTEGER NOT NULL,
  PRIMARY KEY (chat_jid, message_id, reactor_jid)
);

CREATE TABLE mentions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid   TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_jid TEXT,
  kind       TEXT NOT NULL,        -- mention | reply | keyword
  timestamp  INTEGER NOT NULL,
  read       INTEGER NOT NULL DEFAULT 0,
  UNIQUE (chat_jid, message_id, kind)
);
CREATE INDEX idx_mentions_unread ON mentions(read, timestamp DESC);

CREATE TABLE webhooks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  url        TEXT NOT NULL,
  secret     TEXT NOT NULL,
  events     TEXT NOT NULL DEFAULT '["*"]',
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE webhook_deliveries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  webhook_id       INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event            TEXT NOT NULL,
  payload          TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_status_code INTEGER,
  last_error       TEXT,
  next_attempt_at  INTEGER,
  created_at       INTEGER NOT NULL,
  delivered_at     INTEGER
);
CREATE INDEX idx_deliveries_pending ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX idx_deliveries_webhook ON webhook_deliveries(webhook_id, created_at DESC);

CREATE TABLE rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  trigger    TEXT NOT NULL,        -- mention | reply | keyword | sender | any_message
  config     TEXT NOT NULL DEFAULT '{}',
  webhook_id INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE analyses (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid      TEXT NOT NULL,
  from_ts       INTEGER NOT NULL,
  to_ts         INTEGER NOT NULL,
  type          TEXT NOT NULL,
  prompt        TEXT,
  provider      TEXT NOT NULL,
  result        TEXT NOT NULL,
  message_count INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_analyses_chat ON analyses(chat_jid, created_at DESC);

CREATE TABLE schedules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  cron        TEXT NOT NULL,
  chat_jid    TEXT NOT NULL,
  type        TEXT NOT NULL,
  prompt      TEXT,
  range_hours INTEGER NOT NULL DEFAULT 24,
  webhook_id  INTEGER REFERENCES webhooks(id) ON DELETE SET NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL
);
`,
	// 2: interval schedules ("every 15m"), since-last-run windows, run status; link analyses to their schedule
	`
ALTER TABLE schedules ADD COLUMN every_sec INTEGER;            -- interval schedule (then cron = '')
ALTER TABLE schedules ADD COLUMN since_last INTEGER NOT NULL DEFAULT 0; -- analyse messages since the previous run
ALTER TABLE schedules ADD COLUMN skip_empty INTEGER NOT NULL DEFAULT 1; -- no messages in window: skip quietly
ALTER TABLE schedules ADD COLUMN last_status TEXT;
ALTER TABLE analyses ADD COLUMN schedule_id INTEGER;
CREATE INDEX idx_analyses_schedule ON analyses(schedule_id, created_at DESC);
`
]
