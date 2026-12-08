import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { LlmRecipeExtractor } from "../src/llm/recipe-extractor.js";
import { LocalExtractionJobQueue } from "../src/jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "../src/jobs/sqlite-job-store.js";
import type { JobSnapshot } from "../src/jobs/types.js";
import type { Transcriber } from "../src/transcription/types.js";
import { YtDlpVideoSourceProvider } from "../src/video/ytdlp-provider.js";

const tempDirs: string[] = [];

async function makeTempDbPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "recipe-cache-test-"));
  tempDirs.push(dir);
  return join(dir, "nested", "cache.sqlite");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createSampleResult(name: string, sourceUrl = "https://example.com/cake"): ExtractionResult {
  return {
    recipe: {
      "@context": "https://schema.org",
      "@type": "Recipe",
      name,
      url: sourceUrl,
      recipeIngredient: ["200g flour", "100g sugar"],
      recipeInstructions: [{ "@type": "HowToStep", text: "Mix and bake." }],
    },
    method: "webpage-llm",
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

describe("SqliteRecipeCache", () => {
  it("persists entries to disk across restarts and tracks hits", async () => {
    const dbPath = await makeTempDbPath();
    let now = 1_700_000_000_000;

    const firstInstance = new SqliteRecipeCache({ dbPath, now: () => now });
    firstInstance.set(
      "https://example.com/cake",
      "https://example.com/cake/",
      createSampleResult("Vegan Gugelhupf"),
    );
    expect(firstInstance.size()).toBe(1);
    firstInstance.close();

    now += 5_000;
    const secondInstance = new SqliteRecipeCache({ dbPath, now: () => now });
    const entry = secondInstance.get("https://example.com/cake");
    expect(entry).toBeDefined();
    expect(entry?.recipe.name).toBe("Vegan Gugelhupf");
    expect(entry?.method).toBe("webpage-llm");
    expect(entry?.sourceUrl).toBe("https://example.com/cake");
    expect(entry?.hitCount).toBe(1);
    expect(entry?.createdAt).toBe(1_700_000_000_000);
    expect(entry?.lastAccessedAt).toBe(1_700_000_005_000);

    const secondRead = secondInstance.get("https://example.com/cake");
    expect(secondRead?.hitCount).toBe(2);

    // Updating overwrites recipe & updatedAt while preserving createdAt
    now += 10_000;
    secondInstance.set(
      "https://example.com/cake",
      "https://example.com/cake",
      createSampleResult("Updated Gugelhupf"),
    );
    const updated = secondInstance.get("https://example.com/cake");
    expect(updated?.recipe.name).toBe("Updated Gugelhupf");
    expect(updated?.createdAt).toBe(1_700_000_000_000);
    expect(updated?.updatedAt).toBe(1_700_000_015_000);
    expect(updated?.hitCount).toBe(1);

    expect(secondInstance.delete("https://example.com/cake")).toBe(true);
    expect(secondInstance.delete("https://example.com/cake")).toBe(false);
    expect(secondInstance.size()).toBe(0);
    secondInstance.close();
  });

  it("expires entries when ttlMs is configured and prunes them", () => {
    let now = 10_000;
    const cache = new SqliteRecipeCache({ dbPath: ":memory:", ttlMs: 1_000, now: () => now });

    cache.set("https://example.com/a", "https://example.com/a", createSampleResult("Recipe A"));
    cache.set("https://example.com/b", "https://example.com/b", createSampleResult("Recipe B"));

    now = 10_999;
    expect(cache.get("https://example.com/a")?.recipe.name).toBe("Recipe A");

    now = 11_000;
    // Direct get expires and removes entry A
    expect(cache.get("https://example.com/a")).toBeUndefined();
    // pruneExpired removes remaining expired entry B
    expect(cache.pruneExpired()).toBe(1);
    expect(cache.size()).toBe(0);

    cache.close();
  });

  it("evicts corrupt rows instead of throwing", async () => {
    const dbPath = await makeTempDbPath();
    const cache = new SqliteRecipeCache({ dbPath });
    cache.set("https://example.com/bad", "https://example.com/bad", createSampleResult("Valid"));
    cache.close();

    // Corrupt recipe_json directly in SQLite
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare("UPDATE recipe_cache SET recipe_json = ? WHERE cache_key = ?")
      .run("{not valid json", "https://example.com/bad");
    rawDb.close();

    const reopened = new SqliteRecipeCache({ dbPath });
    expect(reopened.get("https://example.com/bad")).toBeUndefined();
    expect(reopened.size()).toBe(0);
    reopened.close();
  });
});

describe("RecipeExtractionService caching", () => {
  it("caches video extractions across URL variants and avoids re-downloading, transcribing, and LLM calls", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    try {
      const metadata: VideoMetadata = {
        title: "Garlic Chickpeas",
        description: "Watch the video for the full recipe!",
        uploader: "chef",
        webpageUrl: "https://www.youtube.com/watch?v=bG8KpOvN5V8",
        subtitles: [],
        automaticCaptions: [],
      };
      const downloader: MediaDownloader = {
        fetchMetadata: vi.fn(async () => metadata),
        downloadSubtitles: vi.fn(),
        downloadAudio: vi.fn(async () => "/tmp/fake-audio.mp4"),
      };
      const transcriber: Transcriber = {
        name: "mock-whisper",
        transcribe: vi.fn(async () => "Fry 400g chickpeas with garlic and olive oil for 10 minutes."),
      };
      let version = 1;
      const llm = createMockLlm((prompt) => {
        if (prompt.includes("Source type: video-description")) {
          return { hasRecipe: false, isComplete: false, reason: "Teaser only" };
        }
        return {
          hasRecipe: true,
          isComplete: true,
          recipe: {
            name: `Garlic Chickpeas v${version}`,
            recipeIngredient: ["400g chickpeas", "garlic", "olive oil"],
            instructionSections: [
              { sectionName: null, steps: ["Fry chickpeas with garlic and olive oil for 10 minutes."] },
            ],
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
        cache,
      );

      // 1st call: MISS -> runs yt-dlp + whisper + LLM
      const first = await service.extractFromUrl("https://youtu.be/bG8KpOvN5V8?si=share123");
      expect(first.cacheStatus).toBe("miss");
      expect(first.method).toBe("video-audio-llm");
      expect(first.recipe.name).toBe("Garlic Chickpeas v1");
      expect(downloader.fetchMetadata).toHaveBeenCalledTimes(1);
      expect(downloader.downloadAudio).toHaveBeenCalledTimes(1);
      expect(transcriber.transcribe).toHaveBeenCalledTimes(1);
      const llmCallsAfterFirst = llm.doGenerateCalls.length;

      // 2nd call with different URL form: HIT -> zero downloads, transcriptions, or LLM calls
      const second = await service.extractFromUrl(
        "https://www.youtube.com/watch?v=bG8KpOvN5V8&t=12s",
      );
      expect(second.cacheStatus).toBe("hit");
      expect(second.method).toBe("video-audio-llm");
      expect(second.recipe.name).toBe("Garlic Chickpeas v1");
      expect(downloader.fetchMetadata).toHaveBeenCalledTimes(1);
      expect(downloader.downloadAudio).toHaveBeenCalledTimes(1);
      expect(transcriber.transcribe).toHaveBeenCalledTimes(1);
      expect(llm.doGenerateCalls).toHaveLength(llmCallsAfterFirst);

      // 3rd call with skipCache: true -> BYPASS, forces fresh processing & updates cache
      version = 2;
      const refreshed = await service.extractFromUrl(
        "https://www.youtube.com/watch?v=bG8KpOvN5V8",
        { skipCache: true },
      );
      expect(refreshed.cacheStatus).toBe("bypass");
      expect(refreshed.recipe.name).toBe("Garlic Chickpeas v2");
      expect(downloader.fetchMetadata).toHaveBeenCalledTimes(2);
      expect(downloader.downloadAudio).toHaveBeenCalledTimes(2);
      expect(transcriber.transcribe).toHaveBeenCalledTimes(2);

      // 4th call: HIT returns refreshed v2
      const afterRefresh = await service.extractFromUrl("https://youtu.be/bG8KpOvN5V8");
      expect(afterRefresh.cacheStatus).toBe("hit");
      expect(afterRefresh.recipe.name).toBe("Garlic Chickpeas v2");
      expect(downloader.fetchMetadata).toHaveBeenCalledTimes(2);
    } finally {
      cache.close();
    }
  });

  it("caches redirected final sourceUrl as well and preserves existing cache if a skipCache refresh fails", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    try {
      let shouldFail = false;
      const fetcher = vi.fn(async () => {
        if (shouldFail) {
          throw new AppError("FETCH_FAILED", "Upstream error", 502);
        }
        return {
          finalUrl: "https://www.example.com/canonical-cake/",
          contentType: "text/html",
          html: `<html><head><script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Recipe",
              "name": "Canonical Cake",
              "recipeIngredient": ["100g sugar"],
              "recipeInstructions": [{ "@type": "HowToStep", "text": "Bake." }]
            }
          </script></head></html>`,
        };
      });

      const llmExtractor = new LlmRecipeExtractor(
        createMockLlm(() => ({ hasRecipe: false, isComplete: false })),
      );
      const service = new RecipeExtractionService(
        new WebpageRecipeExtractor(llmExtractor, { timeoutMs: 1000, maxBytes: 1024 }, fetcher),
        new VideoRecipeExtractor(
          new YtDlpVideoSourceProvider(
            { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
            { name: "mock", transcribe: vi.fn() },
          ),
          llmExtractor,
        ),
        llmExtractor,
        cache,
      );

      // First call via short/redirect URL
      const first = await service.extractFromUrl("https://example.com/short-cake?utm_source=test");
      expect(first.cacheStatus).toBe("miss");
      expect(first.sourceUrl).toBe("https://www.example.com/canonical-cake/");
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Subsequent call directly to canonical final URL hits cache
      const viaCanonical = await service.extractFromUrl("https://www.example.com/canonical-cake/");
      expect(viaCanonical.cacheStatus).toBe("hit");
      expect(viaCanonical.recipe.name).toBe("Canonical Cake");
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Failing skipCache refresh should throw without wiping the previously cached recipe
      shouldFail = true;
      await expect(
        service.extractFromUrl("https://www.example.com/canonical-cake/", { skipCache: true }),
      ).rejects.toThrow("Upstream error");

      const stillCached = await service.extractFromUrl("https://www.example.com/canonical-cake/");
      expect(stillCached.cacheStatus).toBe("hit");
      expect(stillCached.recipe.name).toBe("Canonical Cake");
    } finally {
      cache.close();
    }
  });

  it("does not cache failed extractions and deduplicates concurrent in-flight requests", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    try {
      let attempt = 0;
      const fetcher = vi.fn(async (url: URL) => {
        attempt += 1;
        if (attempt === 1) {
          throw new AppError("FETCH_BLOCKED", "Blocked", 502);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {
          finalUrl: url.href,
          contentType: "text/html",
          html: `<html><head><script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Recipe",
              "name": "Concurrent Soup",
              "recipeIngredient": ["1L broth"],
              "recipeInstructions": [{ "@type": "HowToStep", "text": "Simmer." }]
            }
          </script></head></html>`,
        };
      });

      const llmExtractor = new LlmRecipeExtractor(
        createMockLlm(() => ({ hasRecipe: false, isComplete: false })),
      );
      const service = new RecipeExtractionService(
        new WebpageRecipeExtractor(llmExtractor, { timeoutMs: 1000, maxBytes: 1024 }, fetcher),
        new VideoRecipeExtractor(
          new YtDlpVideoSourceProvider(
            { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
            { name: "mock", transcribe: vi.fn() },
          ),
          llmExtractor,
        ),
        llmExtractor,
        cache,
      );

      // Failed extraction is not cached
      await expect(service.extractFromUrl("https://example.com/soup")).rejects.toThrow("Blocked");
      expect(cache.size()).toBe(0);

      // Two concurrent requests trigger only one underlying fetch
      const [r1, r2] = await Promise.all([
        service.extractFromUrl("https://example.com/soup"),
        service.extractFromUrl("https://example.com/soup#top"),
      ]);
      expect(fetcher).toHaveBeenCalledTimes(2); // 1 failed + 1 shared success
      expect(r1.recipe.name).toBe("Concurrent Soup");
      expect(r2.recipe.name).toBe("Concurrent Soup");
      expect(r1.cacheStatus).toBe("miss");
      expect(r2.cacheStatus).toBe("hit");
    } finally {
      cache.close();
    }
  });

  it("canonicalizes legacy non-canonical sourceUrl and recipe.url entries on cache read", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    try {
      const dirtyUrl =
        "https://www.instagram.com/reel/Dez7g_wTlum/?utm_source=ig_web_copy_link&cnvx=abc&avpt=xyz";
      cache.set(
        "https://www.instagram.com/reel/Dez7g_wTlum/",
        dirtyUrl,
        createSampleResult("Legacy Reel Recipe", dirtyUrl),
      );

      const llmExtractor = new LlmRecipeExtractor(
        createMockLlm(() => ({ hasRecipe: false, isComplete: false })),
      );
      const service = new RecipeExtractionService(
        new WebpageRecipeExtractor(llmExtractor, { timeoutMs: 1000, maxBytes: 1024 }),
        new VideoRecipeExtractor(
          new YtDlpVideoSourceProvider(
            { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
            { name: "mock", transcribe: vi.fn() },
          ),
          llmExtractor,
        ),
        llmExtractor,
        cache,
      );

      const cached = await service.getCachedUrl(dirtyUrl);
      expect(cached).toBeDefined();
      expect(cached?.sourceUrl).toBe("https://www.instagram.com/reel/Dez7g_wTlum/");
      expect(cached?.recipe.url).toBe("https://www.instagram.com/reel/Dez7g_wTlum/");

      // When source_url is missing or invalid in a legacy row, recover consistently from originalUrl
      cache.set("https://example.com/no-source", "https://example.com/no-source/?utm_source=old", {
        recipe: {
          "@context": "https://schema.org",
          "@type": "Recipe",
          name: "Null Source Recipe",
          recipeIngredient: ["1 egg"],
        },
        method: "json-ld",
      });
      const recovered = await service.getCachedUrl("https://example.com/no-source");
      expect(recovered?.sourceUrl).toBe("https://example.com/no-source/");
    } finally {
      cache.close();
    }
  });
});

describe("HTTP API cache controls & config", () => {
  async function waitForJob(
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

  it("returns 200 immediately on cache hit without queueing and supports skipCache / Cache-Control", async () => {
    const cache = new SqliteRecipeCache({ dbPath: ":memory:" });
    let jobQueue: LocalExtractionJobQueue | undefined;
    try {
      let count = 0;
      const fetcher = vi.fn(async (url: URL) => {
        count += 1;
        return {
          finalUrl: url.href,
          contentType: "text/html",
          html: `<html><head><script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Recipe",
              "name": "Pancakes #${count}",
              "recipeIngredient": ["200g flour"],
              "recipeInstructions": [{ "@type": "HowToStep", "text": "Cook." }]
            }
          </script></head></html>`,
        };
      });

      const llmExtractor = new LlmRecipeExtractor(
        createMockLlm(() => ({ hasRecipe: false, isComplete: false })),
      );
      const service = new RecipeExtractionService(
        new WebpageRecipeExtractor(llmExtractor, { timeoutMs: 1000, maxBytes: 1024 }, fetcher),
        new VideoRecipeExtractor(
          new YtDlpVideoSourceProvider(
            { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
            { name: "mock", transcribe: vi.fn() },
          ),
          llmExtractor,
        ),
        llmExtractor,
        cache,
      );

      jobQueue = new LocalExtractionJobQueue({
        store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
        service,
        concurrency: { text: 2, webpage: 4, video: 1 },
        maxQueueSize: 50,
      });

      const app = createApp({
        jobQueue,
        healthInfo: {
          llmProvider: "mock",
          llmModel: "mock-model",
          transcriptionProvider: "mock-whisper",
          cache: { enabled: true, backend: "sqlite" },
        },
        enableLogger: false,
      });

      // Health includes cache info
      const healthRes = await app.request("/health");
      expect(healthRes.status).toBe(200);
      expect((await healthRes.json()).cache).toEqual({ enabled: true, backend: "sqlite" });

      // 1. Cache MISS -> 202 Accepted, then completes with cacheStatus "miss"
      const res1 = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/pancakes" }),
      });
      expect(res1.status).toBe(202);
      const accepted1 = (await res1.json()) as JobSnapshot;
      const done1 = await waitForJob(app, accepted1.id);
      expect(done1.status).toBe("completed");
      expect(done1.result?.cacheStatus).toBe("miss");
      expect(done1.result?.recipe.name).toBe("Pancakes #1");

      // 2. Cache HIT -> immediate 200 OK without queuing!
      const res2 = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/pancakes?utm_source=email" }),
      });
      expect(res2.status).toBe(200);
      expect(res2.headers.get("x-cache")).toBe("HIT");
      expect(res2.headers.get("x-extraction-method")).toBe("json-ld");
      expect(res2.headers.get("x-source-url")).toBe("https://example.com/pancakes");
      expect(res2.headers.get("location")).toBeNull();
      const body2 = await res2.json();
      expect(body2.status).toBe("completed");
      expect(body2.id).toBeUndefined();
      expect(body2.sourceUrl).toBe("https://example.com/pancakes");
      expect(body2.result.sourceUrl).toBe("https://example.com/pancakes");
      expect(body2.result.cacheStatus).toBe("hit");
      expect(body2.result.recipe.name).toBe("Pancakes #1");
      expect(fetcher).toHaveBeenCalledTimes(1);

      // 3. Explicit skipCache: true -> 202 Accepted (BYPASS) and refreshes cache
      const res3 = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/pancakes", skipCache: true }),
      });
      expect(res3.status).toBe(202);
      const accepted3 = (await res3.json()) as JobSnapshot;
      const done3 = await waitForJob(app, accepted3.id);
      expect(done3.result?.cacheStatus).toBe("bypass");
      expect(done3.result?.recipe.name).toBe("Pancakes #2");
      expect(fetcher).toHaveBeenCalledTimes(2);

      // 4. Cache-Control: no-cache header -> 202 Accepted (BYPASS) and refreshes cache
      const res4 = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        },
        body: JSON.stringify({ url: "https://example.com/pancakes" }),
      });
      expect(res4.status).toBe(202);
      const accepted4 = (await res4.json()) as JobSnapshot;
      const done4 = await waitForJob(app, accepted4.id);
      expect(done4.result?.cacheStatus).toBe("bypass");
      expect(done4.result?.recipe.name).toBe("Pancakes #3");
      expect(fetcher).toHaveBeenCalledTimes(3);

      // 5. Explicit skipCache: false overrides Cache-Control header and returns cached #3 immediately
      const res5 = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        },
        body: JSON.stringify({ url: "https://example.com/pancakes", skipCache: false }),
      });
      expect(res5.status).toBe(200);
      expect(res5.headers.get("x-cache")).toBe("HIT");
      expect((await res5.json()).result.recipe.name).toBe("Pancakes #3");
      expect(fetcher).toHaveBeenCalledTimes(3);

      // 6. Invalid skipCache value returns 400
      const invalidRes = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/pancakes", skipCache: "yes" }),
      });
      expect(invalidRes.status).toBe(400);
    } finally {
      await jobQueue?.close();
      cache.close();
    }
  });

  it("loads cache configuration defaults and overrides from environment", () => {
    const defaults = loadConfig({});
    expect(defaults.cache.enabled).toBe(true);
    expect(defaults.cache.dbPath).toMatch(/data\/recipe-cache\.sqlite$/);
    expect(defaults.cache.ttlMs).toBe(0);

    const custom = loadConfig({
      CACHE_ENABLED: "false",
      CACHE_DB_PATH: ":memory:",
      CACHE_TTL_MS: "86400000",
    });
    expect(custom.cache).toEqual({
      enabled: false,
      dbPath: ":memory:",
      ttlMs: 86_400_000,
    });
  });
});
