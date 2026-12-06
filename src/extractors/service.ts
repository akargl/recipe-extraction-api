import type { RecipeCache } from "../cache/types.js";
import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import {
  canonicalizeSourceUrl,
  classifyUrl,
  normalizeUrlForCache,
  parseHttpUrl,
} from "../utils/url.js";
import type { ExtractionResult, StageCallback } from "./types.js";
import type { VideoRecipeExtractor } from "./video.js";
import type { WebpageRecipeExtractor } from "./webpage.js";

export interface ExtractUrlOptions {
  language?: string;
  skipCache?: boolean;
  onStage?: StageCallback;
  signal?: AbortSignal;
}

export interface ExtractTextOptions {
  onStage?: StageCallback;
  signal?: AbortSignal;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR")
  );
}

function resolveCanonicalSourceWithFallback(
  candidate: string | undefined,
  fallbackUrl: URL,
): string {
  if (candidate !== undefined) {
    try {
      return canonicalizeSourceUrl(candidate);
    } catch {
      // Fall back to a valid canonicalized fallback URL if stored provenance is invalid.
    }
  }
  return canonicalizeSourceUrl(fallbackUrl);
}

function canonicalizeUrlExtractionResult(
  result: ExtractionResult,
  fallbackUrl: URL,
): ExtractionResult {
  const previousSourceUrl = result.sourceUrl;
  const canonicalSource = resolveCanonicalSourceWithFallback(previousSourceUrl, fallbackUrl);

  const recipe =
    previousSourceUrl !== undefined &&
    result.recipe.url === previousSourceUrl &&
    canonicalSource !== previousSourceUrl
      ? { ...result.recipe, url: canonicalSource }
      : result.recipe;

  if (recipe === result.recipe && canonicalSource === result.sourceUrl) {
    return result;
  }

  return {
    ...result,
    recipe,
    sourceUrl: canonicalSource,
  };
}

export class RecipeExtractionService {
  private readonly inFlight = new Map<string, Promise<ExtractionResult>>();

  constructor(
    private readonly webpageExtractor: WebpageRecipeExtractor,
    private readonly videoExtractor: VideoRecipeExtractor,
    private readonly llmExtractor: LlmRecipeExtractor,
    private readonly cache?: RecipeCache,
  ) {}

  async getCachedUrl(url: string | URL): Promise<ExtractionResult | undefined> {
    if (!this.cache) {
      return undefined;
    }
    const parsedUrl = typeof url === "string" ? parseHttpUrl(url) : url;
    const cacheKey = normalizeUrlForCache(parsedUrl);
    const cached = await this.readCacheSafe(cacheKey);
    if (!cached) {
      return undefined;
    }

    let fallbackUrl = parsedUrl;
    if (cached.originalUrl) {
      try {
        fallbackUrl = parseHttpUrl(cached.originalUrl);
      } catch {
        // Keep parsedUrl as fallback if stored originalUrl is invalid.
      }
    }

    return canonicalizeUrlExtractionResult(
      {
        recipe: cached.recipe,
        method: cached.method,
        ...(cached.sourceUrl !== undefined ? { sourceUrl: cached.sourceUrl } : {}),
        cacheStatus: "hit",
      },
      fallbackUrl,
    );
  }

  async extractFromUrl(url: string, options?: ExtractUrlOptions): Promise<ExtractionResult> {
    const parsedUrl = parseHttpUrl(url);
    const cacheKey = normalizeUrlForCache(parsedUrl);
    const urlKind = classifyUrl(parsedUrl);
    const inFlightKey =
      urlKind === "youtube" || urlKind === "instagram"
        ? `${cacheKey}::${options?.language ?? "auto"}`
        : cacheKey;
    const skipCache = options?.skipCache === true;

    if (this.cache && !skipCache) {
      const cached = await this.getCachedUrl(parsedUrl);
      if (cached) {
        return cached;
      }

      const existing = this.inFlight.get(inFlightKey);
      if (existing) {
        try {
          const sharedResult = await existing;
          return {
            ...sharedResult,
            cacheStatus: "hit",
          };
        } catch (err) {
          // If the original caller aborted their request while this caller is still active,
          // fall through and execute a fresh extraction instead of failing this caller.
          if (isAbortError(err) && !options?.signal?.aborted) {
            // Fall through to fresh extraction below.
          } else {
            throw err;
          }
        }
      }
    }

    options?.signal?.throwIfAborted();
    const extractPromise = this.runUrlExtraction(parsedUrl, cacheKey, options);

    if (this.cache && !skipCache) {
      this.inFlight.set(inFlightKey, extractPromise);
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
      if (this.inFlight.get(inFlightKey) === extractPromise) {
        this.inFlight.delete(inFlightKey);
      }
    }
  }

  private async runUrlExtraction(
    parsedUrl: URL,
    cacheKey: string,
    options?: ExtractUrlOptions,
  ): Promise<ExtractionResult> {
    const kind = classifyUrl(parsedUrl);
    const rawResult =
      kind === "youtube" || kind === "instagram"
        ? await this.videoExtractor.extract(
            parsedUrl,
            options?.language !== undefined ||
              options?.onStage !== undefined ||
              options?.signal !== undefined
              ? {
                  ...(options?.language !== undefined ? { language: options.language } : {}),
                  ...(options?.onStage !== undefined ? { onStage: options.onStage } : {}),
                  ...(options?.signal !== undefined ? { signal: options.signal } : {}),
                }
              : undefined,
          )
        : await this.webpageExtractor.extract(
            parsedUrl,
            options?.onStage !== undefined || options?.signal !== undefined
              ? {
                  ...(options?.onStage !== undefined ? { onStage: options.onStage } : {}),
                  ...(options?.signal !== undefined ? { signal: options.signal } : {}),
                }
              : undefined,
          );

    const result = canonicalizeUrlExtractionResult(rawResult, parsedUrl);

    if (this.cache && !options?.signal?.aborted) {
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

  async extractFromText(text: string, options?: ExtractTextOptions): Promise<ExtractionResult> {
    options?.signal?.throwIfAborted();
    options?.onStage?.("extracting_recipe", "Extracting recipe from plain text");
    const assessment = await this.llmExtractor.extract({
      content: text,
      inputKind: "plain-text",
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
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
