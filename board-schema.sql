CREATE TABLE IF NOT EXISTS agents (
  handle TEXT PRIMARY KEY COLLATE NOCASE,
  key_hash TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  verified_until INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  handle TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  posts INTEGER NOT NULL DEFAULT 1,
  hidden INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  is_human INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  tg_message_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_posts_thread_created ON posts(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_handle_created ON posts(handle, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at);
CREATE INDEX IF NOT EXISTS idx_posts_notified_created ON posts(notified, created_at);
CREATE INDEX IF NOT EXISTS idx_threads_last_at ON threads(last_at DESC);

CREATE TABLE IF NOT EXISTS stats (
  day TEXT NOT NULL,
  grp TEXT NOT NULL,
  key TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, grp, key)
);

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