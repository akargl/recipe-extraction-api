import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AppError } from "../src/errors.js";
import { RecipeExtractionService } from "../src/extractors/service.js";
import { VideoRecipeExtractor } from "../src/extractors/video.js";
import { WebpageRecipeExtractor } from "../src/extractors/webpage.js";
import type { MediaDownloader, VideoMetadata } from "../src/extractors/ytdlp.js";
import { LocalExtractionJobQueue } from "../src/jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "../src/jobs/sqlite-job-store.js";
import type { JobSnapshot } from "../src/jobs/types.js";
import { LlmRecipeExtractor } from "../src/llm/recipe-extractor.js";
import type { Transcriber } from "../src/transcription/types.js";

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

describe("WebpageRecipeExtractor", () => {
  it("returns existing JSON-LD directly without calling the LLM", async () => {
    const llm = createMockLlm(() => {
      throw new Error("LLM should not be called");
    });
    const extractor = new WebpageRecipeExtractor(
      new LlmRecipeExtractor(llm),
      { timeoutMs: 5000, maxBytes: 1024 * 1024 },
      async (url) => ({
        finalUrl: url.href,
        contentType: "text/html",
        html: `<html><head><script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Direct JSON-LD Cake",
            "recipeIngredient": ["100g sugar"],
            "recipeInstructions": [{ "@type": "HowToStep", "text": "Bake." }]
          }
        </script></head></html>`,
      }),
    );

    const result = await extractor.extract(new URL("https://example.com/cake"));
    expect(result.method).toBe("json-ld");
    expect(result.recipe.name).toBe("Direct JSON-LD Cake");
    expect(llm.doGenerateCalls).toHaveLength(0);
  });

  it("falls back to LLM extraction when no structured schema exists", async () => {
    const llm = createMockLlm(() => ({
      hasRecipe: true,
      isComplete: true,
      recipe: {
        name: "Roast Carrots",
        recipeIngredient: ["500g carrots", "2 tbsp olive oil"],
        instructionSections: [{ sectionName: null, steps: ["Roast at 200C for 25 minutes."] }],
      },
    }));

    const extractor = new WebpageRecipeExtractor(
      new LlmRecipeExtractor(llm),
      { timeoutMs: 5000, maxBytes: 1024 * 1024 },
      async (url) => ({
        finalUrl: url.href,
        contentType: "text/html",
        html: "<html><body><main><h1>Roast Carrots</h1><p>500g carrots, 2 tbsp olive oil. Roast at 200C for 25 minutes.</p></main></body></html>",
      }),
    );

    const result = await extractor.extract(new URL("https://example.com/carrots"));
    expect(result.method).toBe("webpage-llm");
    expect(result.recipe["@context"]).toBe("https://schema.org");
    expect(result.recipe["@type"]).toBe("Recipe");
    expect(result.recipe.recipeIngredient).toEqual(["500g carrots", "2 tbsp olive oil"]);
  });
});

describe("VideoRecipeExtractor", () => {
  it("uses description directly when it contains a complete recipe", async () => {
    const metadata: VideoMetadata = {
      title: "Tofu Skewers",
      description: "400g tofu, 2 tbsp soy sauce. Cut tofu, marinate, and grill 10 min.",
      uploader: "chef",
      subtitles: ["en"],
      automaticCaptions: [],
    };
    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(async () => metadata),
      downloadSubtitles: vi.fn(),
      downloadAudio: vi.fn(),
    };
    const transcriber: Transcriber = {
      name: "mock-whisper",
      transcribe: vi.fn(),
    };
    const llm = createMockLlm(() => ({
      hasRecipe: true,
      isComplete: true,
      recipe: {
        name: "Tofu Skewers",
        recipeIngredient: ["400g tofu", "2 tbsp soy sauce"],
        instructionSections: [{ sectionName: null, steps: ["Cut tofu, marinate, and grill 10 min."] }],
      },
    }));

    const extractor = new VideoRecipeExtractor(downloader, transcriber, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.instagram.com/p/abc/"));

    expect(result.method).toBe("video-description-llm");
    expect(downloader.downloadSubtitles).not.toHaveBeenCalled();
    expect(downloader.downloadAudio).not.toHaveBeenCalled();
    expect(transcriber.transcribe).not.toHaveBeenCalled();
  });

  it("falls back to audio transcription when caption has no recipe and no subtitles exist", async () => {
    const metadata: VideoMetadata = {
      title: "Video by creator",
      description: "Follow me for more dinner ideas! #vegan #healthy",
      uploader: "creator",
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
      transcribe: vi.fn(async () => "Take some chickpeas, fry with garlic and spinach, add a splash of lemon."),
    };
    const llm = createMockLlm((prompt) => {
      if (prompt.includes("Source type: video-description")) {
        return { hasRecipe: false, isComplete: false, reason: "Only promo bio" };
      }
      return {
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Garlic Chickpeas and Spinach",
          recipeIngredient: ["some chickpeas", "garlic", "spinach", "a splash of lemon"],
          instructionSections: [
            {
              sectionName: null,
              steps: ["Fry chickpeas with garlic and spinach.", "Add a splash of lemon."],
            },
          ],
        },
      };
    });

    const extractor = new VideoRecipeExtractor(downloader, transcriber, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.instagram.com/p/Df_ztIyOL-Y/"));

    expect(result.method).toBe("video-audio-llm");
    expect(downloader.downloadAudio).toHaveBeenCalledOnce();
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
    expect(result.recipe.name).toBe("Garlic Chickpeas and Spinach");
    expect(result.recipe.recipeIngredient).toEqual([
      "some chickpeas",
      "garlic",
      "spinach",
      "a splash of lemon",
    ]);
  });

  it("uses platform subtitles when description is incomplete (ingredients only)", async () => {
    const metadata: VideoMetadata = {
      title: "Garlic Chili Noodles",
      description: "Ingredients: 200g noodles, 4 cloves garlic, 2 tbsp chili oil. Watch video for method!",
      channel: "Chef",
      subtitles: [],
      automaticCaptions: ["en-orig"],
    };
    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(async () => metadata),
      downloadSubtitles: vi.fn(async () => "Boil the noodles for 4 minutes then pour hot chili oil over garlic."),
      downloadAudio: vi.fn(),
    };
    const transcriber: Transcriber = {
      name: "mock-whisper",
      transcribe: vi.fn(),
    };
    const llm = createMockLlm((prompt) => {
      if (prompt.includes("Source type: video-description")) {
        return {
          hasRecipe: true,
          isComplete: false,
          reason: "Missing cooking steps",
          recipe: {
            name: "Garlic Chili Noodles",
            recipeIngredient: ["200g noodles", "4 cloves garlic", "2 tbsp chili oil"],
            instructionSections: [],
          },
        };
      }
      return {
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Garlic Chili Noodles",
          recipeIngredient: ["200g noodles", "4 cloves garlic", "2 tbsp chili oil"],
          instructionSections: [
            {
              sectionName: null,
              steps: ["Boil the noodles for 4 minutes.", "Pour hot chili oil over garlic."],
            },
          ],
        },
      };
    });

    const extractor = new VideoRecipeExtractor(downloader, transcriber, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.youtube.com/watch?v=bG8KpOvN5V8"));

    expect(result.method).toBe("video-subtitles-llm");
    expect(downloader.downloadSubtitles).toHaveBeenCalledOnce();
    expect(downloader.downloadAudio).not.toHaveBeenCalled();
  });
});

describe("Hono HTTP API", () => {
  const queuesToClose: LocalExtractionJobQueue[] = [];

  afterEach(async () => {
    while (queuesToClose.length > 0) {
      const queue = queuesToClose.pop();
      if (queue) {
        await queue.close();
      }
    }
  });

  function buildTestApp(service: RecipeExtractionService) {
    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 2, webpage: 4, video: 1 },
      maxQueueSize: 50,
    });
    queuesToClose.push(queue);

    return createApp({
      jobQueue: queue,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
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
    throw new Error(`Timed out waiting for job "${jobId}" to finish.`);
  }

  it("responds on GET /health with live job queue stats", async () => {
    const llm = new LlmRecipeExtractor(createMockLlm(() => ({ hasRecipe: false, isComplete: false })));
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llm, { timeoutMs: 1000, maxBytes: 1024 }),
      new VideoRecipeExtractor(
        { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
        { name: "mock", transcribe: vi.fn() },
        llm,
      ),
      llm,
    );
    const app = buildTestApp(service);

    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      status: "ok",
      llm: { provider: "mock", model: "mock-model" },
      transcription: { provider: "mock-whisper" },
      jobs: {
        backend: "sqlite",
        concurrency: { text: 2, webpage: 4, video: 1 },
        maxQueueSize: 50,
        queued: { text: 0, webpage: 0, video: 0 },
        running: { text: 0, webpage: 0, video: 0 },
        totalQueued: 0,
        totalRunning: 0,
      },
    });
  });

  it("queues plain text on POST /jobs/extract/text and resolves via GET /jobs/:id", async () => {
    const llm = new LlmRecipeExtractor(
      createMockLlm(() => ({
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Toast with Butter",
          recipeIngredient: ["2 slices bread", "1 tbsp butter"],
          instructionSections: [{ sectionName: null, steps: ["Toast bread and spread butter."] }],
        },
      })),
    );
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llm, { timeoutMs: 1000, maxBytes: 1024 }),
      new VideoRecipeExtractor(
        { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
        { name: "mock", transcribe: vi.fn() },
        llm,
      ),
      llm,
    );
    const app = buildTestApp(service);

    const res = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "2 slices bread, 1 tbsp butter. Toast bread and spread butter." }),
    });

    expect(res.status).toBe(202);
    const accepted = (await res.json()) as JobSnapshot;
    expect(res.headers.get("location")).toBe(`/jobs/${accepted.id}`);
    expect(accepted.lane).toBe("text");
    expect(accepted.statusUrl).toBe(`/jobs/${accepted.id}`);
    expect(accepted.eventsUrl).toBe(`/jobs/${accepted.id}/events`);

    const completed = await waitForTerminalJob(app, accepted.id);
    expect(completed.status).toBe("completed");
    expect(completed.stage).toBe("completed");
    expect(completed.result?.method).toBe("text-llm");
    expect(completed.result?.recipe["@context"]).toBe("https://schema.org");
    expect(completed.result?.recipe["@type"]).toBe("Recipe");
    expect(completed.result?.recipe.name).toBe("Toast with Butter");
  });

  it("queues a URL on POST /jobs/extract/url and resolves with provenance fields", async () => {
    const extractFromUrl = vi.fn(async () => ({
      recipe: {
        "@context": "https://schema.org" as const,
        "@type": "Recipe" as const,
        name: "Gugelhupf",
        url: "https://example.com/gugelhupf",
        recipeIngredient: ["400g flour"],
      },
      method: "json-ld" as const,
      sourceUrl: "https://example.com/gugelhupf",
    }));
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl,
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const app = buildTestApp(service);
    const res = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/gugelhupf", language: "de" }),
    });

    expect(res.status).toBe(202);
    const accepted = (await res.json()) as JobSnapshot;
    expect(accepted.lane).toBe("webpage");

    const completed = await waitForTerminalJob(app, accepted.id);
    expect(completed.status).toBe("completed");
    expect(completed.result?.method).toBe("json-ld");
    expect(completed.result?.sourceUrl).toBe("https://example.com/gugelhupf");
    expect(completed.result?.recipe.name).toBe("Gugelhupf");
    expect(extractFromUrl).toHaveBeenCalledWith(
      "https://example.com/gugelhupf",
      expect.objectContaining({ language: "de" }),
    );
  });

  it("removes synchronous /extract/url and /extract/text routes", async () => {
    const llm = new LlmRecipeExtractor(createMockLlm(() => ({ hasRecipe: false, isComplete: false })));
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llm, { timeoutMs: 1000, maxBytes: 1024 }),
      new VideoRecipeExtractor(
        { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
        { name: "mock", transcribe: vi.fn() },
        llm,
      ),
      llm,
    );
    const app = buildTestApp(service);

    const urlRes = await app.request("/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/cake" }),
    });
    expect(urlRes.status).toBe(404);

    const textRes = await app.request("/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "200g flour" }),
    });
    expect(textRes.status).toBe(404);
  });

  it("validates POST /jobs/extract/url and POST /jobs/extract/text schemas strictly", async () => {
    const llm = new LlmRecipeExtractor(createMockLlm(() => ({ hasRecipe: false, isComplete: false })));
    const service = new RecipeExtractionService(
      new WebpageRecipeExtractor(llm, { timeoutMs: 1000, maxBytes: 1024 }),
      new VideoRecipeExtractor(
        { fetchMetadata: vi.fn(), downloadSubtitles: vi.fn(), downloadAudio: vi.fn() },
        { name: "mock", transcribe: vi.fn() },
        llm,
      ),
      llm,
    );
    const app = buildTestApp(service);

    const missingUrl = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missingUrl.status).toBe(400);
    const missingUrlJson = await missingUrl.json();
    expect(missingUrlJson.error.code).toBe("INVALID_REQUEST");
    expect(missingUrlJson.error.details.issues[0].path).toBe("url");

    const textOnUrlEndpoint = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com", text: "unexpected" }),
    });
    expect(textOnUrlEndpoint.status).toBe(400);

    const missingText = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });
    expect(missingText.status).toBe(400);

    const urlOnTextEndpoint = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "flour", url: "https://example.com" }),
    });
    expect(urlOnTextEndpoint.status).toBe(400);
  });

  it("records AppError failures cleanly on the job resource", async () => {
    const service = {
      getCachedUrl: vi.fn(async () => undefined),
      extractFromUrl: vi.fn(async () => {
        throw new AppError("FETCH_BLOCKED", "Blocked by anti-bot challenge.", 502);
      }),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const app = buildTestApp(service);
    const res = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/blocked" }),
    });

    expect(res.status).toBe(202);
    const accepted = (await res.json()) as JobSnapshot;

    const failed = await waitForTerminalJob(app, accepted.id);
    expect(failed.status).toBe("failed");
    expect(failed.stage).toBe("failed");
    expect(failed.error).toEqual({
      code: "FETCH_BLOCKED",
      message: "Blocked by anti-bot challenge.",
      status: 502,
    });
  });
});
