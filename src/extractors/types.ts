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

export type CacheStatus = "hit" | "miss" | "bypass";

export interface ExtractionResult {
  recipe: SchemaOrgRecipe;
  method: ExtractionMethod;
  sourceUrl?: string;
  cacheStatus?: CacheStatus;
}
