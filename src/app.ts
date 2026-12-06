import { Hono, type Context } from "hono";
import { logger } from "hono/logger";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  ApiKeyAuthenticator,
  createAuthMiddleware,
  type AuthConfig,
  type AuthenticatedCaller,
} from "./auth/api-key.js";
import { SqliteRecipeCache } from "./cache/sqlite-recipe-cache.js";
import type { RecipeCache } from "./cache/types.js";
import type { AppConfig } from "./config.js";
import { AppError } from "./errors.js";
import { RecipeExtractionService } from "./extractors/service.js";
import type { ExtractionResult } from "./extractors/types.js";
import { VideoRecipeExtractor } from "./extractors/video.js";
import { WebpageRecipeExtractor } from "./extractors/webpage.js";
import { YtDlpDownloader } from "./extractors/ytdlp.js";
import { LocalExtractionJobQueue } from "./jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "./jobs/sqlite-job-store.js";
import {
  isTerminalJobStatus,
  type ExtractionJobQueue,
  type JobEvent,
  type SubmitUrlJobInput,
} from "./jobs/types.js";
import { createLlmModel } from "./llm/factory.js";
import { LlmRecipeExtractor } from "./llm/recipe-extractor.js";
import { createTranscriber } from "./transcription/factory.js";

const extractUrlBodySchema = z
  .object({
    url: z.string().trim().min(1, '"url" must not be empty.'),
    language: z
      .string()
      .trim()
      .regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$|^auto$/, "Invalid language code.")
      .optional(),
    skipCache: z.boolean().optional(),
  })
  .strict();

type ExtractUrlBody = z.infer<typeof extractUrlBodySchema>;

const extractTextBodySchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, '"text" must not be empty.')
      .max(100_000, '"text" must not exceed 100,000 characters.'),
  })
  .strict();

export interface AppDependencies {
  jobQueue: ExtractionJobQueue;
  healthInfo: {
    llmProvider: string;
    llmModel: string;
    transcriptionProvider: string;
    cache?: {
      enabled: boolean;
      backend: string;
    };
  };
  auth?: AuthConfig;
  sseHeartbeatMs?: number;
  enableLogger?: boolean;
  close?: () => void | Promise<void>;
}

export function createDependenciesFromConfig(config: AppConfig): AppDependencies {
  const llm = createLlmModel(config.llm);
  const llmExtractor = new LlmRecipeExtractor(llm.model, { timeoutMs: llm.timeoutMs });
  const transcriber = createTranscriber(config.transcription, config.media);

  const downloader = new YtDlpDownloader({
    binaryPath: config.media.ytdlpPath,
    timeoutMs: config.media.ytdlpTimeoutMs,
    ...(config.media.cookiesFile !== undefined ? { cookiesFile: config.media.cookiesFile } : {}),
    ...(config.media.cookiesFromBrowser !== undefined
      ? { cookiesFromBrowser: config.media.cookiesFromBrowser }
      : {}),
  });

  let cache: RecipeCache | undefined;
  if (config.cache.enabled) {
    cache = new SqliteRecipeCache({
      dbPath: config.cache.dbPath,
      ttlMs: config.cache.ttlMs,
    });
  }

  const webpageExtractor = new WebpageRecipeExtractor(llmExtractor, config.http);
  const videoExtractor = new VideoRecipeExtractor(downloader, transcriber, llmExtractor);
  const service = new RecipeExtractionService(webpageExtractor, videoExtractor, llmExtractor, cache);

  const jobStore = new SqliteJobQueueStore({
    dbPath: config.jobs.dbPath,
  });
  const jobQueue = new LocalExtractionJobQueue({
    store: jobStore,
    service,
    concurrency: config.jobs.concurrency,
    maxQueueSize: config.jobs.maxQueueSize,
    ...(config.jobs.maxQueueSizePerLane !== undefined
      ? { maxQueueSizePerLane: config.jobs.maxQueueSizePerLane }
      : {}),
    retryAfterSeconds: config.jobs.retryAfterSeconds,
    retentionMs: config.jobs.retentionMs,
    maxAttempts: config.jobs.maxAttempts,
  });

  return {
    jobQueue,
    healthInfo: {
      llmProvider: llm.providerName,
      llmModel: llm.modelId,
      transcriptionProvider: transcriber.name,
      cache: {
        enabled: cache !== undefined,
        backend: cache?.backend ?? "none",
      },
    },
    auth: config.auth,
    sseHeartbeatMs: config.jobs.sseHeartbeatMs,
    enableLogger: true,
    close: async () => {
      await jobQueue.close();
      await cache?.close();
    },
  };
}

async function parseJsonBody<T extends z.ZodTypeAny>(
  c: Context,
  schema: T,
): Promise<z.infer<T>> {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    throw new AppError("INVALID_REQUEST", "Request body must be valid JSON.", 400);
  }

  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join(".") || "$",
      message: issue.message,
    }));
    throw new AppError(
      "INVALID_REQUEST",
      issues.map((i) => (i.path === "$" ? i.message : `${i.path}: ${i.message}`)).join("; "),
      400,
      { details: { issues } },
    );
  }

  return parsed.data;
}

function shouldBypassCacheFromHeader(cacheControl: string | undefined): boolean {
  if (!cacheControl) return false;
  const directives = cacheControl
    .toLowerCase()
    .split(",")
    .map((part) => part.trim());
  return directives.includes("no-cache") || directives.includes("no-store");
}

function buildSubmitUrlInput(
  c: Context,
  body: ExtractUrlBody,
  ownerId: string,
): SubmitUrlJobInput {
  const skipCache =
    body.skipCache ?? shouldBypassCacheFromHeader(c.req.header("cache-control"));

  return {
    url: body.url,
    ownerId,
    ...(body.language !== undefined ? { language: body.language } : {}),
    ...(skipCache ? { skipCache: true } : {}),
  };
}

function isSafeHeaderValue(value: string): boolean {
  return /^[\x20-\x7E]+$/.test(value);
}

function cachedResultResponse(c: Context, result: ExtractionResult): Response {
  const headers: Record<string, string> = {
    "X-Extraction-Method": result.method,
    "X-Cache": (result.cacheStatus ?? "hit").toUpperCase(),
  };
  if (result.sourceUrl !== undefined && isSafeHeaderValue(result.sourceUrl)) {
    headers["X-Source-Url"] = result.sourceUrl;
  }

  return c.json(
    {
      status: "completed",
      stage: "completed",
      ...(result.sourceUrl !== undefined ? { sourceUrl: result.sourceUrl } : {}),
      result,
    },
    200,
    headers,
  );
}

const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

type AppEnv = {
  Variables: {
    caller: AuthenticatedCaller;
  };
};

export function createApp(deps: AppDependencies): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const sseHeartbeatMs = deps.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
  const authenticator = new ApiKeyAuthenticator(deps.auth ?? { enabled: false, apiKeys: [] });

  if (deps.enableLogger) {
    app.use("*", logger());
  }

  app.get("/health", async (c) => {
    const jobStats = await deps.jobQueue.getStats();
    return c.json({
      status: "ok",
      llm: {
        provider: deps.healthInfo.llmProvider,
        model: deps.healthInfo.llmModel,
      },
      transcription: {
        provider: deps.healthInfo.transcriptionProvider,
      },
      ...(deps.healthInfo.cache !== undefined ? { cache: deps.healthInfo.cache } : {}),
      ...(deps.auth !== undefined ? { auth: { enabled: authenticator.enabled } } : {}),
      jobs: jobStats,
    });
  });

  app.use("/jobs/*", createAuthMiddleware(authenticator));

  app.post("/jobs/extract/url", async (c) => {
    const caller = c.get("caller");
    const body = await parseJsonBody(c, extractUrlBodySchema);
    const input = buildSubmitUrlInput(c, body, caller.ownerId);
    const submitted = await deps.jobQueue.submitUrl(input);

    if (submitted.kind === "cached") {
      return cachedResultResponse(c, submitted.result);
    }

    const headers: Record<string, string> = {
      Location: submitted.job.statusUrl,
    };
    if (submitted.deduplicated) {
      headers["X-Job-Deduplicated"] = "true";
    }

    return c.json(submitted.job, 202, headers);
  });

  app.post("/jobs/extract/text", async (c) => {
    const caller = c.get("caller");
    const body = await parseJsonBody(c, extractTextBodySchema);
    const submitted = await deps.jobQueue.submitText({
      text: body.text,
      ownerId: caller.ownerId,
    });

    if (submitted.kind === "cached") {
      return cachedResultResponse(c, submitted.result);
    }

    return c.json(submitted.job, 202, {
      Location: submitted.job.statusUrl,
    });
  });

  app.get("/jobs/:id", async (c) => {
    const caller = c.get("caller");
    const id = c.req.param("id");
    const job = await deps.jobQueue.getJob(id, caller.ownerId);
    if (!job) {
      throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
    }
    return c.json(job, 200);
  });

  app.delete("/jobs/:id", async (c) => {
    const caller = c.get("caller");
    const id = c.req.param("id");
    const job = await deps.jobQueue.cancelJob(id, caller.ownerId);
    if (!job) {
      throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
    }
    return c.json(job, 200);
  });

  app.get("/jobs/:id/events", async (c) => {
    const caller = c.get("caller");
    const id = c.req.param("id");
    const pendingEvents: JobEvent[] = [];
    let closed = false;
    let notifyWaiter: (() => void) | undefined;

    const wake = (): void => {
      const fn = notifyWaiter;
      notifyWaiter = undefined;
      fn?.();
    };

    const subscription = await deps.jobQueue.subscribe(
      id,
      (event) => {
        pendingEvents.push(event);
        wake();
      },
      {
        ownerId: caller.ownerId,
        onShutdown: () => {
          closed = true;
          wake();
        },
      },
    );

    if (!subscription) {
      throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
    }

    // Per the EventSource spec, returning 204 when a browser auto-reconnects with Last-Event-ID
    // to an already-finished job permanently stops the client from reconnecting in a loop.
    if (isTerminalJobStatus(subscription.snapshot.status) && c.req.header("last-event-id")) {
      subscription.unsubscribe();
      return c.body(null, 204);
    }

    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => {
        closed = true;
        wake();
      });

      const waitForActivity = (): Promise<void> => {
        if (closed || stream.aborted || pendingEvents.length > 0) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            notifyWaiter = undefined;
            resolve();
          }, sseHeartbeatMs);
          timer.unref?.();
          notifyWaiter = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      };

      try {
        const initial = subscription.snapshot;
        if (isTerminalJobStatus(initial.status)) {
          await stream.writeSSE({
            id: `${initial.id}:terminal`,
            event: initial.status,
            data: JSON.stringify(initial),
          });
          return;
        }

        await stream.writeSSE({
          id: `${initial.id}:0`,
          event: "snapshot",
          data: JSON.stringify(initial),
        });

        // If the queue is already shutting down, close cleanly after emitting the current snapshot.
        if (subscription.closed) {
          return;
        }

        while (!closed && !stream.aborted) {
          while (pendingEvents.length > 0) {
            const event = pendingEvents.shift();
            if (!event) break;
            await stream.writeSSE({
              id: event.id,
              event: event.type,
              data: JSON.stringify(event.job),
            });
            if (isTerminalJobStatus(event.job.status)) {
              return;
            }
          }

          if (closed || stream.aborted) {
            break;
          }

          await waitForActivity();

          if (pendingEvents.length === 0 && !closed && !stream.aborted) {
            await stream.write(": keepalive\n\n");
          }
        }
      } finally {
        subscription.unsubscribe();
      }
    });
  });

  app.notFound((c) => {
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: `Route ${c.req.method} ${c.req.path} not found.`,
        },
      },
      404,
    );
  });

  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        },
        err.status,
        err.headers,
      );
    }

    console.error("Unhandled error:", err);
    return c.json(
      {
        error: {
          code: "INTERNAL_ERROR",
          message: "An unexpected internal error occurred.",
        },
      },
      500,
    );
  });

  return app;
}
