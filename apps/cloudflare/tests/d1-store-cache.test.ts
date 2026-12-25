import type { ExtractionResult } from "@recipe-extraction/core/edge";
import { afterEach, describe, expect, it } from "vitest";
import { D1RecipeCache } from "../src/cache/d1-recipe-cache.js";
import { D1JobStore } from "../src/jobs/d1-job-store.js";
import { createTestD1Database, type TestD1Database } from "./helpers/mock-d1.js";

const dbs: TestD1Database[] = [];

function setupDb(): TestD1Database {
  const testDb = createTestD1Database();
  dbs.push(testDb);
  return testDb;
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()?.close();
  }
});

const SAMPLE_RESULT: ExtractionResult = {
  recipe: {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name: "Crispy Waffles",
    url: "https://example.com/waffles",
    recipeIngredient: ["200g flour", "2 eggs"],
    recipeInstructions: [{ "@type": "HowToStep", text: "Mix and cook." }],
  },
  method: "json-ld",
  sourceUrl: "https://example.com/waffles",
};

describe("D1RecipeCache", () => {
  it("stores, reads, aliases via setMany, respects TTL, and avoids write amplification on reads", async () => {
    const { db } = setupDb();
    let nowMs = 1_000_000;
    const cache = new D1RecipeCache({ db, ttlMs: 10_000, now: () => nowMs });

    await cache.setMany([
      {
        cacheKey: "https://example.com/waffles?ref=1",
        originalUrl: "https://example.com/waffles?ref=1",
        result: SAMPLE_RESULT,
      },
      {
        cacheKey: "https://example.com/waffles",
        originalUrl: "https://example.com/waffles?ref=1",
        result: SAMPLE_RESULT,
      },
    ]);

    const hit = await cache.get("https://example.com/waffles");
    expect(hit?.recipe.name).toBe("Crispy Waffles");
    // Does not increment hit_count on read (preserves D1 free-tier write quota)
    expect(hit?.hitCount).toBe(0);

    // Expires after TTL
    nowMs += 15_000;
    expect(await cache.get("https://example.com/waffles")).toBeUndefined();

    // Prunes remaining expired alias
    const pruned = await cache.pruneExpired();
    expect(pruned).toBe(1);
  });

  it("self-heals corrupt recipe JSON rows on read", async () => {
    const { db, raw } = setupDb();
    const cache = new D1RecipeCache({ db });
    raw
      .prepare(
        `INSERT INTO recipe_cache
          (cache_key, original_url, source_url, method, recipe_json, created_at, updated_at, last_accessed_at, hit_count)
         VALUES ('k1', 'https://example.com/bad', NULL, 'json-ld', '{not-json', 1, 1, 1, 0)`,
      )
      .run();

    expect(await cache.get("k1")).toBeUndefined();
    const remaining = raw.prepare("SELECT COUNT(*) AS count FROM recipe_cache").get() as {
      count: number;
    };
    expect(remaining.count).toBe(0);
  });
});

describe("D1JobStore", () => {
  it("enqueues, deduplicates per owner, enforces global & per-lane caps, and tracks lifecycle", async () => {
    const { db } = setupDb();
    let seq = 0;
    let nowMs = 5_000;
    const store = new D1JobStore({
      db,
      now: () => nowMs,
      generateId: () => `job_${++seq}`,
    });

    const first = await store.enqueue({
      ownerId: "key:app:user:alice",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/soup",
        normalizedUrl: "https://example.com/soup",
      },
      dedupeKey: "key:app:user:alice::https://example.com/soup",
      maxQueueSize: 2,
      maxLaneQueueSize: 1,
    });
    expect(first.kind).toBe("enqueued");
    if (first.kind !== "enqueued") throw new Error("expected enqueued");

    // Same owner + same dedupeKey coalesces
    const dup = await store.enqueue({
      ownerId: "key:app:user:alice",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/soup",
        normalizedUrl: "https://example.com/soup",
      },
      dedupeKey: "key:app:user:alice::https://example.com/soup",
      maxQueueSize: 2,
      maxLaneQueueSize: 1,
    });
    expect(dup.kind).toBe("deduplicated");
    if (dup.kind !== "deduplicated") throw new Error("expected deduplicated");
    expect(dup.job.id).toBe(first.job.id);

    // Different owner hits webpage lane cap (1)
    const laneFull = await store.enqueue({
      ownerId: "key:app:user:bob",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/soup",
        normalizedUrl: "https://example.com/soup",
      },
      dedupeKey: "key:app:user:bob::https://example.com/soup",
      maxQueueSize: 2,
      maxLaneQueueSize: 1,
    });
    expect(laneFull.kind).toBe("queue_full");
    if (laneFull.kind === "queue_full") {
      expect(laneFull.scope).toBe("lane");
    }

    // Running -> stage -> complete
    await store.setWorkflowInstanceId(first.job.id, "wf_inst_1");
    const running = await store.markRunning(first.job.id, "wf_inst_1");
    expect(running?.status).toBe("running");
    expect(running?.workflowInstanceId).toBe("wf_inst_1");

    const staged = await store.updateStage(first.job.id, "fetching_page", "Fetching");
    expect(staged?.stage).toBe("fetching_page");

    nowMs += 2_000;
    const completed = await store.complete(first.job.id, SAMPLE_RESULT);
    expect(completed?.status).toBe("completed");
    expect(completed?.result?.recipe.name).toBe("Crispy Waffles");

    // Cannot cancel completed job
    const cancelCompleted = await store.cancel(first.job.id, "key:app:user:alice");
    expect(cancelCompleted?.kind).toBe("not_cancellable");

    // Cross-owner isolation
    expect(await store.getById(first.job.id, "key:app:user:bob")).toBeUndefined();

    // Prune expired terminal jobs
    const pruned = await store.pruneExpired(nowMs + 1);
    expect(pruned).toBe(1);
  });

  it("returns workflowInstanceId on cancel and prevents completed overwrite after cancel", async () => {
    const { db } = setupDb();
    const store = new D1JobStore({ db });

    const res = await store.enqueue({
      ownerId: "anon",
      lane: "text",
      input: { kind: "text", text: "2 eggs, butter" },
      maxQueueSize: 10,
    });
    if (res.kind !== "enqueued") throw new Error("expected enqueued");

    await store.markRunning(res.job.id, "wf_cancel_test");
    const cancelled = await store.cancel(res.job.id, "anon");
    expect(cancelled?.kind).toBe("cancelled");
    if (cancelled?.kind === "cancelled") {
      expect(cancelled.wasRunning).toBe(true);
      expect(cancelled.workflowInstanceId).toBe("wf_cancel_test");
    }

    // Late workflow completion must not overwrite cancelled state
    expect(await store.complete(res.job.id, SAMPLE_RESULT)).toBeUndefined();
    expect((await store.getById(res.job.id))?.status).toBe("cancelled");

    // Lightweight status signature respects ownerId and reflects current status
    const sig = await store.getStatusSignature(res.job.id, "anon");
    expect(sig).toMatchObject({ status: "cancelled", stage: "cancelled" });
    expect(await store.getStatusSignature(res.job.id, "other-owner")).toBeUndefined();
  });
});
