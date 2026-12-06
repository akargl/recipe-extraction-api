import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { ExtractionResult, ExtractionStage } from "../extractors/types.js";
import {
  JOB_LANES,
  JOB_STAGES,
  JOB_STATUSES,
  type CancelStoreResult,
  type EnqueueJobParams,
  type EnqueueStoreResult,
  type ExtractionJob,
  type JobError,
  type JobInput,
  type JobLane,
  type JobQueueStore,
  type JobStage,
  type JobStatus,
  type RequeueJobOptions,
} from "./types.js";

export interface SqliteJobQueueStoreOptions {
  /** Path to the SQLite database file, or ":memory:" for an in-memory database. */
  dbPath: string;
  /** Clock function for deterministic testing (defaults to Date.now). */
  now?: () => number;
  /** ID generator for deterministic testing (defaults to `job_${randomUUID()}`). */
  generateId?: () => string;
}

interface RawJobRow {
  seq: number;
  id: string;
  owner_id: string;
  lane: string;
  status: string;
  stage: string;
  stage_detail: string | null;
  input_json: string;
  dedupe_key: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
  result_json: string | null;
  error_json: string | null;
}

const VALID_LANES = new Set<string>(JOB_LANES);
const VALID_STATUSES = new Set<string>(JOB_STATUSES);
const VALID_STAGES = new Set<string>(JOB_STAGES);

function parseJobRow(row: RawJobRow): ExtractionJob {
  const lane: JobLane = VALID_LANES.has(row.lane) ? (row.lane as JobLane) : "webpage";
  const status: JobStatus = VALID_STATUSES.has(row.status) ? (row.status as JobStatus) : "failed";
  const stage: JobStage = VALID_STAGES.has(row.stage) ? (row.stage as JobStage) : "failed";
  const input = JSON.parse(row.input_json) as JobInput;

  const job: ExtractionJob = {
    id: row.id,
    ownerId: row.owner_id,
    lane,
    status,
    stage,
    input,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (row.stage_detail !== null) {
    job.stageDetail = row.stage_detail;
  }
  if (row.dedupe_key !== null) {
    job.dedupeKey = row.dedupe_key;
  }
  if (row.started_at !== null) {
    job.startedAt = row.started_at;
  }
  if (row.completed_at !== null) {
    job.completedAt = row.completed_at;
  }
  if (row.result_json !== null) {
    job.result = JSON.parse(row.result_json) as ExtractionResult;
  }
  if (row.error_json !== null) {
    job.error = JSON.parse(row.error_json) as JobError;
  }

  return job;
}

function emptyLaneCounts(): Record<JobLane, number> {
  return { text: 0, webpage: 0, video: 0 };
}

const JOB_COLUMNS = `
  seq,
  id,
  owner_id,
  lane,
  status,
  stage,
  stage_detail,
  input_json,
  dedupe_key,
  attempts,
  created_at,
  updated_at,
  started_at,
  completed_at,
  result_json,
  error_json
`;

export class SqliteJobQueueStore implements JobQueueStore {
  readonly backend = "sqlite";

  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private readonly selectByIdStmt: StatementSync;
  private readonly selectActiveByDedupeStmt: StatementSync;
  private readonly countQueuedTotalStmt: StatementSync;
  private readonly countQueuedByLaneStmt: StatementSync;
  private readonly insertJobStmt: StatementSync;
  private readonly selectNextQueuedByLaneStmt: StatementSync;
  private readonly markRunningStmt: StatementSync;
  private readonly updateStageStmt: StatementSync;
  private readonly completeStmt: StatementSync;
  private readonly failStmt: StatementSync;
  private readonly requeueStmt: StatementSync;
  private readonly cancelStmt: StatementSync;
  private readonly queuePositionStmt: StatementSync;
  private readonly selectRunningStmt: StatementSync;
  private readonly requeueInterruptedStmt: StatementSync;
  private readonly failInterruptedStmt: StatementSync;
  private readonly pruneStmt: StatementSync;
  private readonly groupCountsStmt: StatementSync;
  private closed = false;

  constructor(options: SqliteJobQueueStoreOptions) {
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? (() => `job_${randomUUID()}`);

    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(options.dbPath);
    if (options.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");

    this.withTransaction(() => {
      this.db.exec(`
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
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          started_at INTEGER,
          completed_at INTEGER,
          result_json TEXT,
          error_json TEXT
        ) STRICT;
      `);

      // Atomic migration for SQLite job databases created before owner_id was introduced.
      const existingColumns = this.db.prepare("PRAGMA table_info(extraction_jobs)").all() as Array<{
        name?: string;
      }>;
      if (!existingColumns.some((col) => col.name === "owner_id")) {
        this.db.exec("ALTER TABLE extraction_jobs ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'anon';");
        this.db.exec(`
          UPDATE extraction_jobs
          SET dedupe_key = 'anon::' || dedupe_key
          WHERE owner_id = 'anon'
            AND dedupe_key IS NOT NULL
            AND dedupe_key NOT LIKE 'anon::%';
        `);
      }

      this.db.exec(`
        DROP INDEX IF EXISTS idx_extraction_jobs_dedupe_active;

        CREATE INDEX IF NOT EXISTS idx_extraction_jobs_owner_id
          ON extraction_jobs (owner_id, id);

        CREATE INDEX IF NOT EXISTS idx_extraction_jobs_lane_status_seq
          ON extraction_jobs (lane, status, seq);

        CREATE INDEX IF NOT EXISTS idx_extraction_jobs_status_seq
          ON extraction_jobs (status, seq);

        CREATE INDEX IF NOT EXISTS idx_extraction_jobs_owner_dedupe_active
          ON extraction_jobs (owner_id, dedupe_key)
          WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');

        CREATE INDEX IF NOT EXISTS idx_extraction_jobs_completed_at
          ON extraction_jobs (completed_at)
          WHERE completed_at IS NOT NULL;
      `);
    });

    this.selectByIdStmt = this.db.prepare(`
      SELECT ${JOB_COLUMNS}
      FROM extraction_jobs
      WHERE id = ?
    `);

    this.selectActiveByDedupeStmt = this.db.prepare(`
      SELECT ${JOB_COLUMNS}
      FROM extraction_jobs
      WHERE owner_id = ? AND dedupe_key = ? AND status IN ('queued', 'running')
      ORDER BY seq ASC
      LIMIT 1
    `);

    this.countQueuedTotalStmt = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM extraction_jobs
      WHERE status = 'queued'
    `);

    this.countQueuedByLaneStmt = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM extraction_jobs
      WHERE lane = ? AND status = 'queued'
    `);

    this.insertJobStmt = this.db.prepare(`
      INSERT INTO extraction_jobs (
        id,
        owner_id,
        lane,
        status,
        stage,
        stage_detail,
        input_json,
        dedupe_key,
        attempts,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, 'queued', 'queued', NULL, ?, ?, 0, ?, ?)
      RETURNING ${JOB_COLUMNS}
    `);

    this.selectNextQueuedByLaneStmt = this.db.prepare(`
      SELECT id
      FROM extraction_jobs
      WHERE lane = ? AND status = 'queued'
      ORDER BY seq ASC
      LIMIT 1
    `);

    this.markRunningStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'running',
          attempts = attempts + 1,
          started_at = ?,
          updated_at = ?
      WHERE id = ? AND status = 'queued'
      RETURNING ${JOB_COLUMNS}
    `);

    this.updateStageStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET stage = ?,
          stage_detail = ?,
          updated_at = ?
      WHERE id = ? AND status = 'running'
      RETURNING ${JOB_COLUMNS}
    `);

    this.completeStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'completed',
          stage = 'completed',
          stage_detail = NULL,
          result_json = ?,
          error_json = NULL,
          updated_at = ?,
          completed_at = ?
      WHERE id = ? AND status = 'running'
      RETURNING ${JOB_COLUMNS}
    `);

    this.failStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'failed',
          stage = 'failed',
          stage_detail = NULL,
          error_json = ?,
          updated_at = ?,
          completed_at = ?
      WHERE id = ? AND status = 'running'
      RETURNING ${JOB_COLUMNS}
    `);

    this.requeueStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'queued',
          stage = 'queued',
          stage_detail = ?,
          attempts = MAX(0, attempts - ?),
          started_at = NULL,
          updated_at = ?
      WHERE id = ? AND status = 'running'
      RETURNING ${JOB_COLUMNS}
    `);

    this.cancelStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'cancelled',
          stage = 'cancelled',
          stage_detail = NULL,
          updated_at = ?,
          completed_at = ?
      WHERE id = ? AND status IN ('queued', 'running')
      RETURNING ${JOB_COLUMNS}
    `);

    this.queuePositionStmt = this.db.prepare(`
      SELECT COUNT(*) AS position
      FROM extraction_jobs
      WHERE lane = ?
        AND status = 'queued'
        AND seq <= (
          SELECT seq
          FROM extraction_jobs
          WHERE id = ? AND status = 'queued'
        )
    `);

    this.selectRunningStmt = this.db.prepare(`
      SELECT ${JOB_COLUMNS}
      FROM extraction_jobs
      WHERE status = 'running'
      ORDER BY seq ASC
    `);

    this.requeueInterruptedStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'queued',
          stage = 'queued',
          stage_detail = 'Re-queued after server restart',
          started_at = NULL,
          updated_at = ?
      WHERE id = ? AND status = 'running'
      RETURNING ${JOB_COLUMNS}
    `);

    this.failInterruptedStmt = this.db.prepare(`
      UPDATE extraction_jobs
      SET status = 'failed',
          stage = 'failed',
          stage_detail = NULL,
          error_json = ?,
          updated_at = ?,
          completed_at = ?
      WHERE id = ? AND status = 'running'
      RETURNING ${JOB_COLUMNS}
    `);

    this.pruneStmt = this.db.prepare(`
      DELETE FROM extraction_jobs
      WHERE status IN ('completed', 'failed', 'cancelled')
        AND completed_at IS NOT NULL
        AND completed_at <= ?
    `);

    this.groupCountsStmt = this.db.prepare(`
      SELECT lane, status, COUNT(*) AS count
      FROM extraction_jobs
      WHERE status IN ('queued', 'running')
      GROUP BY lane, status
    `);
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if transaction is no longer active.
      }
      throw err;
    }
  }

  enqueue(params: EnqueueJobParams): EnqueueStoreResult {
    return this.withTransaction(() => {
      if (params.dedupeKey !== undefined) {
        const existing = this.selectActiveByDedupeStmt.get(params.ownerId, params.dedupeKey) as
          | RawJobRow
          | undefined;
        if (existing) {
          return {
            kind: "deduplicated",
            job: parseJobRow(existing),
          };
        }
      }

      const globalRow = this.countQueuedTotalStmt.get() as { count: number } | undefined;
      const globalQueued = Number(globalRow?.count ?? 0);
      if (globalQueued >= params.maxQueueSize) {
        return {
          kind: "queue_full",
          scope: "global",
          lane: params.lane,
          queued: globalQueued,
          limit: params.maxQueueSize,
        };
      }

      if (params.maxLaneQueueSize !== undefined && params.maxLaneQueueSize > 0) {
        const laneRow = this.countQueuedByLaneStmt.get(params.lane) as
          | { count: number }
          | undefined;
        const laneQueued = Number(laneRow?.count ?? 0);
        if (laneQueued >= params.maxLaneQueueSize) {
          return {
            kind: "queue_full",
            scope: "lane",
            lane: params.lane,
            queued: laneQueued,
            limit: params.maxLaneQueueSize,
          };
        }
      }

      const nowMs = this.now();
      const id = this.generateId();
      const inserted = this.insertJobStmt.get(
        id,
        params.ownerId,
        params.lane,
        JSON.stringify(params.input),
        params.dedupeKey ?? null,
        nowMs,
        nowMs,
      ) as unknown as RawJobRow;

      return {
        kind: "enqueued",
        job: parseJobRow(inserted),
      };
    });
  }

  claimNext(lane: JobLane): ExtractionJob | undefined {
    return this.withTransaction(() => {
      const next = this.selectNextQueuedByLaneStmt.get(lane) as { id: string } | undefined;
      if (!next) {
        return undefined;
      }

      const nowMs = this.now();
      const claimed = this.markRunningStmt.get(nowMs, nowMs, next.id) as RawJobRow | undefined;
      return claimed ? parseJobRow(claimed) : undefined;
    });
  }

  updateStage(id: string, stage: ExtractionStage, stageDetail?: string): ExtractionJob | undefined {
    const nowMs = this.now();
    const updated = this.updateStageStmt.get(stage, stageDetail ?? null, nowMs, id) as
      | RawJobRow
      | undefined;
    return updated ? parseJobRow(updated) : undefined;
  }

  complete(id: string, result: ExtractionResult): ExtractionJob | undefined {
    const nowMs = this.now();
    const updated = this.completeStmt.get(JSON.stringify(result), nowMs, nowMs, id) as
      | RawJobRow
      | undefined;
    return updated ? parseJobRow(updated) : undefined;
  }

  fail(id: string, error: JobError): ExtractionJob | undefined {
    const nowMs = this.now();
    const updated = this.failStmt.get(JSON.stringify(error), nowMs, nowMs, id) as
      | RawJobRow
      | undefined;
    return updated ? parseJobRow(updated) : undefined;
  }

  requeue(id: string, options?: RequeueJobOptions): ExtractionJob | undefined {
    const nowMs = this.now();
    const refund = options?.refundAttempt ? 1 : 0;
    const detail = options?.detail ?? null;
    const updated = this.requeueStmt.get(detail, refund, nowMs, id) as RawJobRow | undefined;
    return updated ? parseJobRow(updated) : undefined;
  }

  cancel(id: string, ownerId?: string): CancelStoreResult | undefined {
    return this.withTransaction(() => {
      const existing = this.selectByIdStmt.get(id) as RawJobRow | undefined;
      if (!existing) {
        return undefined;
      }

      if (ownerId !== undefined && existing.owner_id !== ownerId) {
        return undefined;
      }

      if (existing.status === "cancelled") {
        return { kind: "already_cancelled", job: parseJobRow(existing) };
      }

      if (existing.status === "completed" || existing.status === "failed") {
        return { kind: "not_cancellable", job: parseJobRow(existing) };
      }

      const wasRunning = existing.status === "running";
      const nowMs = this.now();
      const updated = this.cancelStmt.get(nowMs, nowMs, id) as RawJobRow | undefined;
      if (!updated) {
        return undefined;
      }

      return {
        kind: "cancelled",
        job: parseJobRow(updated),
        wasRunning,
      };
    });
  }

  getById(id: string, ownerId?: string): ExtractionJob | undefined {
    const row = this.selectByIdStmt.get(id) as RawJobRow | undefined;
    if (!row) {
      return undefined;
    }
    if (ownerId !== undefined && row.owner_id !== ownerId) {
      return undefined;
    }
    return parseJobRow(row);
  }

  getQueuePosition(id: string, lane: JobLane): number | undefined {
    const row = this.queuePositionStmt.get(lane, id) as { position: number } | undefined;
    const position = Number(row?.position ?? 0);
    return position > 0 ? position : undefined;
  }

  recoverInterrupted(maxAttempts: number): {
    requeued: ExtractionJob[];
    failed: ExtractionJob[];
  } {
    return this.withTransaction(() => {
      const runningRows = this.selectRunningStmt.all() as unknown as RawJobRow[];
      const requeued: ExtractionJob[] = [];
      const failed: ExtractionJob[] = [];
      const nowMs = this.now();

      for (const row of runningRows) {
        if (row.attempts < maxAttempts) {
          const updated = this.requeueInterruptedStmt.get(nowMs, row.id) as RawJobRow | undefined;
          if (updated) {
            requeued.push(parseJobRow(updated));
          }
        } else {
          const err: JobError = {
            code: "INTERNAL_ERROR",
            message: "Extraction job was interrupted by a server restart and exceeded retry attempts.",
            status: 500,
          };
          const updated = this.failInterruptedStmt.get(
            JSON.stringify(err),
            nowMs,
            nowMs,
            row.id,
          ) as RawJobRow | undefined;
          if (updated) {
            failed.push(parseJobRow(updated));
          }
        }
      }

      return { requeued, failed };
    });
  }

  pruneExpired(olderThanTimestampMs: number): number {
    const res = this.pruneStmt.run(olderThanTimestampMs);
    return Number(res.changes);
  }

  getCounts(): {
    queued: Record<JobLane, number>;
    running: Record<JobLane, number>;
  } {
    const queued = emptyLaneCounts();
    const running = emptyLaneCounts();
    const rows = this.groupCountsStmt.all() as unknown as Array<{
      lane: string;
      status: string;
      count: number;
    }>;

    for (const row of rows) {
      if (!VALID_LANES.has(row.lane)) continue;
      const lane = row.lane as JobLane;
      if (row.status === "queued") {
        queued[lane] = Number(row.count);
      } else if (row.status === "running") {
        running[lane] = Number(row.count);
      }
    }

    return { queued, running };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
