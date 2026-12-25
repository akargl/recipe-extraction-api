-- Partial index for pruning stale active jobs without full table scans
CREATE INDEX IF NOT EXISTS idx_extraction_jobs_active_updated_at
  ON extraction_jobs (updated_at)
  WHERE status IN ('queued', 'running');
