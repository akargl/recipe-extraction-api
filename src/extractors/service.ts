import type { RecipeCache } from "../cache/types.js";
import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import { classifyUrl, normalizeUrlForCache, parseHttpUrl } from "../utils/url.js";
import type { ExtractionResult } from "./types.js";
import type { VideoRecipeExtractor } from "./video.js";
import type { WebpageRecipeExtractor } from "./webpage.js";

export interface ExtractUrlOptions {
  language?: string;
  skipCache?: boolean;
}

export class RecipeExtractionService {
  private readonly inFlight = new Map<string, Promise<ExtractionResult>>();

  constructor(
    private readonly webpageExtractor: WebpageRecipeExtractor,
    private readonly videoExtractor: VideoRecipeExtractor,
    private readonly llmExtractor: LlmRecipeExtractor,
    private readonly cache?: RecipeCache,
  ) {}

  async extractFromUrl(url: string, options?: ExtractUrlOptions): Promise<ExtractionResult> {
    const parsedUrl = parseHttpUrl(url);
    const cacheKey = normalizeUrlForCache(parsedUrl);
    const skipCache = options?.skipCache === true;

    if (this.cache && !skipCache) {
      const cached = await this.readCacheSafe(cacheKey);
      if (cached) {
        return {
          recipe: cached.recipe,
          method: cached.method,
          ...(cached.sourceUrl !== undefined ? { sourceUrl: cached.sourceUrl } : {}),
          cacheStatus: "hit",
        };
      }

      const existing = this.inFlight.get(cacheKey);
      if (existing) {
        const sharedResult = await existing;
        return {
          ...sharedResult,
          cacheStatus: "hit",
        };
      }
    }

    const extractPromise = this.runUrlExtraction(parsedUrl, cacheKey, options?.language);

    if (this.cache && !skipCache) {
      this.inFlight.set(cacheKey, extractPromise);
    }

    try {
      const result = await extractPromise;
      if (!this.cache) {
        return result;
      }
      return {
        ...result,
        cacheStatus: skipCache ? "bypass" : "miss",
      };
    } finally {
      if (this.inFlight.get(cacheKey) === extractPromise) {
        this.inFlight.delete(cacheKey);
      }
    }
  }

  private async runUrlExtraction(
    parsedUrl: URL,
    cacheKey: string,
    language?: string,
  ): Promise<ExtractionResult> {
    const kind = classifyUrl(parsedUrl);
    const result =
      kind === "youtube" || kind === "instagram"
        ? await this.videoExtractor.extract(
            parsedUrl,
            language !== undefined ? { language } : undefined,
          )
        : await this.webpageExtractor.extract(parsedUrl);

    if (this.cache) {
      await this.writeCacheSafe(cacheKey, parsedUrl.href, result);
    }

    return result;
  }

  private async readCacheSafe(cacheKey: string) {
    if (!this.cache) return undefined;
    try {
      return await this.cache.get(cacheKey);
    } catch (err) {
      console.warn(`Recipe cache read failed for "${cacheKey}":`, err);
      return undefined;
    }
  }

  private async writeCacheSafe(
    cacheKey: string,
    originalUrl: string,
    result: ExtractionResult,
  ): Promise<void> {
    if (!this.cache) return;
    const keysToStore = new Set<string>([cacheKey]);

    if (result.sourceUrl !== undefined) {
      try {
        const sourceKey = normalizeUrlForCache(parseHttpUrl(result.sourceUrl));
        keysToStore.add(sourceKey);
      } catch {
        // Ignore non-HTTP or unparseable source URLs for secondary cache aliasing.
      }
    }

    for (const key of keysToStore) {
      try {
        await this.cache.set(key, originalUrl, result);
      } catch (err) {
        console.warn(`Recipe cache write failed for "${key}":`, err);
      }
    }
  }

  async extractFromText(text: string): Promise<ExtractionResult> {
    const assessment = await this.llmExtractor.extract({
      content: text,
      inputKind: "plain-text",
    });

    if (!assessment.hasRecipe || !assessment.recipe) {
      throw new AppError(
        "NO_RECIPE_FOUND",
        assessment.reason ?? "Could not extract a recipe from the provided text.",
        422,
      );
    }

    return {
      recipe: assessment.recipe,
      method: "text-llm",
    };
  }
}
