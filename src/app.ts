import { Hono, type Context } from "hono";
import { logger } from "hono/logger";
import { z } from "zod";
import { SqliteRecipeCache } from "./cache/sqlite-recipe-cache.js";
import type { RecipeCache } from "./cache/types.js";
import type { AppConfig } from "./config.js";
import { AppError } from "./errors.js";
import { type ExtractUrlOptions, RecipeExtractionService } from "./extractors/service.js";
import type { ExtractionResult } from "./extractors/types.js";
import { VideoRecipeExtractor } from "./extractors/video.js";
import { WebpageRecipeExtractor } from "./extractors/webpage.js";
import { YtDlpDownloader } from "./extractors/ytdlp.js";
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
  service: RecipeExtractionService;
  healthInfo: {
    llmProvider: string;
    llmModel: string;
    transcriptionProvider: string;
    cache?: {
      enabled: boolean;
      backend: string;
    };
  };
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

  return {
    service,
    healthInfo: {
      llmProvider: llm.providerName,
      llmModel: llm.modelId,
      transcriptionProvider: transcriber.name,
      cache: {
        enabled: cache !== undefined,
        backend: cache?.backend ?? "none",
      },
    },
    enableLogger: true,
    close: () => cache?.close(),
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

function buildExtractUrlOptions(
  c: Context,
  body: ExtractUrlBody,
): ExtractUrlOptions | undefined {
  const skipCache =
    body.skipCache ?? shouldBypassCacheFromHeader(c.req.header("cache-control"));

  if (body.language === undefined && !skipCache) {
    return undefined;
  }

  return {
    ...(body.language !== undefined ? { language: body.language } : {}),
    ...(skipCache ? { skipCache: true } : {}),
  };
}

function recipeResponse(c: Context, result: ExtractionResult): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/ld+json; charset=utf-8",
    "X-Extraction-Method": result.method,
  };
  if (result.sourceUrl !== undefined) {
    headers["X-Source-Url"] = result.sourceUrl;
  }
  if (result.cacheStatus !== undefined) {
    headers["X-Cache"] = result.cacheStatus.toUpperCase();
  }

  return c.body(JSON.stringify(result.recipe), 200, headers);
}

export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();

  if (deps.enableLogger) {
    app.use("*", logger());
  }

  app.get("/health", (c) => {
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
    });
  });

  app.post("/extract/url", async (c) => {
    const body = await parseJsonBody(c, extractUrlBodySchema);
    const options = buildExtractUrlOptions(c, body);
    const result = await deps.service.extractFromUrl(body.url, options);
    return recipeResponse(c, result);
  });

  app.post("/extract/text", async (c) => {
    const body = await parseJsonBody(c, extractTextBodySchema);
    const result = await deps.service.extractFromText(body.text);
    return recipeResponse(c, result);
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
