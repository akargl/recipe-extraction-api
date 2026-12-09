import { z } from "zod/v4";
import { schemaOrgRecipeSchema } from "../schema/recipe.js";

export const EXTRACTION_METHODS = [
  "json-ld",
  "microdata",
  "webpage-llm",
  "text-llm",
  "video-description-llm",
  "video-subtitles-llm",
  "video-audio-llm",
] as const;

export const extractionMethodSchema = z.enum(EXTRACTION_METHODS).meta({
  id: "ExtractionMethod",
  description: "Pipeline strategy that produced the extracted recipe.",
});

export type ExtractionMethod = z.infer<typeof extractionMethodSchema>;

export const EXTRACTION_STAGES = [
  "fetching_page",
  "fetching_metadata",
  "downloading_subtitles",
  "downloading_audio",
  "transcribing_audio",
  "extracting_recipe",
] as const;

export const extractionStageSchema = z.enum(EXTRACTION_STAGES);

export type ExtractionStage = z.infer<typeof extractionStageSchema>;

export type StageCallback = (stage: ExtractionStage, detail?: string) => void;

export interface WebpageExtractOptions {
  onStage?: StageCallback;
  signal?: AbortSignal;
}

export interface WebpageExtractor {
  extract(url: URL, options?: WebpageExtractOptions): Promise<ExtractionResult>;
}

export const CACHE_STATUSES = ["hit", "miss", "bypass"] as const;

export const cacheStatusSchema = z.enum(CACHE_STATUSES).meta({
  id: "CacheStatus",
  description: "Cache status for a URL extraction result.",
});

export type CacheStatus = z.infer<typeof cacheStatusSchema>;

export const extractionResultSchema = z
  .object({
    recipe: schemaOrgRecipeSchema,
    method: extractionMethodSchema,
    sourceUrl: z
      .url()
      .describe("Canonicalized source URL (present for URL extractions).")
      .optional(),
    cacheStatus: cacheStatusSchema.optional(),
  })
  .meta({ id: "ExtractionResult" });

export type ExtractionResult = z.infer<typeof extractionResultSchema>;
