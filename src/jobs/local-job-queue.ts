import { AppError } from "../errors.js";
import type { RecipeExtractionService } from "../extractors/service.js";
import type { ExtractionResult, ExtractionStage } from "../extractors/types.js";
import { canonicalizeSourceUrl, tryCanonicalizeSourceUrl } from "../utils/url.js";
import { prepareUrlSubmission } from "./submission.js";
import {
  DEFAULT_JOB_OWNER_ID,
  isTerminalJobStatus,
  JOB_LANES,
  type ExtractionJob,
  type ExtractionJobQueue,
  type JobConcurrencyConfig,
  type JobError,
  type JobEvent,
  type JobEventType,
  type JobLane,
  type JobQueueStore,
  type JobSnapshot,
  type JobSubscription,
  type QueueStats,
  type SubmitJobResult,
  type SubmitTextJobInput,
  type SubmitUrlJobInput,
  type SubscribeJobOptions,
} from "./types.js";

export interface LocalExtractionJobQueueOptions {
  store: JobQueueStore;
  service: RecipeExtractionService;
  concurrency: JobConcurrencyConfig;
  maxQueueSize: number;
  maxQueueSizePerLane?: Partial<Record<JobLane, number>>;
  retryAfterSeconds?: number;
  retentionMs?: number;
  maxAttempts?: number;
  pruneIntervalMs?: number;
  /** Maximum concurrent SSE subscribers across all jobs (defaults to 200). */
  maxSubscribers?: number;
  /** Maximum concurrent SSE subscribers per job (defaults to 20). */
  maxSubscribersPerJob?: number;
  /** Automatically call start() during construction (defaults to true). */
  autoStart?: boolean;
  /** Clock function for deterministic testing (defaults to Date.now). */
  now?: () => number;
}

interface SubscriberEntry {
  listener: (event: JobEvent) => void;
  onShutdown?: () => void;
}

const DEFAULT_RETRY_AFTER_SECONDS = 5;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_SUBSCRIBERS = 200;
const DEFAULT_MAX_SUBSCRIBERS_PER_JOB = 20;

function toJobError(err: unknown): JobError {
  if (err instanceof AppError) {
    return {
      code: err.code,
      message: err.message,
      status: err.status,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }

  console.error("Unhandled job extraction error:", err);
  return {
    code: "INTERNAL_ERROR",
    message: "An unexpected internal error occurred.",
    status: 500,
  };
}

/**
 * Single-process worker queue backed by a pluggable JobQueueStore (SQLite by default).
 * Note: For multi-process / horizontally scaled deployments, implement ExtractionJobQueue
 * against a distributed broker (e.g. BullMQ + Redis or pg-boss).
 */
export class LocalExtractionJobQueue implements ExtractionJobQueue {
  readonly backend: string;

  private readonly store: JobQueueStore;
  private readonly service: RecipeExtractionService;
  private readonly concurrency: JobConcurrencyConfig;
  private readonly maxQueueSize: number;
  private readonly maxQueueSizePerLane?: Partial<Record<JobLane, number>>;
  private readonly retryAfterSeconds: number;
  private readonly retentionMs: number;
  private readonly maxAttempts: number;
  private readonly pruneIntervalMs: number;
  private readonly maxSubscribers: number;
  private readonly maxSubscribersPerJob: number;
  private readonly now: () => number;

  private readonly runningByLane: Record<JobLane, number> = {
    text: 0,
    webpage: 0,
    video: 0,
  };
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly cancelledJobIds = new Set<string>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly subscribers = new Map<string, Set<SubscriberEntry>>();
  private readonly schedulingLanes = new Set<JobLane>();
  private readonly rescheduleNeeded = new Set<JobLane>();
  private totalSubscribers = 0;
  private globalEventSeq = 0;

  private started = false;
  private closing = false;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private pruneTimer: NodeJS.Timeout | undefined;

  constructor(options: LocalExtractionJobQueueOptions) {
    this.store = options.store;
    this.backend = options.store.backend;
    this.service = options.service;
    this.concurrency = { ...options.concurrency };
    this.maxQueueSize = options.maxQueueSize;
    if (options.maxQueueSizePerLane !== undefined) {
      this.maxQueueSizePerLane = { ...options.maxQueueSizePerLane };
    }
    this.retryAfterSeconds = options.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
    this.maxSubscribers = options.maxSubscribers ?? DEFAULT_MAX_SUBSCRIBERS;
    this.maxSubscribersPerJob = options.maxSubscribersPerJob ?? DEFAULT_MAX_SUBSCRIBERS_PER_JOB;
    this.now = options.now ?? Date.now;

    if (options.autoStart !== false) {
      void this.start().catch((err) => {
        console.error("Failed to start extraction job queue:", err);
      });
    }
  }

  start(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.closing) {
      return Promise.resolve();
    }

    this.started = true;
    this.startPromise = this.performStart();
    return this.startPromise;
  }

  private async performStart(): Promise<void> {
    await this.store.recoverInterrupted(this.maxAttempts);

    if (this.retentionMs > 0 && !this.closing) {
      await this.pruneExpiredJobs();
      this.pruneTimer = setInterval(() => {
        void this.pruneExpiredJobs();
      }, this.pruneIntervalMs);
      this.pruneTimer.unref();
    }

    if (!this.closing) {
      this.scheduleAllLanes();
    }
  }

  async submitUrl(input: SubmitUrlJobInput): Promise<SubmitJobResult> {
    this.assertNotClosing();

    const prepared = await prepareUrlSubmission(this.service, input);
    if (prepared.kind === "cached") {
      return {
        kind: "cached",
        result: prepared.result,
      };
    }

    const laneLimit = this.maxQueueSizePerLane?.[prepared.lane];
    const enqueued = await this.store.enqueue({
      ownerId: prepared.ownerId,
      lane: prepared.lane,
      input: prepared.input,
      ...(prepared.dedupeKey !== undefined ? { dedupeKey: prepared.dedupeKey } : {}),
      maxQueueSize: this.maxQueueSize,
      ...(laneLimit !== undefined ? { maxLaneQueueSize: laneLimit } : {}),
    });

    if (enqueued.kind === "queue_full") {
      throw this.createQueueFullError(enqueued);
    }

    const snapshot = await this.toSnapshot(enqueued.job);
    if (enqueued.kind === "enqueued" && this.started) {
      this.triggerScheduleLane(prepared.lane);
    }

    return {
      kind: "enqueued",
      job: snapshot,
      deduplicated: enqueued.kind === "deduplicated",
    };
  }

  async submitText(input: SubmitTextJobInput): Promise<SubmitJobResult> {
    this.assertNotClosing();

    const lane: JobLane = "text";
    const laneLimit = this.maxQueueSizePerLane?.[lane];
    const enqueued = await this.store.enqueue({
      ownerId: input.ownerId ?? DEFAULT_JOB_OWNER_ID,
      lane,
      input: {
        kind: "text",
        text: input.text,
      },
      maxQueueSize: this.maxQueueSize,
      ...(laneLimit !== undefined ? { maxLaneQueueSize: laneLimit } : {}),
    });

    if (enqueued.kind === "queue_full") {
      throw this.createQueueFullError(enqueued);
    }

    const snapshot = await this.toSnapshot(enqueued.job);
    if (enqueued.kind === "enqueued" && this.started) {
      this.triggerScheduleLane(lane);
    }

    return {
      kind: "enqueued",
      job: snapshot,
      deduplicated: enqueued.kind === "deduplicated",
    };
  }

  async getJob(id: string, ownerId?: string): Promise<JobSnapshot | undefined> {
    const job = await this.store.getById(id, ownerId);
    return job ? this.toSnapshot(job) : undefined;
  }

  async cancelJob(id: string, ownerId?: string): Promise<JobSnapshot | undefined> {
    const cancelled = await this.store.cancel(id, ownerId);
    if (!cancelled) {
      return undefined;
    }

    if (cancelled.kind === "not_cancellable") {
      throw new AppError(
        "JOB_NOT_CANCELLABLE",
        `Job "${id}" is already ${cancelled.job.status} and cannot be cancelled.`,
        409,
        { details: { id, status: cancelled.job.status } },
      );
    }

    const snapshot = await this.toSnapshot(cancelled.job);

    if (cancelled.kind === "cancelled") {
      if (cancelled.wasRunning) {
        this.cancelledJobIds.add(id);
        this.activeControllers
          .get(id)
          ?.abort(new DOMException("Job was cancelled by client.", "AbortError"));
      }
      this.emitEvent(id, "cancelled", snapshot);
    }

    return snapshot;
  }

  async subscribe(
    id: string,
    listener: (event: JobEvent) => void,
    options?: SubscribeJobOptions,
  ): Promise<JobSubscription | undefined> {
    const initialJob = await this.store.getById(id, options?.ownerId);
    if (!initialJob) {
      return undefined;
    }

    if (isTerminalJobStatus(initialJob.status)) {
      return {
        snapshot: await this.toSnapshot(initialJob),
        unsubscribe: () => {},
      };
    }

    if (this.closing) {
      return {
        snapshot: await this.toSnapshot(initialJob),
        closed: true,
        unsubscribe: () => {},
      };
    }

    const existingSet = this.subscribers.get(id);
    if (
      this.totalSubscribers >= this.maxSubscribers ||
      (existingSet !== undefined && existingSet.size >= this.maxSubscribersPerJob)
    ) {
      throw new AppError(
        "SERVICE_UNAVAILABLE",
        "Too many concurrent event stream subscribers. Try again later or poll GET /jobs/:id.",
        503,
        { headers: { "Retry-After": String(this.retryAfterSeconds) } },
      );
    }

    // Register the subscriber BEFORE any further awaits so terminal events emitted while
    // computing the snapshot cannot be missed.
    const entry: SubscriberEntry = {
      listener,
      ...(options?.onShutdown !== undefined ? { onShutdown: options.onShutdown } : {}),
    };
    let set = existingSet;
    if (!set) {
      set = new Set();
      this.subscribers.set(id, set);
    }
    set.add(entry);
    this.totalSubscribers += 1;

    let unsubscribed = false;
    const unsubscribe = (): void => {
      if (unsubscribed) return;
      unsubscribed = true;
      const current = this.subscribers.get(id);
      if (!current) return;
      if (current.delete(entry)) {
        this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
      }
      if (current.size === 0) {
        this.subscribers.delete(id);
      }
    };

    try {
      // Re-read after registration to close any race where the job finished between getById and add.
      const latestJob = (await this.store.getById(id, options?.ownerId)) ?? initialJob;
      const snapshot = await this.toSnapshot(latestJob);

      if (isTerminalJobStatus(latestJob.status)) {
        unsubscribe();
        return {
          snapshot,
          unsubscribe: () => {},
        };
      }

      if (this.closing) {
        unsubscribe();
        return {
          snapshot,
          closed: true,
          unsubscribe: () => {},
        };
      }

      return {
        snapshot,
        unsubscribe,
      };
    } catch (err) {
      unsubscribe();
      throw err;
    }
  }

  async getStats(): Promise<QueueStats> {
    const counts = await this.store.getCounts();
    const totalQueued = counts.queued.text + counts.queued.webpage + counts.queued.video;
    const totalRunning = counts.running.text + counts.running.webpage + counts.running.video;
    return {
      backend: this.backend,
      concurrency: { ...this.concurrency },
      maxQueueSize: this.maxQueueSize,
      ...(this.maxQueueSizePerLane !== undefined
        ? { maxQueueSizePerLane: { ...this.maxQueueSizePerLane } }
        : {}),
      queued: counts.queued,
      running: counts.running,
      totalQueued,
      totalRunning,
    };
  }

  /** Exposed for testing subscriber cleanup invariants. */
  getSubscriberCount(): number {
    return this.totalSubscribers;
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closing = true;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }

    for (const entries of this.subscribers.values()) {
      for (const entry of entries) {
        try {
          entry.onShutdown?.();
        } catch {
          // Ignore subscriber shutdown errors.
        }
      }
    }
    this.subscribers.clear();
    this.totalSubscribers = 0;

    for (const controller of this.activeControllers.values()) {
      controller.abort(new DOMException("Server is shutting down.", "AbortError"));
    }

    if (this.activeTasks.size > 0) {
      await Promise.allSettled(this.activeTasks);
    }

    await this.store.close();
  }

  private assertNotClosing(): void {
    if (this.closing) {
      throw new AppError(
        "SERVICE_UNAVAILABLE",
        "Server is shutting down and not accepting new jobs.",
        503,
        { headers: { "Retry-After": String(this.retryAfterSeconds) } },
      );
    }
  }

  private createQueueFullError(result: {
    scope: "global" | "lane";
    lane: JobLane;
    queued: number;
    limit: number;
  }): AppError {
    const scopeText =
      result.scope === "lane"
        ? `the "${result.lane}" extraction queue is full (${result.queued}/${result.limit})`
        : `the extraction job queue is full (${result.queued}/${result.limit})`;

    return new AppError(
      "QUEUE_FULL",
      `Unable to enqueue job because ${scopeText}. Try again later.`,
      503,
      {
        headers: { "Retry-After": String(this.retryAfterSeconds) },
        details: {
          scope: result.scope,
          lane: result.lane,
          queued: result.queued,
          limit: result.limit,
        },
      },
    );
  }

  private scheduleAllLanes(): void {
    for (const lane of JOB_LANES) {
      this.triggerScheduleLane(lane);
    }
  }

  private triggerScheduleLane(lane: JobLane): void {
    void this.scheduleLane(lane).catch((err) => {
      console.error(`Failed to schedule jobs in lane "${lane}":`, err);
    });
  }

  private async scheduleLane(lane: JobLane): Promise<void> {
    if (!this.started || this.closing) {
      return;
    }
    if (this.schedulingLanes.has(lane)) {
      this.rescheduleNeeded.add(lane);
      return;
    }

    this.schedulingLanes.add(lane);
    try {
      while (!this.closing && this.runningByLane[lane] < this.concurrency[lane]) {
        let claimed: ExtractionJob | undefined;
        try {
          claimed = await this.store.claimNext(lane);
        } catch (err) {
          console.error(`Failed to claim next job in lane "${lane}":`, err);
          break;
        }

        if (!claimed) {
          break;
        }

        this.runningByLane[lane] += 1;

        // Notify any subscribers immediately when a job transitions from queued -> running.
        try {
          const runningSnapshot = await this.toSnapshot(claimed);
          this.emitEvent(claimed.id, "stage", runningSnapshot);
        } catch (err) {
          console.warn(`Failed to emit running transition for job "${claimed.id}":`, err);
        }

        const task = this.executeJob(claimed)
          .catch((err) => {
            console.error(`Unexpected error in worker loop for job "${claimed.id}":`, err);
          })
          .finally(() => {
            this.runningByLane[lane] = Math.max(0, this.runningByLane[lane] - 1);
            this.activeTasks.delete(task);
            if (!this.closing) {
              this.triggerScheduleLane(lane);
            }
          });
        this.activeTasks.add(task);
      }
    } finally {
      this.schedulingLanes.delete(lane);
      if (this.rescheduleNeeded.delete(lane) && !this.closing) {
        this.triggerScheduleLane(lane);
      }
    }
  }

  private async executeJob(job: ExtractionJob): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);
    let stageChain = Promise.resolve();

    const onStage = (stage: ExtractionStage, detail?: string): void => {
      stageChain = stageChain
        .then(async () => {
          if (this.closing || controller.signal.aborted || this.cancelledJobIds.has(job.id)) {
            return;
          }
          const updated = await this.store.updateStage(job.id, stage, detail);
          if (updated) {
            this.emitEvent(job.id, "stage", await this.toSnapshot(updated));
          }
        })
        .catch((err) => {
          console.warn(`Failed to update stage for job "${job.id}":`, err);
        });
    };

    try {
      let result: ExtractionResult;
      if (job.input.kind === "url") {
        result = await this.service.extractFromUrl(job.input.url, {
          ...(job.input.language !== undefined ? { language: job.input.language } : {}),
          ...(job.input.skipCache ? { skipCache: true } : {}),
          onStage,
          signal: controller.signal,
        });
      } else {
        result = await this.service.extractFromText(job.input.text, {
          onStage,
          signal: controller.signal,
        });
      }

      await stageChain;

      // If the user explicitly cancelled this job, discard the result.
      if (this.cancelledJobIds.has(job.id)) {
        return;
      }

      // Even if graceful shutdown started just as extraction finished, persist the completed result.
      try {
        const completed = await this.store.complete(job.id, result);
        if (completed) {
          this.emitEvent(job.id, "completed", await this.toSnapshot(completed));
        }
      } catch (storeErr) {
        console.error(`Failed to persist completion for job "${job.id}":`, storeErr);
      }
    } catch (err) {
      await stageChain;

      if (this.cancelledJobIds.has(job.id)) {
        return;
      }

      if (this.closing && controller.signal.aborted) {
        // Graceful shutdown aborted this job: re-queue it without burning a retry attempt.
        try {
          await this.store.requeue(job.id, {
            refundAttempt: true,
            detail: "Re-queued after graceful server shutdown",
          });
        } catch (storeErr) {
          console.error(`Failed to re-queue job "${job.id}" during shutdown:`, storeErr);
        }
        return;
      }

      const jobError = toJobError(err);
      try {
        const failed = await this.store.fail(job.id, jobError);
        if (failed) {
          this.emitEvent(job.id, "failed", await this.toSnapshot(failed));
        }
      } catch (storeErr) {
        console.error(`Failed to persist failure for job "${job.id}":`, storeErr);
      }
    } finally {
      this.activeControllers.delete(job.id);
      this.cancelledJobIds.delete(job.id);
    }
  }

  private emitEvent(jobId: string, type: JobEventType, snapshot: JobSnapshot): void {
    const entries = this.subscribers.get(jobId);
    if (!entries || entries.size === 0) {
      return;
    }

    this.globalEventSeq += 1;
    const event: JobEvent = {
      id: `${jobId}:${this.globalEventSeq}`,
      type,
      job: snapshot,
      timestamp: new Date(this.now()).toISOString(),
    };

    for (const entry of [...entries]) {
      try {
        entry.listener(event);
      } catch (err) {
        console.warn(`Job event listener failed for "${jobId}":`, err);
      }
    }

    if (isTerminalJobStatus(snapshot.status)) {
      this.totalSubscribers = Math.max(0, this.totalSubscribers - entries.size);
      this.subscribers.delete(jobId);
    }
  }

  private async toSnapshot(job: ExtractionJob): Promise<JobSnapshot> {
    const inputSourceUrl =
      job.input.kind === "url" ? tryCanonicalizeSourceUrl(job.input.url) : undefined;
    let result = job.result;
    if (result !== undefined) {
      if (result.sourceUrl !== undefined) {
        let canonical: string;
        try {
          canonical = canonicalizeSourceUrl(result.sourceUrl);
        } catch {
          canonical = inputSourceUrl ?? result.sourceUrl;
        }
        if (canonical !== result.sourceUrl) {
          const recipe =
            result.recipe.url === result.sourceUrl
              ? { ...result.recipe, url: canonical }
              : result.recipe;
          result = {
            ...result,
            recipe,
            sourceUrl: canonical,
          };
        }
      } else if (inputSourceUrl !== undefined) {
        result = {
          ...result,
          sourceUrl: inputSourceUrl,
        };
      }
    }

    const sourceUrl = result?.sourceUrl ?? inputSourceUrl;
    const queuePosition =
      job.status === "queued" ? await this.store.getQueuePosition(job.id, job.lane) : undefined;

    return {
      id: job.id,
      lane: job.lane,
      status: job.status,
      stage: job.stage,
      ...(job.stageDetail !== undefined ? { stageDetail: job.stageDetail } : {}),
      ...(queuePosition !== undefined ? { queuePosition } : {}),
      ...(sourceUrl !== undefined ? { sourceUrl } : {}),
      createdAt: new Date(job.createdAt).toISOString(),
      updatedAt: new Date(job.updatedAt).toISOString(),
      ...(job.startedAt !== undefined ? { startedAt: new Date(job.startedAt).toISOString() } : {}),
      ...(job.completedAt !== undefined
        ? { completedAt: new Date(job.completedAt).toISOString() }
        : {}),
      ...(result !== undefined ? { result } : {}),
      ...(job.error !== undefined ? { error: job.error } : {}),
      statusUrl: `/jobs/${job.id}`,
      eventsUrl: `/jobs/${job.id}/events`,
    };
  }

  private async pruneExpiredJobs(): Promise<void> {
    if (this.closing || this.retentionMs <= 0) {
      return;
    }
    try {
      const cutoff = this.now() - this.retentionMs;
      await this.store.pruneExpired(cutoff);
    } catch (err) {
      console.warn("Failed to prune expired extraction jobs:", err);
    }
  }
}
