import { USER_ID_PATTERN } from "./auth/api-key.js";
import { ERROR_CODES } from "./errors.js";
import { CACHE_STATUSES, EXTRACTION_METHODS } from "./extractors/types.js";
import { JOB_EVENT_TYPES, JOB_LANES, JOB_STAGES, JOB_STATUSES } from "./jobs/types.js";
import { LANGUAGE_CODE_PATTERN, MAX_EXTRACT_TEXT_LENGTH } from "./schema/requests.js";

export const OPENAPI_VERSION = "3.1.0";
export const OPENAPI_API_VERSION = "1.0.0";

export interface OpenApiServer {
  url: string;
  description?: string;
}

export interface CreateOpenApiDocumentOptions {
  servers?: OpenApiServer[];
}

export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
    summary: string;
    description: string;
  };
  servers: OpenApiServer[];
  tags: Array<{
    name: string;
    description: string;
  }>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    securitySchemes: Record<string, unknown>;
    parameters: Record<string, unknown>;
    headers: Record<string, unknown>;
    responses: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
}

const DEFAULT_SERVERS: OpenApiServer[] = [
  {
    url: "/",
    description: "Current server",
  },
  {
    url: "http://127.0.0.1:3000",
    description: "Local development server",
  },
];

const JOB_SECURITY = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

const SAMPLE_RECIPE = {
  "@context": "https://schema.org",
  "@type": "Recipe",
  name: "Classic Pancakes",
  description: "Fluffy homemade pancakes made with pantry staples.",
  url: "https://example.com/recipes/classic-pancakes",
  author: {
    "@type": "Person",
    name: "Jane Doe",
  },
  prepTime: "PT10M",
  cookTime: "PT15M",
  totalTime: "PT25M",
  recipeYield: "4 servings",
  recipeCategory: "Breakfast",
  recipeCuisine: "American",
  keywords: "pancakes, breakfast, quick",
  recipeIngredient: ["200g all-purpose flour", "2 eggs", "250ml milk", "1 pinch of salt"],
  recipeInstructions: [
    {
      "@type": "HowToStep",
      text: "Whisk flour, eggs, milk, and salt until smooth.",
    },
    {
      "@type": "HowToStep",
      text: "Cook spoonfuls of batter in a buttered pan until golden on both sides.",
    },
  ],
};

const SAMPLE_QUEUED_JOB = {
  id: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
  lane: "webpage",
  status: "queued",
  stage: "queued",
  queuePosition: 1,
  sourceUrl: "https://example.com/recipes/classic-pancakes",
  createdAt: "2026-01-15T10:00:00.000Z",
  updatedAt: "2026-01-15T10:00:00.000Z",
  statusUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
  eventsUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b/events",
};

const SAMPLE_COMPLETED_JOB = {
  id: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
  lane: "webpage",
  status: "completed",
  stage: "completed",
  sourceUrl: "https://example.com/recipes/classic-pancakes",
  createdAt: "2026-01-15T10:00:00.000Z",
  updatedAt: "2026-01-15T10:00:02.450Z",
  startedAt: "2026-01-15T10:00:00.100Z",
  completedAt: "2026-01-15T10:00:02.450Z",
  result: {
    recipe: SAMPLE_RECIPE,
    method: "json-ld",
    sourceUrl: "https://example.com/recipes/classic-pancakes",
    cacheStatus: "miss",
  },
  statusUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
  eventsUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b/events",
};

const SAMPLE_CANCELLED_JOB = {
  id: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
  lane: "webpage",
  status: "cancelled",
  stage: "cancelled",
  sourceUrl: "https://example.com/recipes/classic-pancakes",
  createdAt: "2026-01-15T10:00:00.000Z",
  updatedAt: "2026-01-15T10:00:01.000Z",
  startedAt: "2026-01-15T10:00:00.100Z",
  completedAt: "2026-01-15T10:00:01.000Z",
  statusUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
  eventsUrl: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b/events",
};

const SAMPLE_SSE_STREAM = [
  "id: job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b:0",
  "event: snapshot",
  `data: ${JSON.stringify(SAMPLE_QUEUED_JOB)}`,
  "",
  "id: job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b:2",
  "event: completed",
  `data: ${JSON.stringify(SAMPLE_COMPLETED_JOB)}`,
  "",
].join("\n");

export function createOpenApiDocument(options?: CreateOpenApiDocumentOptions): OpenApiDocument {
  const servers = options?.servers ?? DEFAULT_SERVERS;

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: "Recipe Extraction API",
      version: OPENAPI_API_VERSION,
      summary:
        "Extract structured Schema.org Recipe JSON-LD from websites, plain text, Instagram, and YouTube.",
      description: [
        "Asynchronous REST API for extracting recipes from web pages, plain text, Instagram posts/reels, and YouTube videos into standardized `https://schema.org/Recipe` JSON-LD documents.",
        "",
        "### Authentication & Ownership",
        "- `GET /health`, `GET /openapi.json`, and `GET /docs` are public.",
        "- `/jobs/*` endpoints require an API key via `Authorization: Bearer <secret>` or `X-API-Key: <secret>` whenever server authentication is enabled (`API_KEYS` or `AUTH_ENABLED=true`).",
        "- Callers may optionally send `X-User-Id` to isolate job visibility, cancellation, and URL deduplication per end-user.",
      ].join("\n"),
    },
    servers,
    tags: [
      {
        name: "System",
        description: "Service health, queue statistics, and API specification endpoints.",
      },
      {
        name: "Extraction Jobs",
        description: "Submit, poll, stream, and cancel asynchronous recipe extraction jobs.",
      },
    ],
    paths: {
      "/health": {
        get: {
          tags: ["System"],
          operationId: "getHealth",
          summary: "Health check and queue statistics",
          description:
            "Returns service status, active LLM and transcription providers, cache backend, authentication status, and live per-lane job queue counts.",
          security: [],
          responses: {
            "200": {
              description: "Service is healthy.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/HealthResponse" },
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
            "500": { $ref: "#/components/responses/InternalServerError" },
          },
        },
      },
      "/openapi.json": {
        get: {
          tags: ["System"],
          operationId: "getOpenApiSpec",
          summary: "OpenAPI 3.1 specification",
          description: "Returns the OpenAPI 3.1.0 JSON document describing this API.",
          security: [],
          responses: {
            "200": {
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
        },
      },
      "/jobs/extract/url": {
        post: {
          tags: ["Extraction Jobs"],
          operationId: "submitUrlExtractionJob",
          summary: "Submit a URL for recipe extraction",
          description: [
            "Extracts a recipe from a public website, Instagram post/reel, or YouTube video URL.",
            "",
            "- Returns **`200 OK`** immediately when caching is enabled, the URL is already cached, and cache bypass is not requested.",
            "- Otherwise enqueues (or deduplicates onto an active owner-scoped job) and returns **`202 Accepted`** with `Location: /jobs/<id>`.",
            "- Passing `skipCache: true` or header `Cache-Control: no-cache` / `no-store` bypasses the cache and forces fresh extraction.",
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
                schema: { $ref: "#/components/schemas/ExtractUrlRequest" },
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
            "200": {
              description: "Immediate cache hit for the requested URL.",
              headers: {
                "X-Cache": { $ref: "#/components/headers/XCacheHeader" },
                "X-Extraction-Method": { $ref: "#/components/headers/XExtractionMethodHeader" },
                "X-Source-Url": { $ref: "#/components/headers/XSourceUrlHeader" },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CachedExtractionResponse" },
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
            "202": {
              description:
                "Extraction job accepted and queued, or coalesced onto an existing active job for the same owner.",
              headers: {
                Location: { $ref: "#/components/headers/LocationHeader" },
                "X-Job-Deduplicated": { $ref: "#/components/headers/XJobDeduplicatedHeader" },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/JobSnapshot" },
                  example: SAMPLE_QUEUED_JOB,
                },
              },
            },
            "400": { $ref: "#/components/responses/BadRequest" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "503": { $ref: "#/components/responses/ServiceUnavailable" },
            "500": { $ref: "#/components/responses/InternalServerError" },
          },
        },
      },
      "/jobs/extract/text": {
        post: {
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
                schema: { $ref: "#/components/schemas/ExtractTextRequest" },
                example: {
                  text: "200g flour, 2 eggs, 250ml milk, pinch of salt. Whisk together and fry in butter.",
                },
              },
            },
          },
          responses: {
            "202": {
              description: "Extraction job accepted and queued.",
              headers: {
                Location: { $ref: "#/components/headers/LocationHeader" },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/JobSnapshot" },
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
            "400": { $ref: "#/components/responses/BadRequest" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "503": { $ref: "#/components/responses/ServiceUnavailable" },
            "500": { $ref: "#/components/responses/InternalServerError" },
          },
        },
      },
      "/jobs/{id}": {
        get: {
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
            "200": {
              description: "Current job snapshot.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/JobSnapshot" },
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
            "400": { $ref: "#/components/responses/BadRequest" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/JobNotFound" },
            "500": { $ref: "#/components/responses/InternalServerError" },
          },
        },
        delete: {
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
            "200": {
              description: "Cancelled job snapshot.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/JobSnapshot" },
                  example: SAMPLE_CANCELLED_JOB,
                },
              },
            },
            "400": { $ref: "#/components/responses/BadRequest" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/JobNotFound" },
            "409": { $ref: "#/components/responses/JobNotCancellable" },
            "500": { $ref: "#/components/responses/InternalServerError" },
          },
        },
      },
      "/jobs/{id}/events": {
        get: {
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
            "- If a client reconnects with `Last-Event-ID` after the job has already reached a terminal state, responds with `204 No Content` to stop browser `EventSource` reconnection loops.",
          ].join("\n"),
          security: JOB_SECURITY,
          parameters: [
            { $ref: "#/components/parameters/JobIdParam" },
            { $ref: "#/components/parameters/XUserIdHeader" },
            { $ref: "#/components/parameters/LastEventIdHeader" },
          ],
          responses: {
            "200": {
              description:
                "Server-Sent Events stream where each `event:` is a `JobEventType` and each `data:` line is a JSON-encoded `JobSnapshot`.",
              headers: {
                "Cache-Control": {
                  description: "Disables intermediary caching and buffering.",
                  schema: {
                    type: "string",
                    examples: ["no-cache, no-transform"],
                  },
                },
                "X-Accel-Buffering": {
                  description: "Disables reverse-proxy buffering (e.g. nginx).",
                  schema: {
                    type: "string",
                    examples: ["no"],
                  },
                },
              },
              content: {
                "text/event-stream": {
                  schema: {
                    type: "string",
                    description:
                      "SSE wire stream containing `id`, `event` (`JobEventType`), and `data` (JSON-encoded `JobSnapshot`) fields plus `: keepalive` comments.",
                  },
                  example: SAMPLE_SSE_STREAM,
                },
              },
            },
            "204": {
              description:
                "Job is already in a terminal state and `Last-Event-ID` was provided; client should stop reconnecting.",
            },
            "400": { $ref: "#/components/responses/BadRequest" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/JobNotFound" },
            "503": { $ref: "#/components/responses/ServiceUnavailable" },
            "500": { $ref: "#/components/responses/InternalServerError" },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "API key secret sent as `Authorization: Bearer <secret>`. Required on `/jobs/*` endpoints when server authentication is enabled (`API_KEYS` or `AUTH_ENABLED=true`).",
        },
        apiKeyAuth: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
          description:
            "API key secret sent in the `X-API-Key` header. Alternative to `Authorization: Bearer <secret>`. Required on `/jobs/*` endpoints when server authentication is enabled.",
        },
      },
      parameters: {
        JobIdParam: {
          name: "id",
          in: "path",
          required: true,
          description: "Unique extraction job identifier.",
          schema: {
            type: "string",
            minLength: 1,
            examples: ["job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b"],
          },
        },
        XUserIdHeader: {
          name: "X-User-Id",
          in: "header",
          required: false,
          description:
            "Optional end-user identifier forwarded by a trusted backend to isolate job ownership and URL deduplication per user. Must be repeated on polling, streaming, and cancellation requests.",
          schema: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: USER_ID_PATTERN.source,
            examples: ["user_42"],
          },
        },
        CacheControlHeader: {
          name: "Cache-Control",
          in: "header",
          required: false,
          description:
            "Including `no-cache` or `no-store` bypasses the persistent URL cache when `skipCache` is omitted from the request body.",
          schema: {
            type: "string",
            examples: ["no-cache"],
          },
        },
        LastEventIdHeader: {
          name: "Last-Event-ID",
          in: "header",
          required: false,
          description:
            "Standard `EventSource` reconnection header. When present for an already-terminal job, the server returns `204 No Content`.",
          schema: {
            type: "string",
            examples: ["job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b:2"],
          },
        },
      },
      headers: {
        LocationHeader: {
          description: "Relative status URL for the enqueued job (e.g. `/jobs/<id>`).",
          required: true,
          schema: {
            type: "string",
            examples: ["/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b"],
          },
        },
        RetryAfterHeader: {
          description: "Suggested delay in seconds before retrying the request.",
          schema: {
            type: "integer",
            minimum: 1,
            examples: [5],
          },
        },
        WwwAuthenticateHeader: {
          description: "Authentication challenge scheme.",
          schema: {
            type: "string",
            examples: ["Bearer"],
          },
        },
        XCacheHeader: {
          description: "Cache outcome for the response.",
          required: true,
          schema: {
            type: "string",
            enum: CACHE_STATUSES.map((status) => status.toUpperCase()),
            examples: ["HIT"],
          },
        },
        XExtractionMethodHeader: {
          description: "Extraction pipeline method that produced the recipe.",
          required: true,
          schema: { $ref: "#/components/schemas/ExtractionMethod" },
        },
        XSourceUrlHeader: {
          description: "Canonicalized source URL (omitted if it contains non-ASCII header bytes).",
          schema: {
            type: "string",
            format: "uri",
            examples: ["https://example.com/recipes/classic-pancakes"],
          },
        },
        XJobDeduplicatedHeader: {
          description:
            "Present with value `true` when the request coalesced onto an existing active job for the same owner.",
          schema: {
            type: "string",
            enum: ["true"],
          },
        },
      },
      responses: {
        BadRequest: {
          description:
            "Malformed JSON, schema validation error, invalid `X-User-Id` header, or invalid/non-public URL.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              examples: {
                validationError: {
                  summary: "Validation error",
                  value: {
                    error: {
                      code: "INVALID_REQUEST",
                      message: 'url: "url" must not be empty.',
                      details: {
                        issues: [
                          {
                            path: "url",
                            message: '"url" must not be empty.',
                          },
                        ],
                      },
                    },
                  },
                },
                invalidUrl: {
                  summary: "Invalid or non-public URL",
                  value: {
                    error: {
                      code: "INVALID_URL",
                      message: "Private or local network URLs are not allowed.",
                    },
                  },
                },
              },
            },
          },
        },
        Unauthorized: {
          description: "Missing, malformed, conflicting, or invalid API key.",
          headers: {
            "WWW-Authenticate": { $ref: "#/components/headers/WwwAuthenticateHeader" },
          },
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              example: {
                error: {
                  code: "UNAUTHORIZED",
                  message:
                    'Missing API key. Provide "Authorization: Bearer <key>" or "X-API-Key: <key>".',
                },
              },
            },
          },
        },
        JobNotFound: {
          description: "Job does not exist, has expired, or belongs to a different owner.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              example: {
                error: {
                  code: "JOB_NOT_FOUND",
                  message: 'Job "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b" not found.',
                },
              },
            },
          },
        },
        JobNotCancellable: {
          description: "Job has already reached terminal status `completed` or `failed`.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              example: {
                error: {
                  code: "JOB_NOT_CANCELLABLE",
                  message:
                    'Job "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b" is already completed and cannot be cancelled.',
                  details: {
                    id: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
                    status: "completed",
                  },
                },
              },
            },
          },
        },
        ServiceUnavailable: {
          description:
            "Global or per-lane queue capacity exceeded (`QUEUE_FULL`), SSE subscriber limit exceeded, or server is shutting down (`SERVICE_UNAVAILABLE`).",
          headers: {
            "Retry-After": { $ref: "#/components/headers/RetryAfterHeader" },
          },
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              examples: {
                queueFull: {
                  summary: "Queue capacity reached",
                  value: {
                    error: {
                      code: "QUEUE_FULL",
                      message:
                        "Unable to enqueue job because the extraction job queue is full (100/100). Try again later.",
                      details: {
                        scope: "global",
                        lane: "webpage",
                        queued: 100,
                        limit: 100,
                      },
                    },
                  },
                },
                serviceUnavailable: {
                  summary: "Service unavailable",
                  value: {
                    error: {
                      code: "SERVICE_UNAVAILABLE",
                      message: "Server is shutting down and not accepting new jobs.",
                    },
                  },
                },
              },
            },
          },
        },
        InternalServerError: {
          description: "Unexpected internal server error.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              example: {
                error: {
                  code: "INTERNAL_ERROR",
                  message: "An unexpected internal error occurred.",
                },
              },
            },
          },
        },
      },
      schemas: {
        ExtractUrlRequest: {
          type: "object",
          additionalProperties: false,
          required: ["url"],
          properties: {
            url: {
              type: "string",
              format: "uri",
              minLength: 1,
              description: "Public HTTP(S) URL of a recipe webpage, Instagram post/reel, or YouTube video.",
              examples: ["https://example.com/recipes/classic-pancakes"],
            },
            language: {
              type: "string",
              pattern: LANGUAGE_CODE_PATTERN.source,
              description:
                "Optional BCP-47 / ISO language hint (or `auto`) used for subtitle selection and audio transcription on video URLs.",
              examples: ["en", "de", "en-US", "auto"],
            },
            skipCache: {
              type: "boolean",
              description:
                "When `true`, bypasses the persistent URL cache and forces fresh extraction (updating the cached entry on success).",
            },
          },
        },
        ExtractTextRequest: {
          type: "object",
          additionalProperties: false,
          required: ["text"],
          properties: {
            text: {
              type: "string",
              minLength: 1,
              maxLength: MAX_EXTRACT_TEXT_LENGTH,
              description: "Plain text containing a recipe to structure into Schema.org Recipe JSON-LD.",
              examples: [
                "200g flour, 2 eggs, 250ml milk, pinch of salt. Whisk together and fry in butter.",
              ],
            },
          },
        },
        JobLane: {
          type: "string",
          enum: [...JOB_LANES],
          description: "Worker lane governing concurrency and queue limits for the job.",
        },
        JobStatus: {
          type: "string",
          enum: [...JOB_STATUSES],
          description: "Lifecycle status of an extraction job.",
        },
        JobStage: {
          type: "string",
          enum: [...JOB_STAGES],
          description: "Fine-grained pipeline execution stage of an extraction job.",
        },
        JobEventType: {
          type: "string",
          enum: [...JOB_EVENT_TYPES],
          description: "SSE `event:` name emitted by `GET /jobs/{id}/events`.",
        },
        ExtractionMethod: {
          type: "string",
          enum: [...EXTRACTION_METHODS],
          description: "Pipeline strategy that produced the extracted recipe.",
        },
        CacheStatus: {
          type: "string",
          enum: [...CACHE_STATUSES],
          description: "Cache status for a URL extraction result.",
        },
        ErrorCode: {
          type: "string",
          enum: [...ERROR_CODES],
          description: "Machine-readable application error code.",
        },
        ApiErrorCode: {
          type: "string",
          enum: [...ERROR_CODES, "NOT_FOUND"],
          description: "Machine-readable HTTP API error code (including `NOT_FOUND` for unmatched routes).",
        },
        SchemaHowToStep: {
          type: "object",
          required: ["@type", "text"],
          properties: {
            "@type": {
              type: "string",
              const: "HowToStep",
            },
            text: {
              type: "string",
              description: "Preparation step instruction text.",
            },
            name: {
              type: "string",
              description: "Optional short step title.",
            },
            url: {
              type: "string",
              format: "uri",
            },
            image: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
          },
        },
        SchemaHowToSection: {
          type: "object",
          required: ["@type", "name", "itemListElement"],
          properties: {
            "@type": {
              type: "string",
              const: "HowToSection",
            },
            name: {
              type: "string",
              description: "Section heading (e.g. 'For the crust').",
            },
            itemListElement: {
              type: "array",
              items: { $ref: "#/components/schemas/SchemaHowToStep" },
            },
          },
        },
        SchemaPersonOrOrg: {
          type: "object",
          required: ["@type", "name"],
          properties: {
            "@type": {
              type: "string",
              enum: ["Person", "Organization"],
            },
            name: {
              type: "string",
            },
            url: {
              type: "string",
              format: "uri",
            },
          },
        },
        SchemaNutritionInformation: {
          type: "object",
          required: ["@type"],
          properties: {
            "@type": {
              type: "string",
              const: "NutritionInformation",
            },
            calories: { type: "string" },
            carbohydrateContent: { type: "string" },
            cholesterolContent: { type: "string" },
            fatContent: { type: "string" },
            fiberContent: { type: "string" },
            proteinContent: { type: "string" },
            saturatedFatContent: { type: "string" },
            servingSize: { type: "string" },
            sodiumContent: { type: "string" },
            sugarContent: { type: "string" },
            transFatContent: { type: "string" },
            unsaturatedFatContent: { type: "string" },
          },
        },
        SchemaOrgRecipe: {
          type: "object",
          description:
            "Schema.org Recipe JSON-LD object (`https://schema.org/Recipe`). May include additional Schema.org properties when returned directly from existing website JSON-LD.",
          additionalProperties: true,
          required: ["@context", "@type", "name"],
          properties: {
            "@context": {
              type: "string",
              const: "https://schema.org",
            },
            "@type": {
              type: "string",
              const: "Recipe",
            },
            name: {
              type: "string",
              description: "Recipe title.",
            },
            description: {
              type: "string",
            },
            url: {
              type: "string",
              format: "uri",
            },
            image: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
                { type: "object", additionalProperties: true },
                {
                  type: "array",
                  items: { type: "object", additionalProperties: true },
                },
              ],
            },
            author: {
              oneOf: [
                { $ref: "#/components/schemas/SchemaPersonOrOrg" },
                {
                  type: "array",
                  items: { $ref: "#/components/schemas/SchemaPersonOrOrg" },
                },
                { type: "string" },
              ],
            },
            datePublished: {
              type: "string",
            },
            prepTime: {
              type: "string",
              description: "ISO 8601 duration (e.g. `PT15M`).",
            },
            cookTime: {
              type: "string",
              description: "ISO 8601 duration (e.g. `PT45M`).",
            },
            totalTime: {
              type: "string",
              description: "ISO 8601 duration (e.g. `PT1H`).",
            },
            recipeYield: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
            recipeCategory: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
            recipeCuisine: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
            keywords: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
            recipeIngredient: {
              type: "array",
              items: { type: "string" },
              description:
                "Ordered ingredient strings. Named ingredient groups produced by LLM extraction are prefixed with `# ` (e.g. `# For the sauce`).",
            },
            recipeInstructions: {
              oneOf: [
                {
                  type: "array",
                  items: {
                    oneOf: [
                      { $ref: "#/components/schemas/SchemaHowToStep" },
                      { $ref: "#/components/schemas/SchemaHowToSection" },
                      { type: "string" },
                    ],
                  },
                },
                { type: "string" },
              ],
            },
            nutrition: {
              oneOf: [
                { $ref: "#/components/schemas/SchemaNutritionInformation" },
                { type: "object", additionalProperties: true },
              ],
            },
          },
        },
        ExtractionResult: {
          type: "object",
          required: ["recipe", "method"],
          properties: {
            recipe: { $ref: "#/components/schemas/SchemaOrgRecipe" },
            method: { $ref: "#/components/schemas/ExtractionMethod" },
            sourceUrl: {
              type: "string",
              format: "uri",
              description: "Canonicalized source URL (present for URL extractions).",
            },
            cacheStatus: { $ref: "#/components/schemas/CacheStatus" },
          },
        },
        CachedExtractionResponse: {
          type: "object",
          description: "Immediate synchronous response returned on a URL cache hit.",
          required: ["status", "stage", "result"],
          properties: {
            status: {
              type: "string",
              const: "completed",
            },
            stage: {
              type: "string",
              const: "completed",
            },
            sourceUrl: {
              type: "string",
              format: "uri",
              description: "Canonicalized source URL of the cached recipe.",
            },
            result: { $ref: "#/components/schemas/ExtractionResult" },
          },
        },
        JobError: {
          type: "object",
          description: "Structured error attached to a failed extraction job.",
          required: ["code", "message", "status"],
          properties: {
            code: { $ref: "#/components/schemas/ErrorCode" },
            message: { type: "string" },
            status: {
              type: "integer",
              description: "Semantic HTTP status code corresponding to the failure.",
              examples: [422, 502],
            },
            details: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
        JobSnapshot: {
          type: "object",
          description: "Public representation of an asynchronous extraction job.",
          required: [
            "id",
            "lane",
            "status",
            "stage",
            "createdAt",
            "updatedAt",
            "statusUrl",
            "eventsUrl",
          ],
          properties: {
            id: {
              type: "string",
              description: "Unique job identifier.",
              examples: ["job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b"],
            },
            lane: { $ref: "#/components/schemas/JobLane" },
            status: { $ref: "#/components/schemas/JobStatus" },
            stage: { $ref: "#/components/schemas/JobStage" },
            stageDetail: {
              type: "string",
              description: "Optional human-readable detail for the current pipeline stage.",
            },
            queuePosition: {
              type: "integer",
              minimum: 1,
              description: "1-based FIFO position within the job's lane while status is `queued`.",
            },
            sourceUrl: {
              type: "string",
              format: "uri",
              description:
                "Normalized source URL for URL jobs; updates to the resolved canonical URL upon completion.",
            },
            createdAt: {
              type: "string",
              format: "date-time",
            },
            updatedAt: {
              type: "string",
              format: "date-time",
            },
            startedAt: {
              type: "string",
              format: "date-time",
            },
            completedAt: {
              type: "string",
              format: "date-time",
            },
            result: { $ref: "#/components/schemas/ExtractionResult" },
            error: { $ref: "#/components/schemas/JobError" },
            statusUrl: {
              type: "string",
              description: "Relative URL for polling this job.",
              examples: ["/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b"],
            },
            eventsUrl: {
              type: "string",
              description: "Relative URL for streaming SSE updates for this job.",
              examples: ["/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b/events"],
            },
          },
        },
        LaneCounts: {
          type: "object",
          required: ["text", "webpage", "video"],
          properties: {
            text: { type: "integer", minimum: 0 },
            webpage: { type: "integer", minimum: 0 },
            video: { type: "integer", minimum: 0 },
          },
        },
        LaneLimits: {
          type: "object",
          description: "Optional per-lane queue size caps.",
          properties: {
            text: { type: "integer", minimum: 1 },
            webpage: { type: "integer", minimum: 1 },
            video: { type: "integer", minimum: 1 },
          },
        },
        QueueStats: {
          type: "object",
          required: [
            "backend",
            "concurrency",
            "maxQueueSize",
            "queued",
            "running",
            "totalQueued",
            "totalRunning",
          ],
          properties: {
            backend: {
              type: "string",
              examples: ["sqlite"],
            },
            concurrency: { $ref: "#/components/schemas/LaneCounts" },
            maxQueueSize: {
              type: "integer",
              minimum: 1,
            },
            maxQueueSizePerLane: { $ref: "#/components/schemas/LaneLimits" },
            queued: { $ref: "#/components/schemas/LaneCounts" },
            running: { $ref: "#/components/schemas/LaneCounts" },
            totalQueued: {
              type: "integer",
              minimum: 0,
            },
            totalRunning: {
              type: "integer",
              minimum: 0,
            },
          },
        },
        HealthResponse: {
          type: "object",
          required: ["status", "llm", "transcription", "jobs"],
          properties: {
            status: {
              type: "string",
              const: "ok",
            },
            llm: {
              type: "object",
              required: ["provider", "model"],
              properties: {
                provider: {
                  type: "string",
                  examples: ["ollama", "openai", "anthropic"],
                },
                model: {
                  type: "string",
                  examples: ["qwen3.5:latest"],
                },
              },
            },
            transcription: {
              type: "object",
              required: ["provider"],
              properties: {
                provider: {
                  type: "string",
                  examples: ["whisper-cli", "openai"],
                },
              },
            },
            cache: {
              type: "object",
              required: ["enabled", "backend"],
              properties: {
                enabled: { type: "boolean" },
                backend: {
                  type: "string",
                  examples: ["sqlite", "none"],
                },
              },
            },
            auth: {
              type: "object",
              required: ["enabled"],
              properties: {
                enabled: { type: "boolean" },
              },
            },
            jobs: { $ref: "#/components/schemas/QueueStats" },
          },
        },
        ErrorDetail: {
          type: "object",
          required: ["code", "message"],
          properties: {
            code: { $ref: "#/components/schemas/ApiErrorCode" },
            message: { type: "string" },
            details: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: { $ref: "#/components/schemas/ErrorDetail" },
          },
        },
      },
    },
  };
}

export const openApiDocument: OpenApiDocument = createOpenApiDocument();

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function renderApiDocsHtml(specUrl = "/openapi.json"): string {
  const safeSpecUrl = escapeHtmlAttr(specUrl);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Recipe Extraction API — Documentation</title>
  </head>
  <body>
    <script id="api-reference" data-url="${safeSpecUrl}"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>
`;
}
