import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  EXTRACTION_METHODS,
  type ExtractionMethod,
  type ExtractionResult,
} from "../extractors/types.js";
import type { SchemaOrgRecipe } from "../schema/recipe.js";
import type { CachedRecipeEntry, RecipeCache } from "./types.js";

export interface SqliteRecipeCacheOptions {
  /** Path to the SQLite database file, or ":memory:" for an in-memory database. */
  dbPath: string;
  /** Optional TTL in milliseconds. 0 or undefined disables automatic expiration. */
  ttlMs?: number;
  /** Clock function for deterministic testing (defaults to Date.now). */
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

export class SqliteRecipeCache implements RecipeCache {
  readonly backend = "sqlite";

  private readonly db: DatabaseSync;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly selectStmt: StatementSync;
  private readonly touchStmt: StatementSync;
  private readonly upsertStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly clearStmt: StatementSync;
  private readonly pruneStmt: StatementSync;
  private readonly countStmt: StatementSync;
  private closed = false;

  constructor(options: SqliteRecipeCacheOptions) {
    this.ttlMs = options.ttlMs ?? 0;
    this.now = options.now ?? Date.now;

    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(options.dbPath);
    if (options.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS recipe_cache (
        cache_key TEXT PRIMARY KEY,
        original_url TEXT NOT NULL,
        source_url TEXT,
        method TEXT NOT NULL,
        recipe_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_recipe_cache_updated_at
        ON recipe_cache (updated_at);
    `);

    this.selectStmt = this.db.prepare(`
      SELECT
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
      WHERE cache_key = ?
    `);

    this.touchStmt = this.db.prepare(`
      UPDATE recipe_cache
      SET last_accessed_at = ?, hit_count = hit_count + 1
      WHERE cache_key = ?
    `);

    this.upsertStmt = this.db.prepare(`
      INSERT INTO recipe_cache (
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
        hit_count = 0
    `);

    this.deleteStmt = this.db.prepare("DELETE FROM recipe_cache WHERE cache_key = ?");
    this.clearStmt = this.db.prepare("DELETE FROM recipe_cache");
    this.pruneStmt = this.db.prepare("DELETE FROM recipe_cache WHERE updated_at <= ?");
    this.countStmt = this.db.prepare("SELECT COUNT(*) AS count FROM recipe_cache");
  }

  get(cacheKey: string): CachedRecipeEntry | undefined {
    const row = this.selectStmt.get(cacheKey) as RawCacheRow | undefined;
    if (!row) {
      return undefined;
    }

    const nowMs = this.now();
    if (this.ttlMs > 0 && nowMs - row.updated_at >= this.ttlMs) {
      this.deleteStmt.run(cacheKey);
      return undefined;
    }

    if (!isExtractionMethod(row.method)) {
      this.deleteStmt.run(cacheKey);
      return undefined;
    }

    let parsedRecipe: unknown;
    try {
      parsedRecipe = JSON.parse(row.recipe_json);
    } catch {
      this.deleteStmt.run(cacheKey);
      return undefined;
    }

    if (!isSchemaOrgRecipe(parsedRecipe)) {
      this.deleteStmt.run(cacheKey);
      return undefined;
    }

    this.touchStmt.run(nowMs, cacheKey);

    const entry: CachedRecipeEntry = {
      cacheKey: row.cache_key,
      originalUrl: row.original_url,
      method: row.method,
      recipe: parsedRecipe,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: nowMs,
      hitCount: row.hit_count + 1,
    };
    if (row.source_url !== null) {
      entry.sourceUrl = row.source_url;
    }

    return entry;
  }

  set(cacheKey: string, originalUrl: string, result: ExtractionResult): void {
    const nowMs = this.now();
    const recipeJson = JSON.stringify(result.recipe);
    this.upsertStmt.run(
      cacheKey,
      originalUrl,
      result.sourceUrl ?? null,
      result.method,
      recipeJson,
      nowMs,
      nowMs,
      nowMs,
    );
  }

  delete(cacheKey: string): boolean {
    const res = this.deleteStmt.run(cacheKey);
    return Number(res.changes) > 0;
  }

  clear(): void {
    this.clearStmt.run();
  }

  pruneExpired(): number {
    if (this.ttlMs <= 0) {
      return 0;
    }
    const cutoff = this.now() - this.ttlMs;
    const res = this.pruneStmt.run(cutoff);
    return Number(res.changes);
  }

  size(): number {
    const row = this.countStmt.get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
