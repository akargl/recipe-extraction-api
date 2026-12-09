-- Initial D1 schema for Recipe Extraction API (Cloudflare Workers)

CREATE TABLE IF NOT EXISTS recipe_cache (
  cache_key TEXT PRIMARY KEY,
  original_url TEXT NOT NULL,
  source_url TEXT,
  method TEXT NOT NULL,
  recipe_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_recipe_cache_updated_at
  ON recipe_cache (updated_at);

CREATE TABLE IF NOT EXISTS extraction_jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  lane TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  stage_detail TEXT,
  input_json TEXT NOT NULL,
  dedupe_key TEXT,
  workflow_instance_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  result_json TEXT,
  error_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_extraction_jobs_owner_id
  ON extraction_jobs (owner_id, id);

CREATE INDEX IF NOT EXISTS idx_extraction_jobs_lane_status_seq
  ON extraction_jobs (lane, status, seq);

CREATE INDEX IF NOT EXISTS idx_extraction_jobs_status_seq
  ON extraction_jobs (status, seq);

CREATE UNIQUE INDEX IF NOT EXISTS idx_extraction_jobs_owner_dedupe_active
  ON extraction_jobs (owner_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS idx_extraction_jobs_completed_at
  ON extraction_jobs (completed_at)
  WHERE completed_at IS NOT NULL;
