import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AppError } from "../src/errors.js";
import { RecipeExtractionService } from "../src/extractors/service.js";
import { VideoRecipeExtractor } from "../src/extractors/video.js";
import { WebpageRecipeExtractor } from "../src/extractors/webpage.js";
import type { MediaDownloader, VideoMetadata } from "../src/extractors/ytdlp.js";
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
  function buildTestApp(service: RecipeExtractionService) {
    return createApp({
      service,
      healthInfo: {
        llmProvider: "mock",
        llmModel: "mock-model",
        transcriptionProvider: "mock-whisper",
      },
      enableLogger: false,
    });
  }

  it("responds on GET /health", async () => {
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
    });
  });

  it("extracts plain text on POST /extract/text and returns application/ld+json", async () => {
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

    const res = await app.request("/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "2 slices bread, 1 tbsp butter. Toast bread and spread butter." }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/ld+json");
    expect(res.headers.get("x-extraction-method")).toBe("text-llm");
    const json = await res.json();
    expect(json["@context"]).toBe("https://schema.org");
    expect(json["@type"]).toBe("Recipe");
    expect(json.name).toBe("Toast with Butter");
  });

  it("extracts a URL on POST /extract/url and returns application/ld+json with provenance headers", async () => {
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
      extractFromUrl,
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const app = buildTestApp(service);
    const res = await app.request("/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/gugelhupf", language: "de" }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/ld+json");
    expect(res.headers.get("x-extraction-method")).toBe("json-ld");
    expect(res.headers.get("x-source-url")).toBe("https://example.com/gugelhupf");
    expect(extractFromUrl).toHaveBeenCalledWith("https://example.com/gugelhupf", { language: "de" });
    const json = await res.json();
    expect(json.name).toBe("Gugelhupf");
  });

  it("validates POST /extract/url and POST /extract/text schemas strictly", async () => {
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

    const missingUrl = await app.request("/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missingUrl.status).toBe(400);
    const missingUrlJson = await missingUrl.json();
    expect(missingUrlJson.error.code).toBe("INVALID_REQUEST");
    expect(missingUrlJson.error.details.issues[0].path).toBe("url");

    const textOnUrlEndpoint = await app.request("/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com", text: "unexpected" }),
    });
    expect(textOnUrlEndpoint.status).toBe(400);

    const missingText = await app.request("/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });
    expect(missingText.status).toBe(400);

    const urlOnTextEndpoint = await app.request("/extract/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "flour", url: "https://example.com" }),
    });
    expect(urlOnTextEndpoint.status).toBe(400);
  });

  it("maps AppError subclasses cleanly to structured JSON error responses", async () => {
    const service = {
      extractFromUrl: vi.fn(async () => {
        throw new AppError("FETCH_BLOCKED", "Blocked by anti-bot challenge.", 502);
      }),
      extractFromText: vi.fn(),
    } as unknown as RecipeExtractionService;

    const app = buildTestApp(service);
    const res = await app.request("/extract/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/blocked" }),
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: {
        code: "FETCH_BLOCKED",
        message: "Blocked by anti-bot challenge.",
      },
    });
  });
});
