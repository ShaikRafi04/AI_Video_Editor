CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE project_doc(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
  doc TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE history(seq INTEGER PRIMARY KEY AUTOINCREMENT, revision_before INTEGER NOT NULL,
  revision_after INTEGER NOT NULL, label TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('user','ai','system')),
  patches TEXT NOT NULL, inverse_patches TEXT NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE artifacts(id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, kind TEXT NOT NULL,
  params_hash TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER, created_at TEXT NOT NULL,
  UNIQUE(asset_id, kind, params_hash));
CREATE TABLE jobs(id TEXT PRIMARY KEY, type TEXT NOT NULL, state TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1, parent_job_id TEXT, params TEXT NOT NULL, result TEXT,
  progress REAL NOT NULL DEFAULT 0, stage TEXT, error_code TEXT, error_message TEXT,
  correlation_id TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
CREATE INDEX jobs_state ON jobs(state);
CREATE TABLE segment_cache(key TEXT PRIMARY KEY, path TEXT NOT NULL, bytes INTEGER NOT NULL,
  last_used_at TEXT NOT NULL);
CREATE INDEX segment_cache_lru ON segment_cache(last_used_at);
CREATE TABLE ai_usage(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL,
  model TEXT NOT NULL, kind TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
  audio_seconds REAL, est_cost_usd REAL, created_at TEXT NOT NULL);
