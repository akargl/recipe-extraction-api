import {
  AppError,
  canonicalizeUrlExtractionResult,
  DEFAULT_JOB_OWNER_ID,
  isTerminalJobStatus,
  jobToSnapshot,
  normalizeUrlForCache,
  parseHttpUrl,
  prepareUrlSubmission,
  toJobError,
  type ExtractionJobQueue,
  type ExtractionResult,
  type JobEvent,
  type JobLane,
  type JobSnapshot,
  type JobSubscription,
  type QueueStats,
  type RecipeCache,
  type SubmitJobResult,
  type SubmitTextJobInput,
  type SubmitUrlJobInput,
  type SubscribeJobOptions,
} from "@recipe-extraction/core/edge";
import type { ExtractionWorkflowParams } from "../env.js";
import type { D1JobStore } from "./d1-job-store.js";

export interface WorkflowLauncher {
  create(options: { id?: string; params: ExtractionWorkflowParams }): Promise<{ id: string }>;
  terminate(instanceId: string): Promise<void>;
}

export interface WorkflowExtractionJobQueueOptions {
  store: D1JobStore;
  cache?: RecipeCache;
  workflow: WorkflowLauncher;
  maxQueueSize: number;
  maxQueueSizePerLane?: Partial<Record<JobLane, number>>;
  retryAfterSeconds?: number;
  ssePollIntervalMs?: number;
  sseMaxPolls?: number;
  now?: () => number;
}

const DEFAULT_RETRY_AFTER_SECONDS = 5;
const DEFAULT_SSE_POLL_INTERVAL_MS = 1_500;
const DEFAULT_SSE_MAX_POLLS = 35;

/**
 * Cloudflare Workflows + D1 implementation of ExtractionJobQueue.
 * - Instant `200 OK` cache hits directly from D1 without launching a Workflow.
 * - Enqueues job state in D1 (atomic dedupe & backpressure) and launches a Workflow instance.
 * - `cancelJob` updates D1 and terminates the Workflow instance.
 * - `subscribe` streams stage/terminal updates by polling D1 within the Free Tier 50-query invocation budget,
 *   then cleanly ends the stream so browser `EventSource` clients auto-reconnect with `Last-Event-ID`.
 */
export class WorkflowExtractionJobQueue implements ExtractionJobQueue {
  readonly backend = "d1-workflows";

  private readonly store: D1JobStore;
  private readonly cache?: RecipeCache;
  private readonly workflow: WorkflowLauncher;
  private readonly maxQueueSize: number;
  private readonly maxQueueSizePerLane?: Partial<Record<JobLane, number>>;
  private readonly retryAfterSeconds: number;
  private readonly ssePollIntervalMs: number;
  private readonly sseMaxPolls: number;
  private readonly now: () => number;

  constructor(options: WorkflowExtractionJobQueueOptions) {
    this.store = options.store;
    if (options.cache !== undefined) this.cache = options.cache;
    this.workflow = options.workflow;
    this.maxQueueSize = options.maxQueueSize;
    if (options.maxQueueSizePerLane !== undefined) {
      this.maxQueueSizePerLane = { ...options.maxQueueSizePerLane };
    }
    this.retryAfterSeconds = options.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS;
    this.ssePollIntervalMs = options.ssePollIntervalMs ?? DEFAULT_SSE_POLL_INTERVAL_MS;
    this.sseMaxPolls = options.sseMaxPolls ?? DEFAULT_SSE_MAX_POLLS;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    // Workflows are triggered on demand per submission.
  }

  private async getCachedUrl(url: string | URL): Promise<ExtractionResult | undefined> {
    if (!this.cache) return undefined;
    const parsedUrl = typeof url === "string" ? parseHttpUrl(url) : url;
    const cacheKey = normalizeUrlForCache(parsedUrl);
    let cached;
    try {
      cached = await this.cache.get(cacheKey);
    } catch (err) {
      console.warn(`D1 recipe cache read failed for "${cacheKey}":`, err);
      return undefined;
    }
    if (!cached) return undefined;

    let fallbackUrl = parsedUrl;
    if (cached.originalUrl) {
      try {
        fallbackUrl = parseHttpUrl(cached.originalUrl);
      } catch {
        // Keep parsedUrl fallback.
      }
    }

    return canonicalizeUrlExtractionResult(
      {
        recipe: cached.recipe,
        method: cached.method,
        ...(cached.sourceUrl !== undefined ? { sourceUrl: cached.sourceUrl } : {}),
        cacheStatus: "hit",
      },
      fallbackUrl,
    );
  }

  async submitUrl(input: SubmitUrlJobInput): Promise<SubmitJobResult> {
    const prepared = await prepareUrlSubmission(
      { getCachedUrl: (url) => this.getCachedUrl(url) },
      input,
    );
    if (prepared.kind === "cached") {
      return { kind: "cached", result: prepared.result };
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

    if (enqueued.kind === "enqueued") {
      await this.launchWorkflowForJob(enqueued.job.id, prepared.lane, prepared.input);
    }

    const snapshot = await this.toSnapshot(enqueued.job);
    return {
      kind: "enqueued",
      job: snapshot,
      deduplicated: enqueued.kind === "deduplicated",
    };
  }

  async submitText(input: SubmitTextJobInput): Promise<SubmitJobResult> {
    const lane: JobLane = "text";
    const laneLimit = this.maxQueueSizePerLane?.[lane];
    const jobInput = { kind: "text" as const, text: input.text };

    const enqueued = await this.store.enqueue({
      ownerId: input.ownerId ?? DEFAULT_JOB_OWNER_ID,
      lane,
      input: jobInput,
      maxQueueSize: this.maxQueueSize,
      ...(laneLimit !== undefined ? { maxLaneQueueSize: laneLimit } : {}),
    });

    if (enqueued.kind === "queue_full") {
      throw this.createQueueFullError(enqueued);
    }

    if (enqueued.kind === "enqueued") {
      await this.launchWorkflowForJob(enqueued.job.id, lane, jobInput);
    }

    const snapshot = await this.toSnapshot(enqueued.job);
    return {
      kind: "enqueued",
      job: snapshot,
      deduplicated: enqueued.kind === "deduplicated",
    };
  }

  private async launchWorkflowForJob(
    jobId: string,
    lane: JobLane,
    input: ExtractionWorkflowParams["input"],
  ): Promise<void> {
    let instanceId: string;
    try {
      const instance = await this.workflow.create({
        id: jobId,
        params: { jobId, lane, input },
      });
      instanceId = instance.id;
    } catch (err) {
      await this.store.fail(jobId, toJobError(err));
      throw err;
    }

    // D1JobStore.enqueue() already initializes workflow_instance_id = jobId; only UPDATE if different.
    if (instanceId !== jobId) {
      try {
        await this.store.setWorkflowInstanceId(jobId, instanceId);
      } catch (err) {
        console.warn(`Failed to persist workflowInstanceId for job "${jobId}":`, err);
      }
    }
  }

  async getJob(id: string, ownerId?: string): Promise<JobSnapshot | undefined> {
    const job = await this.store.getById(id, ownerId);
    return job ? this.toSnapshot(job) : undefined;
  }

  async cancelJob(id: string, ownerId?: string): Promise<JobSnapshot | undefined> {
    const cancelled = await this.store.cancel(id, ownerId);
    if (!cancelled) return undefined;

    if (cancelled.kind === "not_cancellable") {
      throw new AppError(
        "JOB_NOT_CANCELLABLE",
        `Job "${id}" is already ${cancelled.job.status} and cannot be cancelled.`,
        409,
        { details: { id, status: cancelled.job.status } },
      );
    }

    if (cancelled.kind === "cancelled") {
      const instanceId = cancelled.workflowInstanceId ?? cancelled.job.id;
      try {
        await this.workflow.terminate(instanceId);
      } catch (err) {
        // Ignore errors when the workflow instance has already completed or terminated.
        console.warn(`Failed to terminate workflow "${instanceId}":`, err);
      }
    }

    return this.toSnapshot(cancelled.job);
  }

  async subscribe(
    id: string,
    listener: (event: JobEvent) => void,
    options?: SubscribeJobOptions,
  ): Promise<JobSubscription | undefined> {
    const initialJob = await this.store.getById(id, options?.ownerId);
    if (!initialJob) return undefined;

    const initialSnapshot = await this.toSnapshot(initialJob);
    if (isTerminalJobStatus(initialJob.status)) {
      return {
        snapshot: initialSnapshot,
        unsubscribe: () => {},
      };
    }

    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollCount = 0;
    let d1QueriesUsed = initialJob.status === "queued" ? 2 : 1;
    // Stay safely below Cloudflare Workers Free Tier's 50 D1 queries/invocation cap
    // (leaving headroom for a change-triggered getById + getQueuePosition fetch).
    const maxD1Queries = 45;
    let eventSeq = 0;
    let lastSignature = `${initialJob.status}:${initialJob.stage}:${initialJob.stageDetail ?? ""}:${initialJob.updatedAt}`;

    const stop = () => {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const poll = async (): Promise<void> => {
      if (stopped) return;
      pollCount += 1;
      d1QueriesUsed += 1;

      try {
        const statusSig = await this.store.getStatusSignature(id, options?.ownerId);
        if (stopped) return;
        if (!statusSig) {
          stop();
          options?.onShutdown?.();
          return;
        }

        const sig = `${statusSig.status}:${statusSig.stage}:${statusSig.stageDetail ?? ""}:${statusSig.updatedAt}`;
        if (sig !== lastSignature) {
          d1QueriesUsed += 1;
          const latest = await this.store.getById(id, options?.ownerId);
          if (stopped) return;
          if (!latest) {
            stop();
            options?.onShutdown?.();
            return;
          }
          lastSignature = `${latest.status}:${latest.stage}:${latest.stageDetail ?? ""}:${latest.updatedAt}`;
          eventSeq += 1;
          if (latest.status === "queued") {
            d1QueriesUsed += 1;
          }
          const snapshot = await this.toSnapshot(latest);
          if (stopped) return;
          const type: JobEvent["type"] =
            latest.status === "completed" ||
            latest.status === "failed" ||
            latest.status === "cancelled"
              ? latest.status
              : "stage";
          listener({
            id: `${id}:${eventSeq}`,
            type,
            job: snapshot,
            timestamp: new Date(this.now()).toISOString(),
          });
          if (isTerminalJobStatus(latest.status)) {
            stop();
            return;
          }
        }

        if (pollCount >= this.sseMaxPolls || d1QueriesUsed + 3 > maxD1Queries) {
          // Close cleanly before approaching D1's 50-queries/invocation Free Tier cap;
          // browser EventSource will automatically reconnect with Last-Event-ID.
          stop();
          options?.onShutdown?.();
          return;
        }

        timer = setTimeout(() => {
          void poll();
        }, this.ssePollIntervalMs);
      } catch (err) {
        console.warn(`D1 SSE poll failed for job "${id}":`, err);
        stop();
        options?.onShutdown?.();
      }
    };

    timer = setTimeout(() => {
      void poll();
    }, this.ssePollIntervalMs);

    return {
      snapshot: initialSnapshot,
      unsubscribe: stop,
    };
  }

  async getStats(): Promise<QueueStats> {
    const counts = await this.store.getCounts();
    const totalQueued = counts.queued.text + counts.queued.webpage + counts.queued.video;
    const totalRunning = counts.running.text + counts.running.webpage + counts.running.video;
    // Cloudflare Workflows Free Tier allows up to 100 concurrent workflow instances globally.
    return {
      backend: this.backend,
      concurrency: { text: 100, webpage: 100, video: 100 },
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

  async close(): Promise<void> {
    // Nothing to close in stateless Cloudflare Workers.
  }

  private async toSnapshot(job: Parameters<typeof jobToSnapshot>[0]): Promise<JobSnapshot> {
    const queuePosition =
      job.status === "queued" ? await this.store.getQueuePosition(job.id, job.lane) : undefined;
    return jobToSnapshot(job, queuePosition);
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
}
