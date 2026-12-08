import type { SchemaOrgRecipe } from "../schema/recipe.js";

export const EXTRACTION_METHODS = [
  "json-ld",
  "microdata",
  "webpage-llm",
  "text-llm",
  "video-description-llm",
  "video-subtitles-llm",
  "video-audio-llm",
] as const;

export type ExtractionMethod = (typeof EXTRACTION_METHODS)[number];

export const EXTRACTION_STAGES = [
  "fetching_page",
  "fetching_metadata",
  "downloading_subtitles",
  "downloading_audio",
  "transcribing_audio",
  "extracting_recipe",
] as const;

export type ExtractionStage = (typeof EXTRACTION_STAGES)[number];

export type StageCallback = (stage: ExtractionStage, detail?: string) => void;

export const CACHE_STATUSES = ["hit", "miss", "bypass"] as const;
export type CacheStatus = (typeof CACHE_STATUSES)[number];

export interface ExtractionResult {
  recipe: SchemaOrgRecipe;
  method: ExtractionMethod;
  sourceUrl?: string;
  cacheStatus?: CacheStatus;
}
