import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import { streamSSE } from "hono/streaming";
import type { z } from "zod/v4";
import {
  ApiKeyAuthenticator,
  createAuthMiddleware,
  type AuthConfig,
  type AuthenticatedCaller,
} from "./auth/api-key.js";
import { renderApiDocsHtml } from "./docs.js";
import { AppError } from "./errors.js";
import type { ExtractionResult } from "./extractors/types.js";
import {
  isTerminalJobStatus,
  type ExtractionJobQueue,
  type JobEvent,
  type SubmitUrlJobInput,
} from "./jobs/types.js";
import {
  extractTextBodySchema,
  extractUrlBodySchema,
  JOB_ID_PATTERN,
  type ExtractUrlBody,
} from "./schema/requests.js";

export interface AppDependencies {
  jobQueue: ExtractionJobQueue;
  healthInfo: {
    llmProvider: string;
    llmModel: string;
    videoProvider?: string;
    transcriptionProvider: string;
    cache?: {
      enabled: boolean;
      backend: string;
    };
  };
  auth?: AuthConfig;
  /** Optional pre-initialized authenticator (reuses cached SHA-256 key digests across requests). */
  authenticator?: ApiKeyAuthenticator;
  /** Pre-generated OpenAPI document served statically (avoids runtime reflection CPU on Edge). */
  staticOpenApiSpec?: Record<string, unknown>;
  /** Optional pre-serialized OpenAPI JSON string (avoids per-request JSON.stringify CPU on Edge). */
  staticOpenApiSpecJson?: string;
  sseHeartbeatMs?: number;
  enableLogger?: boolean;
  close?: () => void | Promise<void>;
}

export type AppEnv = {
  Variables: {
    caller: AuthenticatedCaller;
  };
};

export interface AppRouteDecorators {
  health?: MiddlewareHandler<AppEnv>;
  openApi?: MiddlewareHandler<AppEnv>;
  openApiHandler?: (app: Hono<AppEnv>) => MiddlewareHandler<AppEnv>;
  docs?: MiddlewareHandler<AppEnv>;
  submitUrl?: MiddlewareHandler<AppEnv>;
  submitText?: MiddlewareHandler<AppEnv>;
  getJob?: MiddlewareHandler<AppEnv>;
  cancelJob?: MiddlewareHandler<AppEnv>;
  streamEvents?: MiddlewareHandler<AppEnv>;
}

const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
const MAX_URL_REQUEST_BODY_BYTES = 32 * 1024;
const MAX_TEXT_REQUEST_BODY_BYTES = 512 * 1024;

function parseJobIdParam(c: Context): string {
  const id = c.req.param("id");
  if (!id || !JOB_ID_PATTERN.test(id)) {
    throw new AppError("INVALID_REQUEST", "Invalid job ID format.", 400);
  }
  return id;
}

function createBodyLimitMiddleware(maxSize: number): MiddlewareHandler<AppEnv> {
  return bodyLimit({
    maxSize,
    onError: (c) =>
      c.json(
        {
          error: {
            code: "INVALID_REQUEST",
            message: `Request body exceeds maximum allowed size of ${maxSize} bytes.`,
          },
        },
        413,
      ),
  });
}

const passthrough: MiddlewareHandler<AppEnv> = async (_c, next) => {
  await next();
};

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: unknown }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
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

/**
 * Runtime-agnostic Hono app builder with zero OpenAPI reflection overhead.
 * Used directly on Cloudflare Workers (`createEdgeApp`) and wrapped with `hono-openapi` metadata in `createApp`.
 */
export function createCoreApp(
  deps: AppDependencies,
  decorators: AppRouteDecorators = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const sseHeartbeatMs = deps.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
  const authenticator =
    deps.authenticator ?? new ApiKeyAuthenticator(deps.auth ?? { enabled: false, apiKeys: [] });
  const preSerializedOpenApi =
    deps.staticOpenApiSpecJson ??
    (deps.staticOpenApiSpec !== undefined ? JSON.stringify(deps.staticOpenApiSpec) : undefined);

  if (deps.enableLogger) {
    app.use("*", logger());
  }

  app.get("/health", decorators.health ?? passthrough, async (c) => {
    const jobStats = await deps.jobQueue.getStats();
    return c.json({
      status: "ok",
      llm: {
        provider: deps.healthInfo.llmProvider,
        model: deps.healthInfo.llmModel,
      },
      ...(deps.healthInfo.videoProvider !== undefined
        ? { video: { provider: deps.healthInfo.videoProvider } }
        : {}),
      transcription: {
        provider: deps.healthInfo.transcriptionProvider,
      },
      ...(deps.healthInfo.cache !== undefined ? { cache: deps.healthInfo.cache } : {}),
      ...(deps.auth !== undefined || deps.authenticator !== undefined
        ? { auth: { enabled: authenticator.enabled } }
        : {}),
      jobs: jobStats,
    });
  });

  app.get(
    "/openapi.json",
    decorators.openApi ?? passthrough,
    preSerializedOpenApi !== undefined
      ? () =>
          new Response(preSerializedOpenApi, {
            status: 200,
            headers: {
              "content-type": "application/json; charset=UTF-8",
              "cache-control": "public, max-age=3600",
            },
          })
      : decorators.openApiHandler
        ? decorators.openApiHandler(app)
        : (c) =>
            c.json(
              {
                error: {
                  code: "NOT_FOUND",
                  message: "OpenAPI specification is not configured.",
                },
              },
              404,
            ),
  );

  app.get("/docs", decorators.docs ?? passthrough, (c) => {
    return c.html(renderApiDocsHtml("/openapi.json"), 200);
  });

  app.use("/jobs/*", createAuthMiddleware(authenticator));

  app.post(
    "/jobs/extract/url",
    decorators.submitUrl ?? passthrough,
    createBodyLimitMiddleware(MAX_URL_REQUEST_BODY_BYTES),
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
    decorators.submitText ?? passthrough,
    createBodyLimitMiddleware(MAX_TEXT_REQUEST_BODY_BYTES),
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

  app.get("/jobs/:id", decorators.getJob ?? passthrough, async (c) => {
    const caller = c.get("caller");
    const id = parseJobIdParam(c);
    const job = await deps.jobQueue.getJob(id, caller.ownerId);
    if (!job) {
      throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
    }
    return c.json(job, 200);
  });

  app.delete("/jobs/:id", decorators.cancelJob ?? passthrough, async (c) => {
    const caller = c.get("caller");
    const id = parseJobIdParam(c);
    const job = await deps.jobQueue.cancelJob(id, caller.ownerId);
    if (!job) {
      throw new AppError("JOB_NOT_FOUND", `Job "${id}" not found.`, 404);
    }
    return c.json(job, 200);
  });

  app.get("/jobs/:id/events", decorators.streamEvents ?? passthrough, async (c) => {
    const caller = c.get("caller");
    const id = parseJobIdParam(c);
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

    const terminalEventId = `${subscription.snapshot.id}:terminal`;
    if (
      isTerminalJobStatus(subscription.snapshot.status) &&
      c.req.header("last-event-id")?.trim() === terminalEventId
    ) {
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
          unrefTimer(timer);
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

        if (subscription.closed) {
          return;
        }

        while (!closed && !stream.aborted) {
          while (pendingEvents.length > 0) {
            const event = pendingEvents.shift();
            if (!event) break;
            const isTerminal = isTerminalJobStatus(event.job.status);
            await stream.writeSSE({
              id: isTerminal ? `${event.job.id}:terminal` : event.id,
              event: event.type,
              data: JSON.stringify(event.job),
            });
            if (isTerminal) {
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

export function createEdgeApp(deps: AppDependencies): Hono<AppEnv> {
  return createCoreApp(deps);
}
