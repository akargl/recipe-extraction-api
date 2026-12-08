import type { ErrorCode } from "../errors.js";
import {
  EXTRACTION_STAGES,
  type ExtractionResult,
  type ExtractionStage,
} from "../extractors/types.js";

export const JOB_LANES = ["text", "webpage", "video"] as const;
export type JobLane = (typeof JOB_LANES)[number];

export const JOB_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_STAGES = [
  "queued",
  ...EXTRACTION_STAGES,
  "completed",
  "failed",
  "cancelled",
] as const;
export type JobStage = (typeof JOB_STAGES)[number];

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

export interface JobError {
  code: ErrorCode;
  message: string;
  status: number;
  details?: Record<string, unknown>;
}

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
export interface JobSnapshot {
  id: string;
  lane: JobLane;
  status: JobStatus;
  stage: JobStage;
  stageDetail?: string;
  queuePosition?: number;
  sourceUrl?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: ExtractionResult;
  error?: JobError;
  statusUrl: string;
  eventsUrl: string;
}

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

export interface QueueStats {
  backend: string;
  concurrency: JobConcurrencyConfig;
  maxQueueSize: number;
  maxQueueSizePerLane?: Partial<Record<JobLane, number>>;
  queued: Record<JobLane, number>;
  running: Record<JobLane, number>;
  totalQueued: number;
  totalRunning: number;
}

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
