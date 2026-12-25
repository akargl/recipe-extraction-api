import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);

class MockD1PreparedStatement {
  private readonly boundParams: SQLInputValue[];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    params: SQLInputValue[] = [],
  ) {
    this.boundParams = params;
  }

  bind(...values: unknown[]): MockD1PreparedStatement {
    return new MockD1PreparedStatement(this.db, this.sql, values as SQLInputValue[]);
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.boundParams) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    const res = this.db.prepare(this.sql).run(...this.boundParams);
    return {
      success: true,
      meta: { changes: Number(res.changes) },
    };
  }

  async all<T = unknown>(): Promise<{ success: true; results: T[]; meta: { changes: number } }> {
    const rows = this.db.prepare(this.sql).all(...this.boundParams) as T[];
    return {
      success: true,
      results: rows,
      meta: { changes: 0 },
    };
  }
}

export interface TestD1Database {
  db: D1Database;
  raw: DatabaseSync;
  close: () => void;
}

/**
 * Real SQLite-backed D1Database test harness running the production `0001_initial.sql` migration.
 */
export function createTestD1Database(): TestD1Database {
  const raw = new DatabaseSync(":memory:");
  const migrationFiles = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    raw.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"));
  }

  const db = {
    prepare(query: string) {
      return new MockD1PreparedStatement(raw, query);
    },
    async batch(statements: MockD1PreparedStatement[]) {
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
    async exec(query: string) {
      raw.exec(query);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return {
    db,
    raw,
    close: () => raw.close(),
  };
}
