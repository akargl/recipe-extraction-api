import { Hono, type Context } from "hono";
import { logger } from "hono/logger";
import { streamSSE } from "hono/streaming";
import {
  describeRoute,
  generateSpecs,
  openAPIRouteHandler,
  resolver,
  type OpenAPIDocument,
} from "hono-openapi";
import type { z } from "zod/v4";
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
  jobSnapshotSchema,
  type ExtractionJobQueue,
  type JobEvent,
  type SubmitUrlJobInput,
} from "./jobs/types.js";
import { createLlmModel } from "./llm/factory.js";
import { LlmRecipeExtractor } from "./llm/recipe-extractor.js";
import {
  JOB_SECURITY,
  openApiSpecOptions,
  renderApiDocsHtml,
  SAMPLE_CANCELLED_JOB,
  SAMPLE_COMPLETED_JOB,
  SAMPLE_QUEUED_JOB,
  SAMPLE_RECIPE,
  SAMPLE_SSE_STREAM,
} from "./openapi.js";
import {
  cachedExtractionResponseSchema,
  extractTextBodySchema,
  extractUrlBodySchema,
  healthResponseSchema,
  type ExtractUrlBody,
} from "./schema/requests.js";
import { createTranscriber } from "./transcription/factory.js";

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

async function parseJsonBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    throw new AppError("INVALID_REQUEST", "Request body must be valid JSON.", 400);
  }

  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join(".") || "$",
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

  app.get(
    "/health",
    describeRoute({
      tags: ["System"],
      operationId: "getHealth",
      summary: "Health check and queue statistics",
      description:
        "Returns service status, active LLM and transcription providers, cache backend, authentication status, and live per-lane job queue counts.",
      security: [],
      responses: {
        200: {
          description: "Service is healthy.",
          content: {
            "application/json": {
              schema: resolver(healthResponseSchema),
              example: {
                status: "ok",
                llm: {
                  provider: "ollama",
                  model: "qwen3.5:latest",
                },
                transcription: {
                  provider: "whisper-cli",
                },
                cache: {
                  enabled: true,
                  backend: "sqlite",
                },
                auth: {
                  enabled: true,
                },
                jobs: {
                  backend: "sqlite",
                  concurrency: {
                    text: 2,
                    webpage: 4,
                    video: 1,
                  },
                  maxQueueSize: 100,
                  queued: {
                    text: 0,
                    webpage: 0,
                    video: 0,
                  },
                  running: {
                    text: 0,
                    webpage: 1,
                    video: 0,
                  },
                  totalQueued: 0,
                  totalRunning: 1,
                },
              },
            },
          },
        },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    async (c) => {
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
    },
  );

  app.get(
    "/openapi.json",
    describeRoute({
      tags: ["System"],
      operationId: "getOpenApiSpec",
      summary: "OpenAPI 3.1 specification",
      description: "Returns the OpenAPI 3.1.0 JSON document describing this API.",
      security: [],
      responses: {
        200: {
          description: "OpenAPI 3.1.0 document.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: true,
              },
            },
          },
        },
      },
    }),
    openAPIRouteHandler(app, openApiSpecOptions),
  );

  app.get(
    "/docs",
    describeRoute({ hide: true }),
    (c) => {
      return c.html(renderApiDocsHtml("/openapi.json"), 200);
    },
  );

  app.use("/jobs/*", createAuthMiddleware(authenticator));

  app.post(
    "/jobs/extract/url",
    describeRoute({
      tags: ["Extraction Jobs"],
      operationId: "submitUrlExtractionJob",
      summary: "Submit a URL for recipe extraction",
      description: [
        "Extracts a recipe from a public website, Instagram post/reel, or YouTube video URL.",
        "",
        "- Returns **`200 OK`** immediately when caching is enabled, the URL is already cached, and cache bypass is not requested.",
        "- Otherwise enqueues a job and returns **`202 Accepted`** with `Location: /jobs/<id>`. Non-bypassed concurrent submissions coalesce onto an active job scoped by owner and normalized URL (plus `language` for video URLs).",
        "- Passing `skipCache: true` — or header `Cache-Control: no-cache` / `no-store` when `skipCache` is omitted — bypasses the cache and forces fresh extraction.",
      ].join("\n"),
      security: JOB_SECURITY,
      parameters: [
        { $ref: "#/components/parameters/XUserIdHeader" },
        { $ref: "#/components/parameters/CacheControlHeader" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: resolver(extractUrlBodySchema),
            examples: {
              webpage: {
                summary: "Website recipe URL",
                value: {
                  url: "https://example.com/recipes/classic-pancakes",
                },
              },
              videoWithOptions: {
                summary: "Video URL with language hint and cache bypass",
                value: {
                  url: "https://www.instagram.com/p/Df_ztIyOL-Y/",
                  language: "en",
                  skipCache: true,
                },
              },
            },
          },
        },
      },
      responses: {
        200: {
          description: "Immediate cache hit for the requested URL.",
          headers: {
            "X-Cache": { $ref: "#/components/headers/XCacheHeader" },
            "X-Extraction-Method": { $ref: "#/components/headers/XExtractionMethodHeader" },
            "X-Source-Url": { $ref: "#/components/headers/XSourceUrlHeader" },
          },
          content: {
            "application/json": {
              schema: resolver(cachedExtractionResponseSchema),
              example: {
                status: "completed",
                stage: "completed",
                sourceUrl: "https://example.com/recipes/classic-pancakes",
                result: {
                  recipe: SAMPLE_RECIPE,
                  method: "json-ld",
                  sourceUrl: "https://example.com/recipes/classic-pancakes",
                  cacheStatus: "hit",
                },
              },
            },
          },
        },
        202: {
          description:
            "Extraction job accepted and queued, or coalesced onto an existing active job for the same owner.",
          headers: {
            Location: { $ref: "#/components/headers/LocationHeader" },
            "X-Job-Deduplicated": { $ref: "#/components/headers/XJobDeduplicatedHeader" },
          },
          content: {
            "application/json": {
              schema: resolver(jobSnapshotSchema),
              example: SAMPLE_QUEUED_JOB,
            },
          },
        },
        400: { $ref: "#/components/responses/BadRequest" },
        401: { $ref: "#/components/responses/Unauthorized" },
        503: { $ref: "#/components/responses/ServiceUnavailable" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    async (c) => {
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
    },
  );

  app.post(
    "/jobs/extract/text",
    describeRoute({
      tags: ["Extraction Jobs"],
      operationId: "submitTextExtractionJob",
      summary: "Submit plain text for recipe extraction",
      description:
        "Enqueues an asynchronous LLM extraction job for raw recipe text. Plain-text extractions are never cached.",
      security: JOB_SECURITY,
      parameters: [{ $ref: "#/components/parameters/XUserIdHeader" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: resolver(extractTextBodySchema),
            example: {
              text: "200g flour, 2 eggs, 250ml milk, pinch of salt. Whisk together and fry in butter.",
            },
          },
        },
      },
      responses: {
        202: {
          description: "Extraction job accepted and queued.",
          headers: {
            Location: { $ref: "#/components/headers/LocationHeader" },
          },
          content: {
            "application/json": {
              schema: resolver(jobSnapshotSchema),
              example: {
                id: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6c",
                lane: "text",
                status: "queued",
                stage: "queued",
                queuePosition: 1,
                createdAt: "2026-01-15T10:00:00.000Z",
                updatedAt: "2026-01-15T10:00:00.000Z",
                statusUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6c",
                eventsUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6c/events",
              },
            },
          },
        },
        400: { $ref: "#/components/responses/BadRequest" },
        401: { $ref: "#/components/responses/Unauthorized" },
        503: { $ref: "#/components/responses/ServiceUnavailable" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    async (c) => {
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
    },
  );

  app.get(
    "/jobs/:id",
    describeRoute({
      tags: ["Extraction Jobs"],
      operationId: "getExtractionJob",
      summary: "Get extraction job status and result",
      description:
        "Returns the current snapshot for an extraction job owned by the authenticated caller (and matching `X-User-Id` if used on submission). Returns `404 JOB_NOT_FOUND` for unknown jobs or jobs belonging to another owner.",
      security: JOB_SECURITY,
      parameters: [
        { $ref: "#/components/parameters/JobIdParam" },
        { $ref: "#/components/parameters/XUserIdHeader" },
      ],
      responses: {
        200: {
          description: "Current job snapshot.",
          content: {
            "application/json": {
              schema: resolver(jobSnapshotSchema),
              examples: {
                queued: {
                  summary: "Queued job",
                  value: SAMPLE_QUEUED_JOB,
                },
                completed: {
                  summary: "Completed job",
                  value: SAMPLE_COMPLETED_JOB,
                },
              },
            },
          },
        },
        400: { $ref: "#/components/responses/BadRequest" },
        401: { $ref: "#/components/responses/Unauthorized" },
        404: { $ref: "#/components/responses/JobNotFound" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    async (c) => {
      const caller = c.get("caller");
      const id = c.req.param("id");
      const job = await deps.jobQueue.getJob(id, caller.ownerId);
      if (!job) {
        throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
      }
      return c.json(job, 200);
    },
  );

  app.delete(
    "/jobs/:id",
    describeRoute({
      tags: ["Extraction Jobs"],
      operationId: "cancelExtractionJob",
      summary: "Cancel a queued or running job",
      description:
        "Cancels a `queued` or `running` extraction job and propagates abort signals to in-flight HTTP, `yt-dlp`, transcription, and LLM work. Idempotent if the job is already `cancelled`; returns `409 JOB_NOT_CANCELLABLE` if already `completed` or `failed`.",
      security: JOB_SECURITY,
      parameters: [
        { $ref: "#/components/parameters/JobIdParam" },
        { $ref: "#/components/parameters/XUserIdHeader" },
      ],
      responses: {
        200: {
          description: "Cancelled job snapshot.",
          content: {
            "application/json": {
              schema: resolver(jobSnapshotSchema),
              example: SAMPLE_CANCELLED_JOB,
            },
          },
        },
        400: { $ref: "#/components/responses/BadRequest" },
        401: { $ref: "#/components/responses/Unauthorized" },
        404: { $ref: "#/components/responses/JobNotFound" },
        409: { $ref: "#/components/responses/JobNotCancellable" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    async (c) => {
      const caller = c.get("caller");
      const id = c.req.param("id");
      const job = await deps.jobQueue.cancelJob(id, caller.ownerId);
      if (!job) {
        throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
      }
      return c.json(job, 200);
    },
  );

  app.get(
    "/jobs/:id/events",
    describeRoute({
      tags: ["Extraction Jobs"],
      operationId: "streamExtractionJobEvents",
      summary: "Stream job updates via Server-Sent Events",
      description: [
        "Opens a `text/event-stream` SSE stream for real-time job lifecycle updates.",
        "",
        "- Emits an initial `snapshot` event (or immediate terminal `completed` / `failed` / `cancelled` event if already finished).",
        "- Emits `stage` events as the job transitions between extraction stages, and closes after emitting a terminal event.",
        "- Each SSE event's `data:` payload is a JSON-serialized `JobSnapshot`.",
        "- Emits periodic `: keepalive` comments while idle.",
        "- If a client reconnects with a non-empty `Last-Event-ID` after the job has already reached a terminal state, responds with `204 No Content` to stop browser `EventSource` reconnection loops.",
      ].join("\n"),
      security: JOB_SECURITY,
      parameters: [
        { $ref: "#/components/parameters/JobIdParam" },
        { $ref: "#/components/parameters/XUserIdHeader" },
        { $ref: "#/components/parameters/LastEventIdHeader" },
      ],
      responses: {
        200: {
          description:
            "Server-Sent Events stream where each `event:` is a `JobEventType` (`snapshot`, `stage`, `completed`, `failed`, or `cancelled`) and each `data:` line is a JSON-encoded `JobSnapshot`.",
          headers: {
            "Cache-Control": {
              description: "Disables intermediary caching and buffering.",
              example: "no-cache, no-transform",
              schema: {
                type: "string",
              },
            },
            "X-Accel-Buffering": {
              description: "Disables reverse-proxy buffering (e.g. nginx).",
              example: "no",
              schema: {
                type: "string",
              },
            },
          },
          content: {
            "text/event-stream": {
              schema: {
                type: "string",
                description:
                  "SSE wire stream containing `id`, `event` (`snapshot` | `stage` | `completed` | `failed` | `cancelled`), and `data` (JSON-encoded `JobSnapshot`) fields plus `: keepalive` comments.",
              },
              example: SAMPLE_SSE_STREAM,
            },
          },
        },
        204: {
          description:
            "Job is already in a terminal state and a non-empty `Last-Event-ID` was provided; client should stop reconnecting.",
        },
        400: { $ref: "#/components/responses/BadRequest" },
        401: { $ref: "#/components/responses/Unauthorized" },
        404: { $ref: "#/components/responses/JobNotFound" },
        503: { $ref: "#/components/responses/ServiceUnavailable" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    async (c) => {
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

      c.header("X-Accel-Buffering", "no");

      const response = streamSSE(c, async (stream) => {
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
      response.headers.set("Cache-Control", "no-cache, no-transform");
      return response;
    },
  );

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

/**
 * Generates the OpenAPI 3.1 specification directly from the Hono route tree and Zod v4 schemas
 * without initializing runtime dependencies (databases, queues, or LLM clients).
 */
export async function generateOpenApiDocument(): Promise<OpenAPIDocument> {
  const app = createApp({
    jobQueue: {} as ExtractionJobQueue,
    healthInfo: {
      llmProvider: "",
      llmModel: "",
      transcriptionProvider: "",
    },
    enableLogger: false,
  });
  return generateSpecs(app, openApiSpecOptions);
}
