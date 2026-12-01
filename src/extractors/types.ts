import type { SchemaOrgRecipe } from "../schema/recipe.js";

export type ExtractionMethod =
  | "json-ld"
  | "microdata"
  | "webpage-llm"
  | "text-llm"
  | "video-description-llm"
  | "video-subtitles-llm"
  | "video-audio-llm";

export interface ExtractionResult {
  recipe: SchemaOrgRecipe;
  method: ExtractionMethod;
  sourceUrl?: string;
}
