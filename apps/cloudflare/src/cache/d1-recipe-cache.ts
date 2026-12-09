import {
  EXTRACTION_METHODS,
  type CachedRecipeEntry,
  type ExtractionMethod,
  type ExtractionResult,
  type RecipeCache,
  type SchemaOrgRecipe,
} from "@recipe-extraction/core/edge";

export interface D1RecipeCacheOptions {
  db: D1Database;
  /** Optional TTL in milliseconds. 0 or undefined disables automatic expiration. */
  ttlMs?: number;
  now?: () => number;
}

interface RawCacheRow {
  cache_key: string;
  original_url: string;
  source_url: string | null;
  method: string;
  recipe_json: string;
  created_at: number;
  updated_at: number;
  last_accessed_at: number;
  hit_count: number;
}

const VALID_METHODS = new Set<string>(EXTRACTION_METHODS);

function isExtractionMethod(value: string): value is ExtractionMethod {
  return VALID_METHODS.has(value);
}

function isSchemaOrgRecipe(value: unknown): value is SchemaOrgRecipe {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record["@context"] === "https://schema.org" &&
    record["@type"] === "Recipe" &&
    typeof record.name === "string" &&
    record.name.length > 0
  );
}

/**
 * Cloudflare D1 implementation of RecipeCache.
 * Intentionally skips per-read `hit_count` UPDATE writes to preserve D1's 100k writes/day free-tier quota.
 */
export class D1RecipeCache implements RecipeCache {
  readonly backend = "d1";

  private readonly db: D1Database;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: D1RecipeCacheOptions) {
    this.db = options.db;
    this.ttlMs = options.ttlMs ?? 0;
    this.now = options.now ?? Date.now;
  }

  async get(cacheKey: string): Promise<CachedRecipeEntry | undefined> {
    const row = await this.db
      .prepare(
        `SELECT
          cache_key,
          original_url,
          source_url,
          method,
          recipe_json,
          created_at,
          updated_at,
          last_accessed_at,
          hit_count
        FROM recipe_cache
        WHERE cache_key = ?`,
      )
      .bind(cacheKey)
      .first<RawCacheRow>();

    if (!row) {
      return undefined;
    }

    const nowMs = this.now();
    if (this.ttlMs > 0 && nowMs - row.updated_at >= this.ttlMs) {
      await this.deleteIfVersionMatches(cacheKey, row.updated_at);
      return undefined;
    }

    if (!isExtractionMethod(row.method)) {
      await this.deleteIfVersionMatches(cacheKey, row.updated_at);
      return undefined;
    }

    let parsedRecipe: unknown;
    try {
      parsedRecipe = JSON.parse(row.recipe_json);
    } catch {
      await this.deleteIfVersionMatches(cacheKey, row.updated_at);
      return undefined;
    }

    if (!isSchemaOrgRecipe(parsedRecipe)) {
      await this.deleteIfVersionMatches(cacheKey, row.updated_at);
      return undefined;
    }

    const entry: CachedRecipeEntry = {
      cacheKey: row.cache_key,
      originalUrl: row.original_url,
      method: row.method,
      recipe: parsedRecipe,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at,
      hitCount: row.hit_count,
    };
    if (row.source_url !== null) {
      entry.sourceUrl = row.source_url;
    }
    return entry;
  }

  async set(cacheKey: string, originalUrl: string, result: ExtractionResult): Promise<void> {
    await this.setMany([{ cacheKey, originalUrl, result }]);
  }

  async setMany(
    entries: Array<{ cacheKey: string; originalUrl: string; result: ExtractionResult }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    const nowMs = this.now();
    const stmt = this.db.prepare(
      `INSERT INTO recipe_cache (
        cache_key,
        original_url,
        source_url,
        method,
        recipe_json,
        created_at,
        updated_at,
        last_accessed_at,
        hit_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(cache_key) DO UPDATE SET
        original_url = excluded.original_url,
        source_url = excluded.source_url,
        method = excluded.method,
        recipe_json = excluded.recipe_json,
        updated_at = excluded.updated_at,
        last_accessed_at = excluded.last_accessed_at,
        hit_count = 0`,
    );

    const bound = entries.map(({ cacheKey, originalUrl, result }) =>
      stmt.bind(
        cacheKey,
        originalUrl,
        result.sourceUrl ?? null,
        result.method,
        JSON.stringify(result.recipe),
        nowMs,
        nowMs,
        nowMs,
      ),
    );

    if (bound.length === 1) {
      await bound[0]!.run();
    } else {
      await this.db.batch(bound);
    }
  }

  async delete(cacheKey: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM recipe_cache WHERE cache_key = ?")
      .bind(cacheKey)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  private async deleteIfVersionMatches(cacheKey: string, updatedAt: number): Promise<void> {
    await this.db
      .prepare("DELETE FROM recipe_cache WHERE cache_key = ? AND updated_at = ?")
      .bind(cacheKey, updatedAt)
      .run();
  }

  async clear(): Promise<void> {
    await this.db.prepare("DELETE FROM recipe_cache").run();
  }

  async pruneExpired(): Promise<number> {
    if (this.ttlMs <= 0) return 0;
    const cutoff = this.now() - this.ttlMs;
    const res = await this.db
      .prepare("DELETE FROM recipe_cache WHERE updated_at <= ?")
      .bind(cutoff)
      .run();
    return Number(res.meta?.changes ?? 0);
  }

  close(): void {
    // D1 bindings are managed by the Workers runtime.
  }
}
