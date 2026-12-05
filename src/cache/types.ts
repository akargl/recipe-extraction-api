import type { ExtractionMethod, ExtractionResult } from "../extractors/types.js";
import type { SchemaOrgRecipe } from "../schema/recipe.js";

export interface CachedRecipeEntry {
  cacheKey: string;
  originalUrl: string;
  sourceUrl?: string;
  method: ExtractionMethod;
  recipe: SchemaOrgRecipe;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number;
  hitCount: number;
}

export interface RecipeCache {
  readonly backend: string;
  get(cacheKey: string): CachedRecipeEntry | undefined | Promise<CachedRecipeEntry | undefined>;
  set(cacheKey: string, originalUrl: string, result: ExtractionResult): void | Promise<void>;
  delete(cacheKey: string): boolean | Promise<boolean>;
  clear(): void | Promise<void>;
  close(): void | Promise<void>;
}
