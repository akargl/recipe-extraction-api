import { resolver, type GenerateSpecOptions } from "hono-openapi";
import { USER_ID_PATTERN } from "./auth/api-key.js";
import { errorResponseSchema } from "./errors.js";
import { CACHE_STATUSES } from "./extractors/types.js";

export const OPENAPI_VERSION = "3.1.0";
export const OPENAPI_API_VERSION = "1.0.0";

export const JOB_SECURITY = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

export const SAMPLE_RECIPE = {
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

export const SAMPLE_QUEUED_JOB = {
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

export const SAMPLE_COMPLETED_JOB = {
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

export const SAMPLE_CANCELLED_JOB = {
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

export const SAMPLE_SSE_STREAM = `${[
  "id: job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b:0",
  "event: snapshot",
  `data: ${JSON.stringify(SAMPLE_QUEUED_JOB)}`,
  "",
  "id: job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b:2",
  "event: completed",
  `data: ${JSON.stringify(SAMPLE_COMPLETED_JOB)}`,
].join("\n")}\n\n`;

export function createOpenApiSpecOptions(): Partial<GenerateSpecOptions> {
  return {
    excludeStaticFile: false,
    defaultValidationErrorResponse: false,
    ignoreClosedOutputs: true,
    documentation: {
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
      servers: [
        {
          url: "/",
          description: "Current server",
        },
        {
          url: "http://127.0.0.1:3000",
          description: "Local development server",
        },
      ],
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
            example: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
            schema: {
              type: "string",
              minLength: 1,
            },
          },
          XUserIdHeader: {
            name: "X-User-Id",
            in: "header",
            required: false,
            description:
              "Optional end-user identifier forwarded by a trusted backend to isolate job ownership and URL deduplication per user. Must be repeated on polling, streaming, and cancellation requests.",
            example: "user_42",
            schema: {
              type: "string",
              minLength: 1,
              maxLength: 128,
              pattern: USER_ID_PATTERN.source,
            },
          },
          CacheControlHeader: {
            name: "Cache-Control",
            in: "header",
            required: false,
            description:
              "Including `no-cache` or `no-store` bypasses the persistent URL cache when `skipCache` is omitted from the request body.",
            example: "no-cache",
            schema: {
              type: "string",
            },
          },
          LastEventIdHeader: {
            name: "Last-Event-ID",
            in: "header",
            required: false,
            description:
              "Standard `EventSource` reconnection header. When non-empty for an already-terminal job, the server returns `204 No Content`.",
            example: "job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b:2",
            schema: {
              type: "string",
            },
          },
        },
        headers: {
          LocationHeader: {
            description: "Relative status URL for the enqueued job (e.g. `/jobs/<id>`).",
            required: true,
            example: "/jobs/job_0195f1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b",
            schema: {
              type: "string",
            },
          },
          RetryAfterHeader: {
            description: "Suggested delay in seconds before retrying the request.",
            example: 5,
            schema: {
              type: "integer",
              minimum: 1,
            },
          },
          WwwAuthenticateHeader: {
            description: "Authentication challenge scheme.",
            example: "Bearer",
            schema: {
              type: "string",
            },
          },
          XCacheHeader: {
            description: "Cache outcome for the response.",
            required: true,
            example: "HIT",
            schema: {
              type: "string",
              enum: CACHE_STATUSES.map((status) => status.toUpperCase()),
            },
          },
          XExtractionMethodHeader: {
            description: "Extraction pipeline method that produced the recipe.",
            required: true,
            schema: { $ref: "#/components/schemas/ExtractionMethod" },
          },
          XSourceUrlHeader: {
            description:
              "Canonicalized source URL (omitted if it contains non-ASCII header bytes).",
            example: "https://example.com/recipes/classic-pancakes",
            schema: {
              type: "string",
              format: "uri",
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
                schema: resolver(errorResponseSchema),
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
                schema: resolver(errorResponseSchema),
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
                schema: resolver(errorResponseSchema),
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
                schema: resolver(errorResponseSchema),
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
                schema: resolver(errorResponseSchema),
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
                schema: resolver(errorResponseSchema),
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
      },
    },
  };
}

export const openApiSpecOptions: Partial<GenerateSpecOptions> = createOpenApiSpecOptions();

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
