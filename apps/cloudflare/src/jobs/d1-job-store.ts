import {
  JOB_LANES,
  JOB_STAGES,
  JOB_STATUSES,
  type CancelStoreResult,
  type EnqueueJobParams,
  type EnqueueStoreResult,
  type ExtractionJob,
  type ExtractionResult,
  type ExtractionStage,
  type JobError,
  type JobInput,
  type JobLane,
  type JobStage,
  type JobStatus,
} from "@recipe-extraction/core/edge";

export interface D1JobStoreOptions {
  db: D1Database;
  now?: () => number;
  generateId?: () => string;
}

export interface D1ExtractionJob extends ExtractionJob {
  workflowInstanceId?: string;
}

export type D1CancelResult =
  | { kind: "cancelled"; job: D1ExtractionJob; wasRunning: boolean; workflowInstanceId?: string }
  | { kind: "already_cancelled"; job: D1ExtractionJob }
  | { kind: "not_cancellable"; job: D1ExtractionJob };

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
  workflow_instance_id: string | null;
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
  workflow_instance_id,
  attempts,
  created_at,
  updated_at,
  started_at,
  completed_at,
  result_json,
  error_json
`;

function parseJobRow(row: RawJobRow): D1ExtractionJob {
  const lane: JobLane = VALID_LANES.has(row.lane) ? (row.lane as JobLane) : "webpage";
  const status: JobStatus = VALID_STATUSES.has(row.status) ? (row.status as JobStatus) : "failed";
  const stage: JobStage = VALID_STAGES.has(row.stage) ? (row.stage as JobStage) : "failed";
  const input = JSON.parse(row.input_json) as JobInput;

  const job: D1ExtractionJob = {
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

  if (row.stage_detail !== null) job.stageDetail = row.stage_detail;
  if (row.dedupe_key !== null) job.dedupeKey = row.dedupe_key;
  if (row.workflow_instance_id !== null) job.workflowInstanceId = row.workflow_instance_id;
  if (row.started_at !== null) job.startedAt = row.started_at;
  if (row.completed_at !== null) job.completedAt = row.completed_at;
  if (row.result_json !== null) job.result = JSON.parse(row.result_json) as ExtractionResult;
  if (row.error_json !== null) job.error = JSON.parse(row.error_json) as JobError;

  return job;
}

function emptyLaneCounts(): Record<JobLane, number> {
  return { text: 0, webpage: 0, video: 0 };
}

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unique constraint failed/i.test(message);
}

/**
 * Cloudflare D1 job state store for Workflow-backed extraction jobs.
 * Uses a partial UNIQUE index on `(owner_id, dedupe_key) WHERE status IN ('queued', 'running')`
 * for race-safe deduplication without interactive transactions.
 */
export class D1JobStore {
  readonly backend = "d1-workflows";

  private readonly db: D1Database;
  private readonly now: () => number;
  private readonly generateId: () => string;

  constructor(options: D1JobStoreOptions) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? (() => `job_${crypto.randomUUID()}`);
  }

  async enqueue(params: EnqueueJobParams): Promise<EnqueueStoreResult> {
    if (params.dedupeKey !== undefined) {
      const existing = await this.findActiveByDedupe(params.ownerId, params.dedupeKey);
      if (existing) {
        return { kind: "deduplicated", job: existing };
      }
    }

    const globalRow = await this.db
      .prepare("SELECT COUNT(*) AS count FROM extraction_jobs WHERE status = 'queued'")
      .first<{ count: number }>();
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
      const laneRow = await this.db
        .prepare("SELECT COUNT(*) AS count FROM extraction_jobs WHERE lane = ? AND status = 'queued'")
        .bind(params.lane)
        .first<{ count: number }>();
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

    try {
      const inserted = await this.db
        .prepare(
          `INSERT INTO extraction_jobs (
            id,
            owner_id,
            lane,
            status,
            stage,
            stage_detail,
            input_json,
            dedupe_key,
            workflow_instance_id,
            attempts,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, 'queued', 'queued', NULL, ?, ?, NULL, 0, ?, ?)
          RETURNING ${JOB_COLUMNS}`,
        )
        .bind(
          id,
          params.ownerId,
          params.lane,
          JSON.stringify(params.input),
          params.dedupeKey ?? null,
          nowMs,
          nowMs,
        )
        .first<RawJobRow>();

      if (!inserted) {
        throw new Error("D1 INSERT into extraction_jobs returned no row.");
      }

      return {
        kind: "enqueued",
        job: parseJobRow(inserted),
      };
    } catch (err) {
      if (params.dedupeKey !== undefined && isUniqueConstraintError(err)) {
        const winner = await this.findActiveByDedupe(params.ownerId, params.dedupeKey);
        if (winner) {
          return { kind: "deduplicated", job: winner };
        }
      }
      throw err;
    }
  }

  private async findActiveByDedupe(
    ownerId: string,
    dedupeKey: string,
  ): Promise<D1ExtractionJob | undefined> {
    const row = await this.db
      .prepare(
        `SELECT ${JOB_COLUMNS}
        FROM extraction_jobs
        WHERE owner_id = ? AND dedupe_key = ? AND status IN ('queued', 'running')
        ORDER BY seq ASC
        LIMIT 1`,
      )
      .bind(ownerId, dedupeKey)
      .first<RawJobRow>();
    return row ? parseJobRow(row) : undefined;
  }

  async setWorkflowInstanceId(id: string, workflowInstanceId: string): Promise<void> {
    await this.db
      .prepare("UPDATE extraction_jobs SET workflow_instance_id = ? WHERE id = ?")
      .bind(workflowInstanceId, id)
      .run();
  }

  async markRunning(id: string, workflowInstanceId?: string): Promise<D1ExtractionJob | undefined> {
    const nowMs = this.now();
    const row = await this.db
      .prepare(
        `UPDATE extraction_jobs
        SET status = 'running',
            attempts = attempts + 1,
            workflow_instance_id = COALESCE(?, workflow_instance_id),
            started_at = COALESCE(started_at, ?),
            updated_at = ?
        WHERE id = ? AND status IN ('queued', 'running')
        RETURNING ${JOB_COLUMNS}`,
      )
      .bind(workflowInstanceId ?? null, nowMs, nowMs, id)
      .first<RawJobRow>();
    return row ? parseJobRow(row) : undefined;
  }

  async updateStage(
    id: string,
    stage: ExtractionStage,
    stageDetail?: string,
  ): Promise<D1ExtractionJob | undefined> {
    const nowMs = this.now();
    const row = await this.db
      .prepare(
        `UPDATE extraction_jobs
        SET stage = ?,
            stage_detail = ?,
            updated_at = ?
        WHERE id = ? AND status = 'running'
        RETURNING ${JOB_COLUMNS}`,
      )
      .bind(stage, stageDetail ?? null, nowMs, id)
      .first<RawJobRow>();
    return row ? parseJobRow(row) : undefined;
  }

  async complete(id: string, result: ExtractionResult): Promise<D1ExtractionJob | undefined> {
    const nowMs = this.now();
    const row = await this.db
      .prepare(
        `UPDATE extraction_jobs
        SET status = 'completed',
            stage = 'completed',
            stage_detail = NULL,
            result_json = ?,
            error_json = NULL,
            updated_at = ?,
            completed_at = ?
        WHERE id = ? AND status = 'running'
        RETURNING ${JOB_COLUMNS}`,
      )
      .bind(JSON.stringify(result), nowMs, nowMs, id)
      .first<RawJobRow>();
    return row ? parseJobRow(row) : undefined;
  }

  async fail(id: string, error: JobError): Promise<D1ExtractionJob | undefined> {
    const nowMs = this.now();
    const row = await this.db
      .prepare(
        `UPDATE extraction_jobs
        SET status = 'failed',
            stage = 'failed',
            stage_detail = NULL,
            error_json = ?,
            updated_at = ?,
            completed_at = ?
        WHERE id = ? AND status IN ('queued', 'running')
        RETURNING ${JOB_COLUMNS}`,
      )
      .bind(JSON.stringify(error), nowMs, nowMs, id)
      .first<RawJobRow>();
    return row ? parseJobRow(row) : undefined;
  }

  async cancel(id: string, ownerId?: string): Promise<D1CancelResult | undefined> {
    const existing = await this.getById(id, ownerId);
    if (!existing) {
      return undefined;
    }

    if (existing.status === "cancelled") {
      return { kind: "already_cancelled", job: existing };
    }

    if (existing.status === "completed" || existing.status === "failed") {
      return { kind: "not_cancellable", job: existing };
    }

    const wasRunning = existing.status === "running";
    const nowMs = this.now();
    const updated = await this.db
      .prepare(
        `UPDATE extraction_jobs
        SET status = 'cancelled',
            stage = 'cancelled',
            stage_detail = NULL,
            updated_at = ?,
            completed_at = ?
        WHERE id = ? AND status IN ('queued', 'running')
        RETURNING ${JOB_COLUMNS}`,
      )
      .bind(nowMs, nowMs, id)
      .first<RawJobRow>();

    if (!updated) {
      const latest = await this.getById(id, ownerId);
      if (!latest) return undefined;
      if (latest.status === "cancelled") {
        return { kind: "already_cancelled", job: latest };
      }
      return { kind: "not_cancellable", job: latest };
    }

    const job = parseJobRow(updated);
    return {
      kind: "cancelled",
      job,
      wasRunning,
      ...(job.workflowInstanceId !== undefined
        ? { workflowInstanceId: job.workflowInstanceId }
        : {}),
    };
  }

  async getById(id: string, ownerId?: string): Promise<D1ExtractionJob | undefined> {
    const row = await this.db
      .prepare(`SELECT ${JOB_COLUMNS} FROM extraction_jobs WHERE id = ?`)
      .bind(id)
      .first<RawJobRow>();
    if (!row) return undefined;
    if (ownerId !== undefined && row.owner_id !== ownerId) {
      return undefined;
    }
    return parseJobRow(row);
  }

  async getQueuePosition(id: string, lane: JobLane): Promise<number | undefined> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS position
        FROM extraction_jobs
        WHERE lane = ?
          AND status = 'queued'
          AND seq <= (
            SELECT seq
            FROM extraction_jobs
            WHERE id = ? AND status = 'queued'
          )`,
      )
      .bind(lane, id)
      .first<{ position: number }>();
    const position = Number(row?.position ?? 0);
    return position > 0 ? position : undefined;
  }

  async pruneExpired(olderThanTimestampMs: number): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM extraction_jobs
        WHERE (
          status IN ('completed', 'failed', 'cancelled')
          AND completed_at IS NOT NULL
          AND completed_at <= ?
        ) OR (
          status IN ('queued', 'running')
          AND updated_at <= ?
        )`,
      )
      .bind(olderThanTimestampMs, olderThanTimestampMs)
      .run();
    return Number(res.meta?.changes ?? 0);
  }

  async getCounts(): Promise<{
    queued: Record<JobLane, number>;
    running: Record<JobLane, number>;
  }> {
    const queued = emptyLaneCounts();
    const running = emptyLaneCounts();

    const result = await this.db
      .prepare(
        `SELECT lane, status, COUNT(*) AS count
        FROM extraction_jobs
        WHERE status IN ('queued', 'running')
        GROUP BY lane, status`,
      )
      .all<{ lane: string; status: string; count: number }>();

    for (const row of result.results ?? []) {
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
}

export type { CancelStoreResult };
