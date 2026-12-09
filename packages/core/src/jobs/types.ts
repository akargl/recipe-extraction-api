import { z } from "zod/v4";
import { errorCodeSchema } from "../errors.js";
import {
  EXTRACTION_STAGES,
  extractionResultSchema,
  type ExtractionResult,
  type ExtractionStage,
} from "../extractors/types.js";

export const JOB_LANES = ["text", "webpage", "video"] as const;
export const jobLaneSchema = z.enum(JOB_LANES).meta({
  id: "JobLane",
  description: "Worker lane governing concurrency and queue limits for the job.",
});
export type JobLane = z.infer<typeof jobLaneSchema>;

export const JOB_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export const jobStatusSchema = z.enum(JOB_STATUSES).meta({
  id: "JobStatus",
  description: "Lifecycle status of an extraction job.",
});
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const JOB_STAGES = [
  "queued",
  ...EXTRACTION_STAGES,
  "completed",
  "failed",
  "cancelled",
] as const;
export const jobStageSchema = z.enum(JOB_STAGES).meta({
  id: "JobStage",
  description: "Fine-grained pipeline execution stage of an extraction job.",
});
export type JobStage = z.infer<typeof jobStageSchema>;

export function isTerminalJobStatus(status: JobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export type JobInput =
  | {
      kind: "url";
      url: string;
      normalizedUrl: string;
      language?: string;
      skipCache?: boolean;
    }
  | {
      kind: "text";
      text: string;
    };

export const jobErrorSchema = z
  .object({
    code: errorCodeSchema,
    message: z.string(),
    status: z
      .int()
      .min(400)
      .max(599)
      .describe("Semantic HTTP status code corresponding to the failure.")
      .meta({ examples: [422, 502] }),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({
    id: "JobError",
    description: "Structured error attached to a failed extraction job.",
  });

export type JobError = z.infer<typeof jobErrorSchema>;

export const DEFAULT_JOB_OWNER_ID = "anon";

/**
 * Internal persisted job record stored by a JobQueueStore.
 */
export interface ExtractionJob {
  id: string;
  ownerId: string;
  lane: JobLane;
  status: JobStatus;
  stage: JobStage;
  stageDetail?: string;
  input: JobInput;
  dedupeKey?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  result?: ExtractionResult;
  error?: JobError;
}

/**
 * Public API representation of a job returned by polling endpoints and SSE events.
 */
export const jobSnapshotSchema = z
  .object({
    id: z
      .string()
      .describe("Unique job identifier.")
      .meta({ examples: ["job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b"] }),
    lane: jobLaneSchema,
    status: jobStatusSchema,
    stage: jobStageSchema,
    stageDetail: z
      .string()
      .describe("Optional human-readable detail for the current pipeline stage.")
      .optional(),
    queuePosition: z
      .int()
      .min(1)
      .describe("1-based FIFO position within the job's lane while status is `queued`.")
      .optional(),
    sourceUrl: z
      .url()
      .describe(
        "Normalized source URL for URL jobs; updates to the resolved canonical URL upon completion.",
      )
      .optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    startedAt: z.iso.datetime().optional(),
    completedAt: z.iso.datetime().optional(),
    result: extractionResultSchema.optional(),
    error: jobErrorSchema.optional(),
    statusUrl: z
      .string()
      .describe("Relative URL for polling this job.")
      .meta({ examples: ["/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b"] }),
    eventsUrl: z
      .string()
      .describe("Relative URL for streaming SSE updates for this job.")
      .meta({ examples: ["/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b/events"] }),
  })
  .meta({
    id: "JobSnapshot",
    description: "Public representation of an asynchronous extraction job.",
  });

export type JobSnapshot = z.infer<typeof jobSnapshotSchema>;

export const JOB_EVENT_TYPES = [
  "snapshot",
  "stage",
  "completed",
  "failed",
  "cancelled",
] as const;

export type JobEventType = (typeof JOB_EVENT_TYPES)[number];

export interface JobEvent {
  id: string;
  type: JobEventType;
  job: JobSnapshot;
  timestamp: string;
}

export type JobConcurrencyConfig = Record<JobLane, number>;

export const laneCountsSchema = z
  .object({
    text: z.int().min(0),
    webpage: z.int().min(0),
    video: z.int().min(0),
  })
  .meta({ id: "LaneCounts" });

export const laneLimitsSchema = z
  .object({
    text: z.int().min(1).optional(),
    webpage: z.int().min(1).optional(),
    video: z.int().min(1).optional(),
  })
  .meta({
    id: "LaneLimits",
    description: "Optional per-lane queue size caps.",
  });

export const queueStatsSchema = z
  .object({
    backend: z.string().meta({ examples: ["sqlite"] }),
    concurrency: laneCountsSchema,
    maxQueueSize: z.int().min(1),
    maxQueueSizePerLane: laneLimitsSchema.optional(),
    queued: laneCountsSchema,
    running: laneCountsSchema,
    totalQueued: z.int().min(0),
    totalRunning: z.int().min(0),
  })
  .meta({ id: "QueueStats" });

export type QueueStats = z.infer<typeof queueStatsSchema>;

export interface EnqueueJobParams {
  ownerId: string;
  lane: JobLane;
  input: JobInput;
  dedupeKey?: string;
  maxQueueSize: number;
  maxLaneQueueSize?: number;
}

export type EnqueueStoreResult =
  | { kind: "enqueued"; job: ExtractionJob }
  | { kind: "deduplicated"; job: ExtractionJob }
  | {
      kind: "queue_full";
      scope: "global" | "lane";
      lane: JobLane;
      queued: number;
      limit: number;
    };

export type CancelStoreResult =
  | { kind: "cancelled"; job: ExtractionJob; wasRunning: boolean }
  | { kind: "already_cancelled"; job: ExtractionJob }
  | { kind: "not_cancellable"; job: ExtractionJob };

export type MaybePromise<T> = T | Promise<T>;

export interface RequeueJobOptions {
  refundAttempt?: boolean;
  detail?: string;
}

/**
 * Persistence backend contract for local worker-based queues (SQLite by default,
 * swappable for async stores like Postgres or Redis).
 */
export interface JobQueueStore {
  readonly backend: string;
  enqueue(params: EnqueueJobParams): MaybePromise<EnqueueStoreResult>;
  claimNext(lane: JobLane): MaybePromise<ExtractionJob | undefined>;
  updateStage(
    id: string,
    stage: ExtractionStage,
    stageDetail?: string,
  ): MaybePromise<ExtractionJob | undefined>;
  complete(id: string, result: ExtractionResult): MaybePromise<ExtractionJob | undefined>;
  fail(id: string, error: JobError): MaybePromise<ExtractionJob | undefined>;
  requeue(id: string, options?: RequeueJobOptions): MaybePromise<ExtractionJob | undefined>;
  cancel(id: string, ownerId?: string): MaybePromise<CancelStoreResult | undefined>;
  getById(id: string, ownerId?: string): MaybePromise<ExtractionJob | undefined>;
  getQueuePosition(id: string, lane: JobLane): MaybePromise<number | undefined>;
  recoverInterrupted(maxAttempts: number): MaybePromise<{
    requeued: ExtractionJob[];
    failed: ExtractionJob[];
  }>;
  pruneExpired(olderThanTimestampMs: number): MaybePromise<number>;
  getCounts(): MaybePromise<{
    queued: Record<JobLane, number>;
    running: Record<JobLane, number>;
  }>;
  close(): MaybePromise<void>;
}

export interface SubmitUrlJobInput {
  url: string;
  language?: string;
  skipCache?: boolean;
  ownerId?: string;
}

export interface SubmitTextJobInput {
  text: string;
  ownerId?: string;
}

export type SubmitJobResult =
  | {
      kind: "cached";
      result: ExtractionResult;
    }
  | {
      kind: "enqueued";
      job: JobSnapshot;
      deduplicated: boolean;
    };

export interface SubscribeJobOptions {
  ownerId?: string;
  onShutdown?: () => void;
}

export interface JobSubscription {
  snapshot: JobSnapshot;
  /** True when the queue is shutting down and no further live events will be emitted. */
  closed?: boolean;
  unsubscribe: () => void;
}

/**
 * High-level extraction job queue interface consumed by the HTTP layer.
 * Implementing this interface allows swapping the SQLite local worker queue
 * for an external broker (e.g. BullMQ/Redis, pg-boss, SQS) without changing routes.
 */
export interface ExtractionJobQueue {
  readonly backend: string;
  start(): void | Promise<void>;
  submitUrl(input: SubmitUrlJobInput): Promise<SubmitJobResult>;
  submitText(input: SubmitTextJobInput): Promise<SubmitJobResult>;
  getJob(id: string, ownerId?: string): Promise<JobSnapshot | undefined>;
  cancelJob(id: string, ownerId?: string): Promise<JobSnapshot | undefined>;
  subscribe(
    id: string,
    listener: (event: JobEvent) => void,
    options?: SubscribeJobOptions,
  ): Promise<JobSubscription | undefined>;
  getStats(): Promise<QueueStats>;
  close(): Promise<void>;
}
