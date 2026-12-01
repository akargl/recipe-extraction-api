import { Hono } from "hono";
import { logger } from "hono/logger";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { AppError } from "./errors.js";
import { RecipeExtractionService, type ExtractRequest } from "./extractors/service.js";
import { VideoRecipeExtractor } from "./extractors/video.js";
import { WebpageRecipeExtractor } from "./extractors/webpage.js";
import { YtDlpDownloader } from "./extractors/ytdlp.js";
import { createLlmProvider } from "./llm/factory.js";
import { LlmRecipeExtractor } from "./llm/recipe-extractor.js";
import { createTranscriber } from "./transcription/factory.js";

const extractBodySchema = z
  .object({
    url: z.string().trim().min(1).optional(),
    text: z.string().trim().min(1).max(100_000).optional(),
    language: z
      .string()
      .trim()
      .regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$|^auto$/, "Invalid language code")
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasUrl = data.url !== undefined;
    const hasText = data.text !== undefined;
    if (hasUrl === hasText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of "url" or "text".',
      });
    }
  });

export interface AppDependencies {
  service: RecipeExtractionService;
  healthInfo: {
    llmProvider: string;
    llmModel: string;
    transcriptionProvider: string;
  };
  enableLogger?: boolean;
}

export function createDependenciesFromConfig(config: AppConfig): AppDependencies {
  const llmProvider = createLlmProvider(config.llm);
  const llmExtractor = new LlmRecipeExtractor(llmProvider);
  const transcriber = createTranscriber(config.transcription, config.media);

  const downloader = new YtDlpDownloader({
    binaryPath: config.media.ytdlpPath,
    timeoutMs: config.media.ytdlpTimeoutMs,
    ...(config.media.cookiesFile !== undefined ? { cookiesFile: config.media.cookiesFile } : {}),
    ...(config.media.cookiesFromBrowser !== undefined
      ? { cookiesFromBrowser: config.media.cookiesFromBrowser }
      : {}),
  });

  const webpageExtractor = new WebpageRecipeExtractor(llmExtractor, config.http);
  const videoExtractor = new VideoRecipeExtractor(downloader, transcriber, llmExtractor);
  const service = new RecipeExtractionService(webpageExtractor, videoExtractor, llmExtractor);

  return {
    service,
    healthInfo: {
      llmProvider: llmProvider.name,
      llmModel: llmProvider.model,
      transcriptionProvider: transcriber.name,
    },
    enableLogger: true,
  };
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
    });
  });

  app.post("/extract", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      throw new AppError("INVALID_REQUEST", "Request body must be valid JSON.", 400);
    }

    const parsed = extractBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AppError(
        "INVALID_REQUEST",
        parsed.error.issues.map((i) => i.message).join("; "),
        400,
      );
    }

    const request: ExtractRequest =
      parsed.data.url !== undefined
        ? {
            url: parsed.data.url,
            ...(parsed.data.language !== undefined ? { language: parsed.data.language } : {}),
          }
        : { text: parsed.data.text! };

    const result = await deps.service.extract(request);

    const headers: Record<string, string> = {
      "Content-Type": "application/ld+json; charset=utf-8",
      "X-Extraction-Method": result.method,
    };
    if (result.sourceUrl !== undefined) {
      headers["X-Source-Url"] = result.sourceUrl;
    }

    return c.body(JSON.stringify(result.recipe), 200, headers);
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
