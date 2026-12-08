import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { parseApiKeysEnv } from "../src/auth/api-key.js";
import { SqliteRecipeCache } from "../src/cache/sqlite-recipe-cache.js";
import { loadConfig } from "../src/config.js";
import { RecipeExtractionService } from "../src/extractors/service.js";
import type { ExtractionResult } from "../src/extractors/types.js";
import { VideoRecipeExtractor } from "../src/extractors/video.js";
import { WebpageRecipeExtractor } from "../src/extractors/webpage.js";
import { LocalExtractionJobQueue } from "../src/jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "../src/jobs/sqlite-job-store.js";
import type { JobSnapshot } from "../src/jobs/types.js";
import { LlmRecipeExtractor } from "../src/llm/recipe-extractor.js";
import { YtDlpVideoSourceProvider } from "../src/video/ytdlp-provider.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createSampleResult(name: string, sourceUrl = "https://example.com/cake"): ExtractionResult {
  return {
    recipe: {
      "@context": "https://schema.org",
      "@type": "Recipe",
      name,
      url: sourceUrl,
      recipeIngredient: ["200g flour"],
      recipeInstructions: [{ "@type": "HowToStep", text: "Bake." }],
    },
    method: "json-ld",
    sourceUrl,
  };
}

function createUnusedLlm(): LlmRecipeExtractor {
  const model = new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-model",
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify({ hasRecipe: false, isComplete: false }) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: {
          total: 1,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: 1,
          text: undefined,
          reasoning: undefined,
        },
      },
      warnings: [],
    }),
  });
  return new LlmRecipeExtractor(model);
}

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("API key authentication & X-User-Id owner isolation", () => {
  it("enforces API key auth on /jobs/* while keeping GET /health public", async () => {
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => createSampleResult("Pie", url)),
      extractFromText: vi.fn(async () => ({
        recipe: {
          "@context": "https://schema.org" as const,
          "@type": "Recipe" as const,
          name: "Toast",
          recipeIngredient: ["bread"],
        },
        method: "text-llm" as const,
      })),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      auth: {
        enabled: true,
        apiKeys: [
          { id: "web-backend", secret: "secret-web-token-123456" },
          { id: "cli", secret: "secret-cli-token-654321" },
        ],
      },
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    // /health stays accessible without credentials and reports auth.enabled
    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect((await health.json()).auth).toEqual({ enabled: true });

    // Missing key -> 401 UNAUTHORIZED + WWW-Authenticate: Bearer
    const unauthUrl = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/pie" }),
    });
    expect(unauthUrl.status).toBe(401);
    expect(unauthUrl.headers.get("www-authenticate")).toBe("Bearer");
    expect((await unauthUrl.json()).error.code).toBe("UNAUTHORIZED");

    // Invalid X-User-Id without valid API key still returns 401 (auth runs before header validation)
    const unauthBadUser = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": "bad:user:id",
      },
      body: JSON.stringify({ text: "bread" }),
    });
    expect(unauthBadUser.status).toBe(401);

    // Wrong key -> 401
    const wrongKey = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-secret-value-1234",
      },
      body: JSON.stringify({ text: "bread" }),
    });
    expect(wrongKey.status).toBe(401);

    // Conflicting Authorization and X-API-Key headers -> 401
    const conflicting = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-web-token-123456",
        "X-API-Key": "secret-cli-token-654321",
      },
      body: JSON.stringify({ text: "bread" }),
    });
    expect(conflicting.status).toBe(401);

    // Non-Bearer Authorization scheme -> 401 even if X-API-Key is present
    const nonBearer = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic dXNlcjpwYXNz",
        "X-API-Key": "secret-web-token-123456",
      },
      body: JSON.stringify({ text: "bread" }),
    });
    expect(nonBearer.status).toBe(401);

    // Valid lowercase bearer + matching X-API-Key -> 202
    const bearerRes = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "bearer secret-web-token-123456",
        "X-API-Key": "secret-web-token-123456",
      },
      body: JSON.stringify({ text: "bread" }),
    });
    expect(bearerRes.status).toBe(202);
    const bearerJob = (await bearerRes.json()) as JobSnapshot;

    // Valid X-API-Key header alone -> 200 on own job
    const pollOwn = await app.request(`/jobs/${bearerJob.id}`, {
      headers: { "X-API-Key": "secret-web-token-123456" },
    });
    expect(pollOwn.status).toBe(200);

    // Invalid X-User-Id values (colon, empty, >128 chars) -> 400 INVALID_REQUEST
    for (const invalidUserId of ["user:with:colon", "   ", "a".repeat(129)]) {
      const badUserId = await app.request("/jobs/extract/text", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-web-token-123456",
          "X-User-Id": invalidUserId,
        },
        body: JSON.stringify({ text: "bread" }),
      });
      expect(badUserId.status).toBe(400);
      expect((await badUserId.json()).error.code).toBe("INVALID_REQUEST");
    }
  });

  it("isolates jobs across API keys and X-User-Id values so one user cannot view, stream, or cancel another's job", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    cleanups.push(() => cache.close());

    const aliceStarted = createDeferred<void>();
    const releaseAll = createDeferred<void>();
    let fetchCalls = 0;

    const fetcher = vi.fn(async (url: URL, opts: { signal?: AbortSignal }) => {
      fetchCalls += 1;
      const callNum = fetchCalls;
      if (callNum === 1) {
        aliceStarted.resolve();
      }
      await new Promise<void>((resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        void releaseAll.promise.then(() => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });

      return {
        finalUrl: url.href,
        contentType: "text/html",
        html: `<html><head><script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Recipe","name":"Shared Cake","recipeIngredient":["flour"]}
        </script></head></html>`,
      };
    });

    const llm = createUnusedLlm();
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llm, { timeoutMs: 2000, maxBytes: 1024 }, fetcher),
      new VideoRecipeExtractor(
        new YtDlpVideoSourceProvider(
          { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
          { name: "mock", transcribe: vi.fn() },
        ),
        llm,
      ),
      llm,
      cache,
    );

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 4, video: 1 },
      maxQueueSize: 20,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      auth: {
        enabled: true,
        apiKeys: [
          { id: "web", secret: "web-secret-token-111111" },
          { id: "other", secret: "other-secret-token-2222" },
        ],
      },
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    const aliceHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer web-secret-token-111111",
      "X-User-Id": "alice",
    };
    const bobHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer web-secret-token-111111",
      "X-User-Id": "bob",
    };
    const serviceOnlyHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer web-secret-token-111111",
    };
    const otherKeyHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer other-secret-token-2222",
      "X-User-Id": "alice",
    };

    // 1. Alice submits URL -> gets job_alice
    const aliceRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ url: "https://example.com/shared-cake" }),
    });
    expect(aliceRes.status).toBe(202);
    const aliceJob = (await aliceRes.json()) as JobSnapshot;
    await aliceStarted.promise;

    // 2. Alice submits the SAME URL again -> deduplicates onto her own job!
    const aliceDup = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ url: "https://example.com/shared-cake?utm_source=ref" }),
    });
    expect(aliceDup.status).toBe(202);
    expect(aliceDup.headers.get("x-job-deduplicated")).toBe("true");
    expect((await aliceDup.json()).id).toBe(aliceJob.id);

    // 3. Bob (same API key, different X-User-Id) submits the SAME URL -> gets his OWN job ID!
    const bobRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({ url: "https://example.com/shared-cake" }),
    });
    expect(bobRes.status).toBe(202);
    expect(bobRes.headers.get("x-job-deduplicated")).toBeNull();
    const bobJob = (await bobRes.json()) as JobSnapshot;
    expect(bobJob.id).not.toBe(aliceJob.id);

    // 4. Bob cannot read, stream, or cancel Alice's job (all return 404 JOB_NOT_FOUND)
    expect((await app.request(`/jobs/${aliceJob.id}`, { headers: bobHeaders })).status).toBe(404);
    expect((await app.request(`/jobs/${aliceJob.id}/events`, { headers: bobHeaders })).status).toBe(
      404,
    );
    expect(
      (await app.request(`/jobs/${aliceJob.id}`, { method: "DELETE", headers: bobHeaders })).status,
    ).toBe(404);

    // Confirm Bob's DELETE did NOT affect Alice's job (still running!)
    const aliceStillRunning = await app.request(`/jobs/${aliceJob.id}`, { headers: aliceHeaders });
    expect(aliceStillRunning.status).toBe(200);
    expect(((await aliceStillRunning.json()) as JobSnapshot).status).toBe("running");

    // 5. Same key WITHOUT X-User-Id and different key WITH same X-User-Id cannot access Alice's job
    expect((await app.request(`/jobs/${aliceJob.id}`, { headers: serviceOnlyHeaders })).status).toBe(
      404,
    );
    expect((await app.request(`/jobs/${aliceJob.id}`, { headers: otherKeyHeaders })).status).toBe(
      404,
    );

    // 6. Alice CAN open her own SSE stream and cancel her own job
    const aliceSse = await app.request(`/jobs/${aliceJob.id}/events`, { headers: aliceHeaders });
    expect(aliceSse.status).toBe(200);
    expect(aliceSse.headers.get("content-type")).toContain("text/event-stream");

    const cancelAlice = await app.request(`/jobs/${aliceJob.id}`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    expect(cancelAlice.status).toBe(200);
    expect((await cancelAlice.json()).status).toBe("cancelled");
    expect(await aliceSse.text()).toContain("event: cancelled");

    // 7. Bob's job is NOT cancelled and completes cleanly!
    releaseAll.resolve();

    const deadline = Date.now() + 3000;
    let bobFinal: JobSnapshot | undefined;
    while (Date.now() < deadline) {
      const r = await app.request(`/jobs/${bobJob.id}`, { headers: bobHeaders });
      expect(r.status).toBe(200);
      bobFinal = (await r.json()) as JobSnapshot;
      if (bobFinal.status === "completed" || bobFinal.status === "failed") break;
      await new Promise((res) => setTimeout(res, 10));
    }
    expect(bobFinal?.status).toBe("completed");
    expect(bobFinal?.result?.recipe.name).toBe("Shared Cake");
  });

  it("scopes X-User-Id isolation even when auth is disabled (anon vs anon:user:x)", async () => {
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => createSampleResult("Cake", url)),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      auth: { enabled: false, apiKeys: [] },
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    const userRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-User-Id": "alice" },
      body: JSON.stringify({ url: "https://example.com/cake" }),
    });
    expect(userRes.status).toBe(202);
    const job = (await userRes.json()) as JobSnapshot;

    // Anonymous caller without X-User-Id cannot read alice's job
    expect((await app.request(`/jobs/${job.id}`)).status).toBe(404);
    // Caller with matching X-User-Id can read it
    expect(
      (await app.request(`/jobs/${job.id}`, { headers: { "X-User-Id": "alice" } })).status,
    ).toBe(200);
  });

  it("does not miss terminal completion during subscribe() when job completes mid-snapshot", async () => {
    const store = new SqliteJobQueueStore({ dbPath: ":memory:" });
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => createSampleResult("Race Cake", url)),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    // Pause autoStart so we can deterministically complete the job inside getQueuePosition()
    const queue = new LocalExtractionJobQueue({
      store,
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
      autoStart: false,
    });
    cleanups.push(() => queue.close());

    const submitted = await queue.submitUrl({
      url: "https://example.com/race-cake",
      ownerId: "key:web",
    });
    expect(submitted.kind).toBe("enqueued");
    if (submitted.kind !== "enqueued") throw new Error("unexpected");

    // Simulate job completing asynchronously between initial getById and snapshot creation
    const origGetById = store.getById.bind(store);
    let getCalls = 0;
    vi.spyOn(store, "getById").mockImplementation((id, ownerId) => {
      getCalls += 1;
      if (getCalls === 2) {
        // Right before the post-registration re-read, transition job to completed
        store.claimNext("webpage");
        store.complete(id, createSampleResult("Race Cake", "https://example.com/race-cake"));
      }
      return origGetById(id, ownerId);
    });

    const events: unknown[] = [];
    const sub = await queue.subscribe(submitted.job.id, (ev) => events.push(ev), {
      ownerId: "key:web",
    });
    expect(sub?.snapshot.status).toBe("completed");
    expect(queue.getSubscriberCount()).toBe(0);
  });

  it("migrates legacy SQLite job tables (missing owner_id, old index, unprefixed dedupe_key) atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recipe-jobs-migrate-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.sqlite");

    // Create a pre-owner_id schema with the old index and an unprefixed dedupe_key
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE extraction_jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        lane TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT NOT NULL,
        stage_detail TEXT,
        input_json TEXT NOT NULL,
        dedupe_key TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        result_json TEXT,
        error_json TEXT
      ) STRICT;

      CREATE INDEX idx_extraction_jobs_dedupe_active
        ON extraction_jobs (dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');
    `);
    legacyDb
      .prepare(
        `INSERT INTO extraction_jobs (id, lane, status, stage, input_json, dedupe_key, attempts, created_at, updated_at)
         VALUES ('job_legacy', 'webpage', 'queued', 'queued',
                 '{"kind":"url","url":"https://example.com/old","normalizedUrl":"https://example.com/old"}',
                 'https://example.com/old', 0, 1000, 1000)`,
      )
      .run();
    legacyDb.close();

    const store = new SqliteJobQueueStore({ dbPath });
    cleanups.push(() => store.close());

    const migrated = store.getById("job_legacy");
    expect(migrated?.id).toBe("job_legacy");
    expect(migrated?.ownerId).toBe("anon");
    expect(migrated?.dedupeKey).toBe("anon::https://example.com/old");
    expect(store.getById("job_legacy", "key:other")).toBeUndefined();
    expect(store.getById("job_legacy", "anon")?.id).toBe("job_legacy");

    // Re-enqueuing the same URL under anon deduplicates onto the migrated job
    const deduped = store.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/old",
        normalizedUrl: "https://example.com/old",
      },
      dedupeKey: "anon::https://example.com/old",
      maxQueueSize: 10,
    });
    expect(deduped.kind).toBe("deduplicated");
    if (deduped.kind === "deduplicated") {
      expect(deduped.job.id).toBe("job_legacy");
    }

    // Verify old index was replaced with the new owner-scoped index
    const inspectDb = new DatabaseSync(dbPath);
    const indexes = inspectDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'extraction_jobs'")
      .all() as Array<{ name: string }>;
    inspectDb.close();
    const indexNames = indexes.map((i) => i.name);
    expect(indexNames).not.toContain("idx_extraction_jobs_dedupe_active");
    expect(indexNames).toContain("idx_extraction_jobs_owner_dedupe_active");
  });

  it("parses API_KEYS and AUTH_ENABLED config with strict validation", () => {
    // Default (no keys): auth disabled
    const defaults = loadConfig({});
    expect(defaults.auth).toEqual({ enabled: false, apiKeys: [] });

    // API_KEYS provided without AUTH_ENABLED -> automatically enabled
    const autoEnabled = loadConfig({
      API_KEYS: "web-backend:secret-token-123456, cli_tool:secret:with:colons:1234",
    });
    expect(autoEnabled.auth).toEqual({
      enabled: true,
      apiKeys: [
        { id: "web-backend", secret: "secret-token-123456" },
        { id: "cli_tool", secret: "secret:with:colons:1234" },
      ],
    });

    // AUTH_ENABLED=false overrides presence of API_KEYS
    const explicitlyDisabled = loadConfig({
      AUTH_ENABLED: "false",
      API_KEYS: "web:secret-token-123456",
    });
    expect(explicitlyDisabled.auth.enabled).toBe(false);

    // AUTH_ENABLED=true without API_KEYS fails closed
    expect(() => loadConfig({ AUTH_ENABLED: "true" })).toThrow(/AUTH_ENABLED is true/);

    // Invalid AUTH_ENABLED values fail closed
    expect(() => loadConfig({ AUTH_ENABLED: "TRUE" })).toThrow(/Invalid configuration/);

    // Invalid API_KEYS formats fail closed
    expect(() => parseApiKeysEnv(",")).toThrow(/contains no valid/);
    expect(() => parseApiKeysEnv(" , , ")).toThrow(/contains no valid/);
    expect(() => parseApiKeysEnv("no-colon-secret-12345")).toThrow(/expected "<keyId>:<secret>"/);
    expect(() => parseApiKeysEnv("web:too-short")).toThrow(/at least 16 characters/);
    expect(() => parseApiKeysEnv("dup:secret-value-111111,dup:secret-value-222222")).toThrow(
      /Duplicate API key ID/,
    );
    expect(() => parseApiKeysEnv("a:same-secret-1234567,b:same-secret-1234567")).toThrow(
      /Duplicate API key secret/,
    );
    expect(() => parseApiKeysEnv("bad id:secret-value-123456")).toThrow(/Invalid API key ID/);
  });
});
