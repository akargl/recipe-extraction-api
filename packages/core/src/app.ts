import type { Hono } from "hono";
import {
  describeRoute,
  generateSpecs,
  openAPIRouteHandler,
  resolver,
  type OpenAPIDocument,
} from "hono-openapi";
import {
  createCoreApp,
  type AppDependencies,
  type AppEnv,
} from "./app-core.js";
import { jobSnapshotSchema, type ExtractionJobQueue } from "./jobs/types.js";
import {
  JOB_SECURITY,
  openApiSpecOptions,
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
} from "./schema/requests.js";

export type { AppDependencies, AppEnv, OpenAPIDocument };

export function createApp(deps: AppDependencies): Hono<AppEnv> {
  return createCoreApp(deps, {
    health: describeRoute({
      tags: ["System"],
      operationId: "getHealth",
      summary: "Health check and queue statistics",
      description:
        "Returns service status, active LLM, video, and transcription providers, cache backend, authentication status, and live per-lane job queue counts.",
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
                video: {
                  provider: "ytdlp",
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
    openApi: describeRoute({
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
    openApiHandler: (app) => openAPIRouteHandler(app, openApiSpecOptions),
    docs: describeRoute({ hide: true }),
    submitUrl: describeRoute({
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
        413: { $ref: "#/components/responses/PayloadTooLarge" },
        503: { $ref: "#/components/responses/ServiceUnavailable" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    submitText: describeRoute({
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
        413: { $ref: "#/components/responses/PayloadTooLarge" },
        503: { $ref: "#/components/responses/ServiceUnavailable" },
        500: { $ref: "#/components/responses/InternalServerError" },
      },
    }),
    getJob: describeRoute({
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
    cancelJob: describeRoute({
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
    streamEvents: describeRoute({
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
  });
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
