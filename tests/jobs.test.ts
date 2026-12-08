import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { SqliteRecipeCache } from "../src/cache/sqlite-recipe-cache.js";
import { loadConfig } from "../src/config.js";
import { AppError } from "../src/errors.js";
import { RecipeExtractionService } from "../src/extractors/service.js";
import type { ExtractionResult } from "../src/extractors/types.js";
import { VideoRecipeExtractor } from "../src/extractors/video.js";
import { WebpageRecipeExtractor } from "../src/extractors/webpage.js";
import type { MediaDownloader, VideoMetadata } from "../src/extractors/ytdlp.js";
import { LocalExtractionJobQueue } from "../src/jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "../src/jobs/sqlite-job-store.js";
import type { ExtractionJobQueue, JobSnapshot } from "../src/jobs/types.js";
import { LlmRecipeExtractor } from "../src/llm/recipe-extractor.js";
import type { Transcriber } from "../src/transcription/types.js";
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

interface ParsedSseEvent {
  id?: string;
  event?: string;
  data: string;
}

function parseSseStream(raw: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    let id: string | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];

    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("id:")) {
        id = line.slice(3).trim();
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length > 0) {
      events.push({
        ...(id !== undefined ? { id } : {}),
        ...(event !== undefined ? { event } : {}),
        data: dataLines.join("\n"),
      });
    }
  }

  return events;
}

function createSampleResult(name: string, sourceUrl = "https://example.com/recipe"): ExtractionResult {
  return {
    recipe: {
      "@context": "https://schema.org",
      "@type": "Recipe",
      name,
      url: sourceUrl,
      recipeIngredient: ["200g flour", "100ml milk"],
      recipeInstructions: [{ "@type": "HowToStep", text: "Mix and cook." }],
    },
    method: "json-ld",
    sourceUrl,
  };
}

function createMockLlm(handler: (userPrompt: string) => unknown): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-model",
    doGenerate: async ({ prompt }) => {
      const userText = prompt
        .filter((m) => m.role === "user")
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");

      return {
        content: [{ type: "text", text: JSON.stringify(handler(userText)) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: 10,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 10,
            text: undefined,
            reasoning: undefined,
          },
        },
        warnings: [],
      };
    },
  });
}

async function waitForTerminalJob(
  app: ReturnType<typeof createApp>,
  jobId: string,
): Promise<JobSnapshot> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const res = await app.request(`/jobs/${jobId}`);
    expect(res.status).toBe(200);
    const job = (await res.json()) as JobSnapshot;
    if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for job "${jobId}"`);
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDbPath(filename = "jobs.sqlite"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "recipe-jobs-test-"));
  tempDirs.push(dir);
  return join(dir, "nested", filename);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("SqliteJobQueueStore", () => {
  it("persists jobs across restarts and recovers interrupted running jobs", async () => {
    const dbPath = await makeTempDbPath();
    let now = 1_700_000_000_000;

    const first = new SqliteJobQueueStore({ dbPath, now: () => now });
    const e1 = first.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/a",
        normalizedUrl: "https://example.com/a",
      },
      dedupeKey: "anon::https://example.com/a",
      maxQueueSize: 10,
    });
    const e2 = first.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/b",
        normalizedUrl: "https://example.com/b",
      },
      dedupeKey: "anon::https://example.com/b",
      maxQueueSize: 10,
    });
    expect(e1.kind).toBe("enqueued");
    expect(e2.kind).toBe("enqueued");
    if (e1.kind !== "enqueued" || e2.kind !== "enqueued") throw new Error("unexpected");

    // Queue positions are 1-based FIFO within lane
    expect(first.getQueuePosition(e1.job.id, "webpage")).toBe(1);
    expect(first.getQueuePosition(e2.job.id, "webpage")).toBe(2);

    // Claim job 1 (simulating in-flight crash)
    const claimed = first.claimNext("webpage");
    expect(claimed?.id).toBe(e1.job.id);
    expect(claimed?.attempts).toBe(1);
    expect(first.getQueuePosition(e2.job.id, "webpage")).toBe(1);
    first.close();

    // Re-open after simulated crash: attempt 1 < maxAttempts (2) -> re-queued
    now += 10_000;
    const second = new SqliteJobQueueStore({ dbPath, now: () => now });
    cleanups.push(() => second.close());

    const recovery1 = second.recoverInterrupted(2);
    expect(recovery1.requeued).toHaveLength(1);
    expect(recovery1.requeued[0]?.id).toBe(e1.job.id);
    expect(recovery1.requeued[0]?.status).toBe("queued");
    expect(recovery1.failed).toHaveLength(0);

    // Claim again -> attempts becomes 2, then crash recovery with maxAttempts=2 fails it
    const reclaimed = second.claimNext("webpage");
    expect(reclaimed?.id).toBe(e1.job.id);
    expect(reclaimed?.attempts).toBe(2);

    const recovery2 = second.recoverInterrupted(2);
    expect(recovery2.requeued).toHaveLength(0);
    expect(recovery2.failed).toHaveLength(1);
    expect(recovery2.failed[0]?.id).toBe(e1.job.id);
    expect(recovery2.failed[0]?.status).toBe("failed");
    expect(recovery2.failed[0]?.error?.code).toBe("INTERNAL_ERROR");
  });

  it("enforces global and per-lane backpressure, deduplication, and expiration pruning", () => {
    let now = 1_000;
    const store = new SqliteJobQueueStore({ dbPath: ":memory:", now: () => now });
    cleanups.push(() => store.close());

    const first = store.enqueue({
      ownerId: "anon",
      lane: "video",
      input: {
        kind: "url",
        url: "https://youtu.be/abc",
        normalizedUrl: "https://www.youtube.com/watch?v=abc",
      },
      dedupeKey: "anon::https://www.youtube.com/watch?v=abc::auto",
      maxQueueSize: 2,
      maxLaneQueueSize: 1,
    });
    expect(first.kind).toBe("enqueued");

    // Deduplicated URL does not consume another queue slot even when lane cap is reached
    const deduped = store.enqueue({
      ownerId: "anon",
      lane: "video",
      input: {
        kind: "url",
        url: "https://www.youtube.com/watch?v=abc",
        normalizedUrl: "https://www.youtube.com/watch?v=abc",
      },
      dedupeKey: "anon::https://www.youtube.com/watch?v=abc::auto",
      maxQueueSize: 2,
      maxLaneQueueSize: 1,
    });
    expect(deduped.kind).toBe("deduplicated");
    if (first.kind === "enqueued" && deduped.kind === "deduplicated") {
      expect(deduped.job.id).toBe(first.job.id);
    }

    // Distinct video job hits per-lane limit (1)
    const videoRejected = store.enqueue({
      ownerId: "anon",
      lane: "video",
      input: {
        kind: "url",
        url: "https://youtu.be/def",
        normalizedUrl: "https://www.youtube.com/watch?v=def",
      },
      dedupeKey: "anon::https://www.youtube.com/watch?v=def::auto",
      maxQueueSize: 2,
      maxLaneQueueSize: 1,
    });
    expect(videoRejected).toEqual({
      kind: "queue_full",
      scope: "lane",
      lane: "video",
      queued: 1,
      limit: 1,
    });

    // Webpage job still fits under global cap (2)
    const webpageAccepted = store.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/one",
        normalizedUrl: "https://example.com/one",
      },
      maxQueueSize: 2,
    });
    expect(webpageAccepted.kind).toBe("enqueued");

    // Next text job hits global cap (2)
    const globalRejected = store.enqueue({
      ownerId: "anon",
      lane: "text",
      input: { kind: "text", text: "200g flour" },
      maxQueueSize: 2,
    });
    expect(globalRejected).toEqual({
      kind: "queue_full",
      scope: "global",
      lane: "text",
      queued: 2,
      limit: 2,
    });

    // Complete webpage job at t=2000 and verify pruning only removes expired terminal jobs
    now = 2_000;
    const claimed = store.claimNext("webpage");
    expect(claimed).toBeDefined();
    store.complete(claimed!.id, createSampleResult("One"));

    expect(store.pruneExpired(1_999)).toBe(0);
    expect(store.pruneExpired(2_000)).toBe(1);
    expect(store.getById(claimed!.id)).toBeUndefined();
    // Active queued video job remains intact
    expect(store.getCounts().queued.video).toBe(1);
  });
});

describe("LocalExtractionJobQueue & Async /jobs/* HTTP API", () => {
  it("isolates per-lane concurrency (text, webpage, video) so slow videos do not block webpages or text", async () => {
    const videoGate1 = createDeferred<void>();
    const videoGate2 = createDeferred<void>();
    const webpageGate1 = createDeferred<void>();
    const webpageGate2 = createDeferred<void>();

    let activeVideos = 0;
    let maxActiveVideos = 0;
    let activeWebpages = 0;
    let maxActiveWebpages = 0;

    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => {
        if (url.includes("youtube.com")) {
          activeVideos += 1;
          maxActiveVideos = Math.max(maxActiveVideos, activeVideos);
          try {
            if (url.includes("vid1")) {
              await videoGate1.promise;
            } else {
              await videoGate2.promise;
            }
            return createSampleResult(`Video ${url}`, url);
          } finally {
            activeVideos -= 1;
          }
        }

        activeWebpages += 1;
        maxActiveWebpages = Math.max(maxActiveWebpages, activeWebpages);
        try {
          if (url.includes("page1")) {
            await webpageGate1.promise;
          } else {
            await webpageGate2.promise;
          }
          return createSampleResult(`Web ${url}`, url);
        } finally {
          activeWebpages -= 1;
        }
      }),
      extractFromText: vi.fn(async (text: string) => ({
        recipe: {
          "@context": "https://schema.org" as const,
          "@type": "Recipe" as const,
          name: `Text ${text}`,
          recipeIngredient: ["1 egg"],
        },
        method: "text-llm" as const,
      })),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 2, video: 1 },
      maxQueueSize: 20,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    // Submit 2 videos (video concurrency = 1 -> 1 running, 1 queued)
    const v1Res = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.youtube.com/watch?v=vid1" }),
    });
    const v2Res = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.youtube.com/watch?v=vid2" }),
    });
    expect(v1Res.status).toBe(202);
    expect(v2Res.status).toBe(202);
    const v1 = (await v1Res.json()) as JobSnapshot;
    const v2 = (await v2Res.json()) as JobSnapshot;
    expect(v1.lane).toBe("video");
    expect(v2.lane).toBe("video");

    // While videos are blocked, submit 2 webpages (webpage concurrency = 2 -> both run in parallel!)
    const w1Res = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/page1" }),
    });
    const w2Res = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/page2" }),
    });
    const w1 = (await w1Res.json()) as JobSnapshot;
    const w2 = (await w2Res.json()) as JobSnapshot;

    // Also submit a text job -> completes immediately even while videos & webpages are running!
    const t1Res = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Boil egg" }),
    });
    expect(t1Res.status).toBe(202);
    const t1 = (await t1Res.json()) as JobSnapshot;
    const t1Done = await waitForTerminalJob(app, t1.id);
    expect(t1Done.status).toBe("completed");
    expect(t1Done.result?.recipe.name).toBe("Text Boil egg");

    // Check live stats: video has 1 running + 1 queued; webpage has 2 running
    const stats = await queue.getStats();
    expect(stats.running.video).toBe(1);
    expect(stats.queued.video).toBe(1);
    expect(stats.running.webpage).toBe(2);
    expect(maxActiveVideos).toBe(1);
    expect(maxActiveWebpages).toBe(2);

    // Release webpages & videos
    webpageGate1.resolve();
    webpageGate2.resolve();
    videoGate1.resolve();
    videoGate2.resolve();

    const [w1Done, w2Done, v1Done, v2Done] = await Promise.all([
      waitForTerminalJob(app, w1.id),
      waitForTerminalJob(app, w2.id),
      waitForTerminalJob(app, v1.id),
      waitForTerminalJob(app, v2.id),
    ]);
    expect(w1Done.status).toBe("completed");
    expect(w2Done.status).toBe("completed");
    expect(v1Done.status).toBe("completed");
    expect(v2Done.status).toBe("completed");
    expect(maxActiveVideos).toBe(1);
    expect(maxActiveWebpages).toBe(2);
  });

  it("enforces backpressure with 503 QUEUE_FULL + Retry-After, while cache hits still return 200 immediately", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    cleanups.push(() => cache.close());
    cache.set(
      "https://example.com/cached-cake",
      "https://example.com/cached-cake",
      createSampleResult("Cached Cake", "https://example.com/cached-cake"),
    );

    const gate = createDeferred<void>();
    const llm = new LlmRecipeExtractor(createMockLlm(() => ({ hasRecipe: false, isComplete: false })));
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(
        llm,
        { timeoutMs: 1000, maxBytes: 1024 },
        async (url) => {
          await gate.promise;
          return {
            finalUrl: url.href,
            contentType: "text/html",
            html: `<html><head><script type="application/ld+json">
              {"@context":"https://schema.org","@type":"Recipe","name":"Slow Cake","recipeIngredient":["flour"]}
            </script></head></html>`,
          };
        },
      ),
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

    // webpage concurrency = 1, maxQueueSize = 1 -> 1 running + 1 queued is max capacity
    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 1,
      retryAfterSeconds: 7,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
        cache: { enabled: true, backend: "sqlite" },
      },
      enableLogger: false,
    });

    // Job 1 starts running immediately
    const r1 = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/slow-1" }),
    });
    expect(r1.status).toBe(202);

    // Job 2 occupies the single queued slot
    const r2 = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/slow-2" }),
    });
    expect(r2.status).toBe(202);
    const j2 = (await r2.json()) as JobSnapshot;
    expect(j2.queuePosition).toBe(1);

    // Job 3 is rejected by backpressure with 503 QUEUE_FULL + Retry-After
    const r3 = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/slow-3" }),
    });
    expect(r3.status).toBe(503);
    expect(r3.headers.get("retry-after")).toBe("7");
    const r3Body = await r3.json();
    expect(r3Body.error.code).toBe("QUEUE_FULL");

    // Duplicate of Job 2 is deduplicated and returns 202 pointing to Job 2 even when queue is full!
    const r2Dup = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/slow-2?utm_source=feed" }),
    });
    expect(r2Dup.status).toBe(202);
    expect(r2Dup.headers.get("x-job-deduplicated")).toBe("true");
    expect((await r2Dup.json()).id).toBe(j2.id);

    // Cached URL still returns 200 immediately even while queue is full!
    const cachedRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/cached-cake" }),
    });
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.headers.get("x-cache")).toBe("HIT");
    expect((await cachedRes.json()).result.recipe.name).toBe("Cached Cake");

    gate.resolve();
  });

  it("streams live video pipeline stages and terminal result over SSE on GET /jobs/:id/events", async () => {
    const startGate = createDeferred<void>();

    const metadata: VideoMetadata = {
      title: "Garlic Chickpeas",
      description: "Subscribe for more recipes!",
      uploader: "chef",
      webpageUrl: "https://www.youtube.com/watch?v=stream123",
      subtitles: [],
      automaticCaptions: [],
    };
    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(async () => {
        await startGate.promise;
        return metadata;
      }),
      downloadSubtitles: vi.fn(),
      downloadAudio: vi.fn(async () => "/tmp/fake-audio.mp4"),
    };
    const transcriber: Transcriber = {
      name: "mock-whisper",
      transcribe: vi.fn(async () => "Cook 400g chickpeas with garlic and olive oil."),
    };
    const llm = createMockLlm((prompt) => {
      if (prompt.includes("Source type: video-description")) {
        return { hasRecipe: false, isComplete: false, reason: "No recipe in bio" };
      }
      return {
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Garlic Chickpeas",
          recipeIngredient: ["400g chickpeas", "garlic", "olive oil"],
          instructionSections: [{ sectionName: null, steps: ["Cook chickpeas with garlic."] }],
        },
      };
    });

    const llmExtractor = new LlmRecipeExtractor(llm);
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llmExtractor, { timeoutMs: 1000, maxBytes: 1024 }),
      new VideoRecipeExtractor(
        new YtDlpVideoSourceProvider(downloader, transcriber),
        llmExtractor,
      ),
      llmExtractor,
    );

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      sseHeartbeatMs: 5_000,
      enableLogger: false,
    });

    const submitRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.youtube.com/watch?v=stream123" }),
    });
    expect(submitRes.status).toBe(202);
    const submitted = (await submitRes.json()) as JobSnapshot;

    // Start SSE subscription while job is paused at fetching_metadata
    const sseRes = await app.request(`/jobs/${submitted.id}/events`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("cache-control")).toContain("no-cache");

    // Release the pipeline and consume the SSE stream until completion closes it
    startGate.resolve();
    const rawStream = await sseRes.text();
    const events = parseSseStream(rawStream);

    expect(events[0]?.event).toBe("snapshot");
    const stages = events
      .filter((e) => e.event === "stage")
      .map((e) => (JSON.parse(e.data) as JobSnapshot).stage);
    expect(stages).toContain("downloading_audio");
    expect(stages).toContain("transcribing_audio");
    expect(stages).toContain("extracting_recipe");

    const terminal = events.at(-1);
    expect(terminal?.event).toBe("completed");
    const terminalJob = JSON.parse(terminal!.data) as JobSnapshot;
    expect(terminalJob.status).toBe("completed");
    expect(terminalJob.result?.method).toBe("video-audio-llm");
    expect(terminalJob.result?.recipe.name).toBe("Garlic Chickpeas");

    // Connecting to SSE after completion immediately emits completed and closes
    const replayRes = await app.request(`/jobs/${submitted.id}/events`);
    expect(replayRes.status).toBe(200);
    const replayEvents = parseSseStream(await replayRes.text());
    expect(replayEvents).toHaveLength(1);
    expect(replayEvents[0]?.event).toBe("completed");

    // Non-existent job returns 404 JSON on both GET /jobs/:id and GET /jobs/:id/events
    const missingStatus = await app.request("/jobs/job_missing");
    expect(missingStatus.status).toBe(404);
    const missingSse = await app.request("/jobs/job_missing/events");
    expect(missingSse.status).toBe(404);
    expect((await missingSse.json()).error.code).toBe("JOB_NOT_FOUND");
  });

  it("cancels queued and running jobs via DELETE /jobs/:id, aborts active work, and notifies SSE", async () => {
    const startedRunning = createDeferred<void>();
    const abortedSignal = createDeferred<void>();

    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (_url: string, options?: { signal?: AbortSignal }) => {
        startedRunning.resolve();
        await new Promise<void>((_, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              abortedSignal.resolve();
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
        return createSampleResult("Should Not Complete");
      }),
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
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    // Job 1 starts running
    const r1 = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/running-job" }),
    });
    const j1 = (await r1.json()) as JobSnapshot;
    await startedRunning.promise;

    // Job 2 sits queued behind Job 1
    const r2 = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/queued-job" }),
    });
    const j2 = (await r2.json()) as JobSnapshot;

    // Cancel queued Job 2 before it ever starts
    const cancelQ = await app.request(`/jobs/${j2.id}`, { method: "DELETE" });
    expect(cancelQ.status).toBe(200);
    expect((await cancelQ.json()).status).toBe("cancelled");

    // Idempotent second cancel returns 200
    const cancelQAgain = await app.request(`/jobs/${j2.id}`, { method: "DELETE" });
    expect(cancelQAgain.status).toBe(200);
    expect((await cancelQAgain.json()).status).toBe("cancelled");

    // Attach SSE to running Job 1, then cancel it
    const sseRes = await app.request(`/jobs/${j1.id}/events`);
    const cancelRunning = await app.request(`/jobs/${j1.id}`, { method: "DELETE" });
    expect(cancelRunning.status).toBe(200);
    expect((await cancelRunning.json()).status).toBe("cancelled");

    await abortedSignal.promise;
    const sseEvents = parseSseStream(await sseRes.text());
    expect(sseEvents.at(-1)?.event).toBe("cancelled");

    // Queued Job 2 was never executed
    expect(service.extractFromUrl).toHaveBeenCalledTimes(1);
  });

  it("returns 409 JOB_NOT_CANCELLABLE when attempting to cancel a completed job", async () => {
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => createSampleResult("Done", url)),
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
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    const submit = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/done" }),
    });
    const job = (await submit.json()) as JobSnapshot;
    await waitForTerminalJob(app, job.id);

    const cancelRes = await app.request(`/jobs/${job.id}`, { method: "DELETE" });
    expect(cancelRes.status).toBe(409);
    expect((await cancelRes.json()).error.code).toBe("JOB_NOT_CANCELLABLE");
  });

  it("handles graceful shutdown with open SSE stream and refunds attempt on shutdown-aborted jobs", async () => {
    const dbPath = await makeTempDbPath("shutdown-jobs.sqlite");
    const started = createDeferred<void>();

    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (_url: string, options?: { signal?: AbortSignal }) => {
        started.resolve();
        await new Promise<void>((_, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Shutdown abort", "AbortError")),
            { once: true },
          );
        });
        return createSampleResult("Never");
      }),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
      maxAttempts: 2,
    });

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      sseHeartbeatMs: 5_000,
      enableLogger: false,
    });

    const submit = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/in-flight" }),
    });
    const job = (await submit.json()) as JobSnapshot;
    await started.promise;

    // Open an SSE stream while the job is running
    const sseRes = await app.request(`/jobs/${job.id}/events`);
    expect(sseRes.status).toBe(200);
    const streamTextPromise = sseRes.text();

    // Close the queue: SSE stream must terminate promptly and running job must be re-queued
    await queue.close();
    const rawSse = await streamTextPromise;
    expect(parseSseStream(rawSse)[0]?.event).toBe("snapshot");
    expect(queue.getSubscriberCount()).toBe(0);

    // Rejects new submissions during/after shutdown with 503 SERVICE_UNAVAILABLE
    const afterShutdown = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "2 eggs" }),
    });
    expect(afterShutdown.status).toBe(503);
    expect((await afterShutdown.json()).error.code).toBe("SERVICE_UNAVAILABLE");

    // Reopen SQLite store: job is queued again with attempts refunded to 0
    const reopened = new SqliteJobQueueStore({ dbPath });
    cleanups.push(() => reopened.close());
    const persisted = reopened.getById(job.id);
    expect(persisted?.status).toBe("queued");
    expect(persisted?.attempts).toBe(0);
  });

  it("isolates video language variants and does not fail sibling job when one is cancelled", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    cleanups.push(() => cache.close());

    const enStarted = createDeferred<void>();
    const deGate = createDeferred<void>();

    const metadata: VideoMetadata = {
      title: "Pasta",
      description: "200g pasta, 1 tbsp olive oil. Boil pasta and toss with oil.",
      subtitles: [],
      automaticCaptions: [],
    };

    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(async (_url, signal) => {
        if (!enStarted.promise) return metadata;
        // First call blocks until aborted; second call waits on deGate
        if (vi.mocked(downloader.fetchMetadata).mock.calls.length === 1) {
          enStarted.resolve();
          await new Promise<void>((_, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        } else {
          await deGate.promise;
        }
        return metadata;
      }),
      downloadSubtitles: vi.fn(),
      downloadAudio: vi.fn(),
    };

    const llm = new LlmRecipeExtractor(
      createMockLlm(() => ({
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Pasta",
          recipeIngredient: ["200g pasta", "1 tbsp olive oil"],
          instructionSections: [{ sectionName: null, steps: ["Boil pasta and toss with oil."] }],
        },
      })),
    );
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llm, { timeoutMs: 1000, maxBytes: 1024 }),
      new VideoRecipeExtractor(
        new YtDlpVideoSourceProvider(downloader, { name: "mock", transcribe: vi.fn() }),
        llm,
      ),
      llm,
      cache,
    );

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 1, video: 2 },
      maxQueueSize: 10,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    const enRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.youtube.com/watch?v=lang123", language: "en" }),
    });
    const enJob = (await enRes.json()) as JobSnapshot;
    await enStarted.promise;

    const deRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.youtube.com/watch?v=lang123", language: "de" }),
    });
    const deJob = (await deRes.json()) as JobSnapshot;
    expect(deJob.id).not.toBe(enJob.id);

    // Cancel the English job; German job must still complete cleanly
    const cancelRes = await app.request(`/jobs/${enJob.id}`, { method: "DELETE" });
    expect(cancelRes.status).toBe(200);

    deGate.resolve();
    const deDone = await waitForTerminalJob(app, deJob.id);
    expect(deDone.status).toBe("completed");
    expect(deDone.result?.recipe.name).toBe("Pasta");
  });

  it("rejects private/local URLs at submit time without consuming a queue slot", async () => {
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(),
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
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    for (const badUrl of [
      "http://localhost:8080/recipe",
      "http://127.0.0.1/recipe",
      "http://169.254.169.254/latest/meta-data",
    ]) {
      const res = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: badUrl }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("INVALID_URL");
    }

    const stats = await queue.getStats();
    expect(stats.totalQueued).toBe(0);
    expect(stats.totalRunning).toBe(0);
    expect(service.extractFromUrl).not.toHaveBeenCalled();
  });

  it("returns 204 No Content on SSE reconnect with Last-Event-ID for terminal jobs and enforces subscriber caps", async () => {
    const gate = createDeferred<void>();
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => {
        if (url.includes("hold")) {
          await gate.promise;
        }
        return createSampleResult("Quick", url);
      }),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 2, video: 1 },
      maxQueueSize: 10,
      maxSubscribersPerJob: 1,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    // Terminal job + Last-Event-ID -> 204 No Content (stops EventSource reconnect loop)
    const quickRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/quick" }),
    });
    const quickJob = (await quickRes.json()) as JobSnapshot;
    await waitForTerminalJob(app, quickJob.id);

    const reconnectRes = await app.request(`/jobs/${quickJob.id}/events`, {
      headers: { "Last-Event-ID": `${quickJob.id}:terminal` },
    });
    expect(reconnectRes.status).toBe(204);

    // Subscriber cap per job: 1st subscriber succeeds, 2nd returns 503 SERVICE_UNAVAILABLE
    const holdRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/hold" }),
    });
    const holdJob = (await holdRes.json()) as JobSnapshot;

    const sub1 = await app.request(`/jobs/${holdJob.id}/events`);
    expect(sub1.status).toBe(200);

    const sub2 = await app.request(`/jobs/${holdJob.id}/events`);
    expect(sub2.status).toBe(503);
    expect((await sub2.json()).error.code).toBe("SERVICE_UNAVAILABLE");

    gate.resolve();
    await sub1.text();
    expect(queue.getSubscriberCount()).toBe(0);
  });

  it("handles store write/claim errors gracefully without unhandled rejections", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => consoleErrorSpy.mockRestore());

    const realStore = new SqliteJobQueueStore({ dbPath: ":memory:" });
    const failingComplete = vi.spyOn(realStore, "complete").mockImplementation(() => {
      throw new Error("Simulated SQLITE_BUSY on complete");
    });

    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async (url: string) => createSampleResult("Ok", url)),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: realStore,
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
    });
    cleanups.push(() => queue.close());

    const result = await queue.submitUrl({ url: "https://example.com/store-err" });
    expect(result.kind).toBe("enqueued");

    // Wait briefly for worker to run and hit the mocked store.complete error
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(failingComplete).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it("works cleanly with any custom ExtractionJobQueue implementation (swappable interface)", async () => {
    const customJob: JobSnapshot = {
      id: "ext_123",
      lane: "text",
      status: "queued",
      stage: "queued",
      queuePosition: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      statusUrl: "/jobs/ext_123",
      eventsUrl: "/jobs/ext_123/events",
    };

    const customQueue: ExtractionJobQueue = {
      backend: "custom-external",
      start: vi.fn(),
      submitUrl: vi.fn(async () => {
        throw new AppError("QUEUE_FULL", "External broker full", 503, {
          headers: { "Retry-After": "12" },
        });
      }),
      submitText: vi.fn(async () => ({
        kind: "enqueued",
        job: customJob,
        deduplicated: false,
      })),
      getJob: vi.fn(async (id) => (id === "ext_123" ? customJob : undefined)),
      cancelJob: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      getStats: vi.fn(async () => ({
        backend: "custom-external",
        concurrency: { text: 3, webpage: 5, video: 2 },
        maxQueueSize: 500,
        queued: { text: 1, webpage: 0, video: 0 },
        running: { text: 0, webpage: 0, video: 0 },
        totalQueued: 1,
        totalRunning: 0,
      })),
      close: vi.fn(async () => {}),
    };

    const app = createApp({
      jobQueue: customQueue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    const health = await app.request("/health");
    expect((await health.json()).jobs.backend).toBe("custom-external");

    const submitText = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "2 eggs" }),
    });
    expect(submitText.status).toBe(202);
    expect((await submitText.json()).id).toBe("ext_123");

    const submitUrl = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/x" }),
    });
    expect(submitUrl.status).toBe(503);
    expect(submitUrl.headers.get("retry-after")).toBe("12");
  });

  it("returns canonical sourceUrl on queued, completed, and reopened legacy persisted jobs", async () => {
    const dbPath = await makeTempDbPath("canonical-jobs.sqlite");
    const gate = createDeferred<void>();
    const dirtyIgUrl =
      "https://www.instagram.com/reel/Dez7g_wTlum/?utm_source=ig_web_copy_link&cnvx=abc&avpt=xyz";
    const canonicalIgUrl = "https://www.instagram.com/reel/Dez7g_wTlum/";

    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async () => {
        await gate.promise;
        return createSampleResult("Reel Cake", dirtyIgUrl);
      }),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
    });

    const app = createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    // Submitted job snapshot immediately exposes canonical sourceUrl
    const submitRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: dirtyIgUrl }),
    });
    expect(submitRes.status).toBe(202);
    const accepted = (await submitRes.json()) as JobSnapshot;
    expect(accepted.sourceUrl).toBe(canonicalIgUrl);

    // Completed job snapshot canonicalizes result.sourceUrl and matching recipe.url too
    gate.resolve();
    const completed = await waitForTerminalJob(app, accepted.id);
    expect(completed.status).toBe("completed");
    expect(completed.sourceUrl).toBe(canonicalIgUrl);
    expect(completed.result?.sourceUrl).toBe(canonicalIgUrl);
    expect(completed.result?.recipe.url).toBe(canonicalIgUrl);

    await queue.close();

    // Reopen SQLite database with the persisted legacy un-canonicalized result row
    const reopenedQueue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
    });
    cleanups.push(() => reopenedQueue.close());

    const reopenedApp = createApp({
      jobQueue: reopenedQueue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });

    const reopenedRes = await reopenedApp.request(`/jobs/${accepted.id}`);
    expect(reopenedRes.status).toBe(200);
    const reopenedJob = (await reopenedRes.json()) as JobSnapshot;
    expect(reopenedJob.sourceUrl).toBe(canonicalIgUrl);
    expect(reopenedJob.result?.sourceUrl).toBe(canonicalIgUrl);
    expect(reopenedJob.result?.recipe.url).toBe(canonicalIgUrl);
  });

  it("loads job queue configuration defaults, overrides, and rejects invalid lane caps", () => {
    const defaults = loadConfig({});
    expect(defaults.jobs).toEqual({
      dbPath: expect.stringMatching(/data\/recipe-jobs\.sqlite$/),
      concurrency: { text: 2, webpage: 4, video: 1 },
      maxQueueSize: 100,
      retentionMs: 24 * 60 * 60 * 1000,
      maxAttempts: 2,
      retryAfterSeconds: 5,
      sseHeartbeatMs: 15_000,
    });

    const custom = loadConfig({
      JOBS_DB_PATH: ":memory:",
      JOBS_CONCURRENCY_TEXT: "3",
      JOBS_CONCURRENCY_WEBPAGE: "6",
      JOBS_CONCURRENCY_VIDEO: "2",
      JOBS_MAX_QUEUE_SIZE: "250",
      JOBS_MAX_QUEUE_SIZE_VIDEO: "10",
      JOBS_RETENTION_MS: "3600000",
      JOBS_MAX_ATTEMPTS: "4",
      JOBS_RETRY_AFTER_SECONDS: "15",
      JOBS_SSE_HEARTBEAT_MS: "10000",
    });
    expect(custom.jobs).toEqual({
      dbPath: ":memory:",
      concurrency: { text: 3, webpage: 6, video: 2 },
      maxQueueSize: 250,
      maxQueueSizePerLane: { video: 10 },
      retentionMs: 3_600_000,
      maxAttempts: 4,
      retryAfterSeconds: 15,
      sseHeartbeatMs: 10_000,
    });

    expect(() =>
      loadConfig({
        JOBS_MAX_QUEUE_SIZE: "10",
        JOBS_MAX_QUEUE_SIZE_VIDEO: "25",
      }),
    ).toThrow(/JOBS_MAX_QUEUE_SIZE_VIDEO/);
  });
});
