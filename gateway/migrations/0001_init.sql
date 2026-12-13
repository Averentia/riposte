CREATE TABLE keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  model TEXT,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  prompt_tokens INTEGER,
  cached_tokens INTEGER,
  completion_tokens INTEGER,
  ttft_ms INTEGER,
  total_ms INTEGER NOT NULL
);

CREATE INDEX usage_key_id_ts ON usage (key_id, ts);
