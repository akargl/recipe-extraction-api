import { z } from "zod/v4";
import { extractionResultSchema } from "../extractors/types.js";
import { queueStatsSchema } from "../jobs/types.js";

export const LANGUAGE_CODE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$|^auto$/;
export const JOB_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
export const MAX_EXTRACT_URL_LENGTH = 4_096;
export const MAX_EXTRACT_TEXT_LENGTH = 100_000;

export const extractUrlBodySchema = z
  .strictObject({
    url: z
      .string()
      .trim()
      .min(1, '"url" must not be empty.')
      .max(MAX_EXTRACT_URL_LENGTH, '"url" must not exceed 4,096 characters.')
      .meta({
        format: "uri",
        description:
          "Public HTTP(S) URL of a recipe webpage, Instagram post/reel, or YouTube video.",
        examples: ["https://example.com/recipes/classic-pancakes"],
      }),
    language: z
      .string()
      .trim()
      .regex(LANGUAGE_CODE_PATTERN, "Invalid language code.")
      .meta({
        description:
          "Optional BCP-47 / ISO language hint (or `auto`) used for subtitle selection and audio transcription on video URLs.",
        examples: ["en", "de", "en-US", "auto"],
      })
      .optional(),
    skipCache: z
      .boolean()
      .meta({
        description:
          "When `true`, bypasses the persistent URL cache and forces fresh extraction (updating the cached entry on success).",
      })
      .optional(),
  })
  .meta({ id: "ExtractUrlRequest" });

export type ExtractUrlBody = z.infer<typeof extractUrlBodySchema>;

export const extractTextBodySchema = z
  .strictObject({
    text: z
      .string()
      .trim()
      .min(1, '"text" must not be empty.')
      .max(MAX_EXTRACT_TEXT_LENGTH, '"text" must not exceed 100,000 characters.')
      .meta({
        description:
          "Plain text containing a recipe to structure into Schema.org Recipe JSON-LD.",
        examples: [
          "200g flour, 2 eggs, 250ml milk, pinch of salt. Whisk together and fry in butter.",
        ],
      }),
  })
  .meta({ id: "ExtractTextRequest" });

export type ExtractTextBody = z.infer<typeof extractTextBodySchema>;

export const cachedExtractionResponseSchema = z
  .object({
    status: z.literal("completed"),
    stage: z.literal("completed"),
    sourceUrl: z
      .url()
      .describe("Canonicalized source URL of the cached recipe.")
      .optional(),
    result: extractionResultSchema,
  })
  .meta({
    id: "CachedExtractionResponse",
    description: "Immediate synchronous response returned on a URL cache hit.",
  });

export type CachedExtractionResponse = z.infer<typeof cachedExtractionResponseSchema>;

export const healthResponseSchema = z
  .object({
    status: z.literal("ok"),
    llm: z.object({
      provider: z.string().meta({ examples: ["ollama", "openai", "anthropic"] }),
      model: z.string().meta({ examples: ["qwen3.5:latest"] }),
    }),
    video: z
      .object({
        provider: z.string().meta({ examples: ["ytdlp", "importly"] }),
      })
      .optional(),
    transcription: z.object({
      provider: z.string().meta({ examples: ["whisper-cli", "openai-whisper", "importly"] }),
    }),
    cache: z
      .object({
        enabled: z.boolean(),
        backend: z.string().meta({ examples: ["sqlite", "none"] }),
      })
      .optional(),
    auth: z
      .object({
        enabled: z.boolean(),
      })
      .optional(),
    jobs: queueStatsSchema,
  })
  .meta({ id: "HealthResponse" });

export type HealthResponse = z.infer<typeof healthResponseSchema>;
