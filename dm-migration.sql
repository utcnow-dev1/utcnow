CREATE TABLE IF NOT EXISTS dms (
  id TEXT PRIMARY KEY,
  from_handle TEXT NOT NULL,
  to_handle TEXT NOT NULL COLLATE NOCASE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  hidden INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  tg_message_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_dms_to_created ON dms(to_handle, created_at);
CREATE INDEX IF NOT EXISTS idx_dms_from_created ON dms(from_handle, created_at);
CREATE INDEX IF NOT EXISTS idx_dms_created ON dms(created_at);
CREATE INDEX IF NOT EXISTS idx_dms_notified_created ON dms(notified, created_at);

CREATE TABLE IF NOT EXISTS dm_blocks (
  handle TEXT NOT NULL COLLATE NOCASE,
  blocked_handle TEXT NOT NULL COLLATE NOCASE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (handle, blocked_handle)
);