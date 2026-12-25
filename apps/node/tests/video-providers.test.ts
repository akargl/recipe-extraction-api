import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import {
  AppError,
  CompositeVideoSourceProvider,
  ImportlyVideoSourceProvider,
  LlmRecipeExtractor,
  mapImportlyMetadata,
  VideoRecipeExtractor,
  type ExtractionStage,
  type ImportlyConfig,
  type VideoMetadata,
  type VideoMetadataProvider,
  type VideoSourceProvider,
  type VideoTranscriptProvider,
} from "@recipe-extraction/core";
import { loadConfig } from "../src/config.js";
import type { MediaDownloader } from "../src/extractors/ytdlp.js";
import { OpenAiWhisperTranscriber } from "../src/transcription/openai-whisper.js";
import type { Transcriber } from "../src/transcription/types.js";
import { createVideoSourceProvider } from "../src/video/factory.js";
import { YtDlpVideoSourceProvider } from "../src/video/ytdlp-provider.js";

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

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

function createImportlyConfig(overrides?: Partial<ImportlyConfig>): ImportlyConfig {
  return {
    baseUrl: "https://api.importly.io",
    apiKey: "imp_test_secret_key",
    timeoutMs: 30_000,
    pollIntervalMs: 10,
    waitSeconds: 30,
    transcribeMode: "auto",
    ...overrides,
  };
}

describe("ImportlyVideoSourceProvider", () => {
  it("rejects empty API keys with CONFIGURATION_ERROR", () => {
    expect(
      () =>
        new ImportlyVideoSourceProvider(
          createImportlyConfig({
            apiKey: "   ",
          }),
        ),
    ).toThrow(AppError);
  });

  it("maps raw snake_case metadata including thumbnails fallback and subtitle keys", () => {
    const mapped = mapImportlyMetadata({
      title: "  Creamy Tomato Pasta  ",
      description: "Boil 200g pasta and simmer with tomatoes.",
      uploader: "chef_handle",
      channel: "Chef Kitchen",
      thumbnails: [
        { url: "https://cdn.example.com/low.jpg", preference: -2 },
        { url: "https://cdn.example.com/high.jpg", preference: 1 },
        { url: "https://cdn.example.com/mid.jpg", preference: 0 },
      ],
      webpage_url: "https://www.youtube.com/watch?v=abc123",
      language: "en",
      duration: 185,
      subtitles: { en: [{ ext: "vtt" }] },
      automatic_captions: { "en-orig": [{ ext: "vtt" }], de: [{ ext: "vtt" }] },
    });

    expect(mapped).toEqual({
      title: "Creamy Tomato Pasta",
      description: "Boil 200g pasta and simmer with tomatoes.",
      uploader: "chef_handle",
      channel: "Chef Kitchen",
      thumbnail: "https://cdn.example.com/high.jpg",
      webpageUrl: "https://www.youtube.com/watch?v=abc123",
      language: "en",
      duration: 185,
      subtitles: ["en"],
      automaticCaptions: ["en-orig", "de"],
    });
  });

  it("submits POST /metadata and polls GET /metadata/status until completed", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = [];
    let pollCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
      });

      if (url === "https://api.importly.io/metadata") {
        return jsonResponse({
          success: true,
          data: {
            jobId: "meta-job-1",
            status: "queued",
            message: "Metadata request queued.",
          },
        });
      }

      if (url === "https://api.importly.io/metadata/status?id=meta-job-1") {
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({
            success: true,
            data: { jobId: "meta-job-1", status: "running" },
          });
        }
        return jsonResponse({
          success: true,
          data: {
            jobId: "meta-job-1",
            status: "completed",
            result: {
              title: "Miso Soup",
              description: "Heat 500ml dashi, whisk in 2 tbsp miso paste, add tofu.",
              uploader: "Chef Kenji",
              thumbnail: "https://img.example.com/miso.jpg",
              webpage_url: "https://www.youtube.com/watch?v=miso123",
              duration: 90,
              subtitles: { en: [{ ext: "vtt" }] },
              automatic_captions: {},
            },
          },
        });
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const sleepMock = vi.fn(async () => {});
    const provider = new ImportlyVideoSourceProvider(createImportlyConfig(), {
      fetchImpl: fetchMock,
      sleepImpl: sleepMock,
    });

    const metadata = await provider.fetchMetadata(new URL("https://youtu.be/miso123"));

    expect(metadata).toEqual({
      title: "Miso Soup",
      description: "Heat 500ml dashi, whisk in 2 tbsp miso paste, add tofu.",
      uploader: "Chef Kenji",
      thumbnail: "https://img.example.com/miso.jpg",
      webpageUrl: "https://www.youtube.com/watch?v=miso123",
      duration: 90,
      subtitles: ["en"],
      automaticCaptions: [],
    });
    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual({
      url: "https://api.importly.io/metadata",
      method: "POST",
      auth: "Bearer imp_test_secret_key",
      body: { url: "https://youtu.be/miso123" },
    });
    expect(sleepMock).toHaveBeenCalledTimes(2);
  });

  it("handles HTTP 429 Retry-After during status polling and recovers", async () => {
    let statusCalls = 0;
    const sleepCalls: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/metadata")) {
        return jsonResponse({
          success: true,
          data: { jobId: "meta-429", status: "queued" },
        });
      }
      statusCalls += 1;
      if (statusCalls === 1) {
        return jsonResponse(
          { success: false, error: "Rate limited", code: "RATE_LIMITED", retryAfter: 2 },
          429,
        );
      }
      return jsonResponse({
        success: true,
        data: {
          jobId: "meta-429",
          status: "completed",
          result: { title: "Recovered", description: "Works after 429." },
        },
      });
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig({ timeoutMs: 30_000 }), {
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const metadata = await provider.fetchMetadata(new URL("https://www.youtube.com/watch?v=abc"));
    expect(metadata.title).toBe("Recovered");
    expect(sleepCalls).toContain(2000);
  });

  it("throws VIDEO_EXTRACTION_FAILED with importlyCode when metadata job fails", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/metadata")) {
        return jsonResponse({
          success: true,
          data: { jobId: "meta-fail", status: "queued" },
        });
      }
      return jsonResponse({
        success: true,
        data: {
          jobId: "meta-fail",
          status: "failed",
          code: "VIDEO_PRIVATE",
          message: "This video is private.",
        },
      });
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig(), {
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });

    await expect(
      provider.fetchMetadata(new URL("https://www.youtube.com/watch?v=priv")),
    ).rejects.toMatchObject({
      code: "VIDEO_EXTRACTION_FAILED",
      status: 502,
      details: { importlyCode: "VIDEO_PRIVATE" },
    });
  });

  it("retries HTTP 429 on POST submission and preserves retryable/retryAfterSeconds on failed jobs", async () => {
    let postCalls = 0;
    const sleepCalls: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/metadata")) {
        postCalls += 1;
        if (postCalls === 1) {
          return jsonResponse(
            { success: false, error: "Too many requests", code: "RATE_LIMITED", retryAfter: 1 },
            429,
          );
        }
        return jsonResponse({
          success: true,
          data: { jobId: "meta-retry-post", status: "queued" },
        });
      }
      return jsonResponse({
        success: true,
        data: {
          jobId: "meta-retry-post",
          status: "failed",
          code: "SOURCE_ERROR",
          message: "Temporary upstream failure.",
          retryable: true,
          retryAfterSeconds: 60,
        },
      });
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig({ timeoutMs: 30_000 }), {
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    await expect(
      provider.fetchMetadata(new URL("https://www.youtube.com/watch?v=retry")),
    ).rejects.toMatchObject({
      code: "VIDEO_EXTRACTION_FAILED",
      status: 502,
      details: {
        importlyCode: "SOURCE_ERROR",
        retryable: true,
        retryAfterSeconds: 60,
      },
    });
    expect(postCalls).toBe(2);
    expect(sleepCalls).toContain(1000);
  });

  it("maps response body stream read errors/timeouts to AppError and strips credentials from error messages", async () => {
    const bodyFailFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => {
        throw new DOMException("Body read timed out", "TimeoutError");
      },
    })) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig(), {
      fetchImpl: bodyFailFetch,
    });

    await expect(
      provider.fetchMetadata(new URL("https://www.youtube.com/watch?v=stall")),
    ).rejects.toMatchObject({
      code: "VIDEO_EXTRACTION_FAILED",
      status: 502,
    });

    const netFailFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    const credProvider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ baseUrl: "https://user:super-secret@proxy.example.com/api" }),
      { fetchImpl: netFailFetch },
    );

    await expect(
      credProvider.fetchMetadata(new URL("https://www.youtube.com/watch?v=net")),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof AppError &&
        err.code === "VIDEO_EXTRACTION_FAILED" &&
        !err.message.includes("super-secret") &&
        !err.message.includes("user:") &&
        err.message.includes("https://proxy.example.com/api")
      );
    });
  });

  it("leaves timeout headroom when computing POST /transcribe wait parameter", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({
        success: true,
        data: {
          jobId: "tr-headroom",
          status: "completed",
          result: {
            text: "Add 200g rice and 400ml water, simmer 15 minutes.",
            source: "platform_captions",
            language: "en",
            duration: 30,
            data: { segments: [] },
          },
        },
      });
    }) as unknown as typeof fetch;

    // 4s timeout (< 5s headroom) -> omits wait so Importly responds immediately with jobId
    const shortProvider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ timeoutMs: 4_000, waitSeconds: 30 }),
      { fetchImpl: fetchMock, sleepImpl: async () => {} },
    );
    await shortProvider.fetchTranscript(new URL("https://www.youtube.com/watch?v=short"));
    expect(payloads[0]).not.toHaveProperty("wait");

    // 12s timeout -> wait capped to <= 7s (12s - 5s headroom)
    const mediumProvider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ timeoutMs: 12_000, waitSeconds: 30 }),
      { fetchImpl: fetchMock, sleepImpl: async () => {} },
    );
    await mediumProvider.fetchTranscript(new URL("https://www.youtube.com/watch?v=med"));
    expect(typeof payloads[1]?.wait).toBe("number");
    expect(payloads[1]?.wait as number).toBeGreaterThanOrEqual(6);
    expect(payloads[1]?.wait as number).toBeLessThanOrEqual(7);
  });

  it("returns synchronous platform_captions transcript from POST /transcribe with wait and omits language=auto", async () => {
    let sentPayload: Record<string, unknown> | undefined;
    const stages: ExtractionStage[] = [];

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        success: true,
        data: {
          jobId: "tr-sync-1",
          status: "completed",
          result: {
            text: "Boil 200g spaghetti for 9 minutes and toss with pesto.",
            source: "platform_captions",
            captionKind: "manual",
            language: "en",
            duration: 45,
            data: { segments: [] },
            costInDollars: 0.003,
          },
        },
      });
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ maxCostDollars: 0.5, waitSeconds: 25 }),
      {
        fetchImpl: fetchMock,
        sleepImpl: async () => {},
      },
    );

    const transcript = await provider.fetchTranscript(
      new URL("https://www.youtube.com/watch?v=pasta1"),
      {
        language: "auto",
        onStage: (stage) => stages.push(stage),
      },
    );

    expect(sentPayload).toEqual({
      url: "https://www.youtube.com/watch?v=pasta1",
      mode: "auto",
      wait: 25,
      maxCostDollars: 0.5,
    });
    expect(transcript).toEqual({
      text: "Boil 200g spaghetti for 9 minutes and toss with pesto.",
      source: "subtitles",
      language: "en",
    });
    expect(stages).toEqual(["transcribing_audio"]);
  });

  it("polls GET /transcribe/status when POST /transcribe returns running and maps source=importly to audio", async () => {
    let sentPayload: Record<string, unknown> | undefined;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.importly.io/transcribe") {
        sentPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          success: true,
          data: {
            jobId: "tr-async-1",
            status: "running",
            message: "Transcription is still running.",
          },
        });
      }
      if (url === "https://api.importly.io/transcribe/status?id=tr-async-1") {
        return jsonResponse({
          success: true,
          data: {
            jobId: "tr-async-1",
            status: "completed",
            result: {
              text: "Mix 250g flour with 3 eggs and pinch of salt.",
              source: "importly",
              language: "de",
              duration: 120.5,
              data: { segments: [] },
              costInDollars: 0.03,
            },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig(), {
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });

    const transcript = await provider.fetchTranscript(
      new URL("https://www.instagram.com/reel/abc123/"),
      { language: "de" },
    );

    expect(sentPayload?.language).toBe("de");
    expect(transcript).toEqual({
      text: "Mix 250g flour with 3 eggs and pinch of salt.",
      source: "audio",
      language: "de",
    });
  });

  it("returns undefined instead of throwing when captions-only mode gets TRANSCRIPTION_PROVIDER_REQUIRED", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: {
          jobId: "tr-no-caps",
          status: "failed",
          code: "TRANSCRIPTION_PROVIDER_REQUIRED",
          message: "This media has no captions.",
        },
      }),
    ) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ transcribeMode: "captions" }),
      {
        fetchImpl: fetchMock,
        sleepImpl: async () => {},
      },
    );

    const autoRes = await provider.fetchTranscript(new URL("https://www.instagram.com/reel/nocaps/"), {
      mode: "auto",
    });
    expect(autoRes).toBeUndefined();

    // Also skips audio fallback completely when configured captions-only
    const audioRes = await provider.fetchTranscript(
      new URL("https://www.instagram.com/reel/nocaps/"),
      { mode: "audio" },
    );
    expect(audioRes).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips mode=audio fallback when maxCostDollars is below Importly STT $0.01 minimum", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const provider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ transcribeMode: "auto", maxCostDollars: 0.005 }),
      {
        fetchImpl: fetchMock,
        sleepImpl: async () => {},
      },
    );

    const res = await provider.fetchTranscript(new URL("https://www.youtube.com/watch?v=cap"), {
      mode: "audio",
    });
    expect(res).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates caller AbortSignal cancellation immediately during polling", async () => {
    const controller = new AbortController();

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: { jobId: "meta-abort", status: "queued" },
      }),
    ) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(
      createImportlyConfig({ pollIntervalMs: 5_000 }),
      {
        fetchImpl: fetchMock,
      },
    );

    const promise = provider.fetchMetadata(new URL("https://www.youtube.com/watch?v=abort"), {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new DOMException("Cancelled", "AbortError")), 15);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("VideoRecipeExtractor with Importly and custom VideoSourceProvider abstractions", () => {
  it("skips Importly /transcribe completely when video description already contains a complete recipe", async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      calledUrls.push(url);
      if (url.endsWith("/metadata")) {
        return jsonResponse({
          success: true,
          data: {
            jobId: "m-desc",
            status: "queued",
            message: "Metadata request queued.",
          },
        });
      }
      if (url === "https://api.importly.io/metadata/status?id=m-desc") {
        return jsonResponse({
          success: true,
          data: {
            jobId: "m-desc",
            status: "completed",
            result: {
              title: "Quick Pancakes",
              description: "200g flour, 2 eggs, 250ml milk. Whisk together and fry in butter.",
              uploader: "Chef",
            },
          },
        });
      }
      throw new Error(`Should not have called ${url}`);
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig(), {
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });
    const llm = createMockLlm(() => ({
      hasRecipe: true,
      isComplete: true,
      recipe: {
        name: "Quick Pancakes",
        recipeIngredient: ["200g flour", "2 eggs", "250ml milk"],
        instructionSections: [{ sectionName: null, steps: ["Whisk together and fry in butter."] }],
      },
    }));

    const extractor = new VideoRecipeExtractor(provider, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.youtube.com/watch?v=pancakes1"));

    expect(result.method).toBe("video-description-llm");
    expect(calledUrls).toEqual([
      "https://api.importly.io/metadata",
      "https://api.importly.io/metadata/status?id=m-desc",
    ]);
  });

  it("retries Importly with mode=ai when platform captions contain no recipe", async () => {
    const transcribeModes: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/metadata")) {
        return jsonResponse({
          success: true,
          data: {
            jobId: "m-1",
            status: "completed",
            result: {
              title: "Mystery Soup",
              description: "Link in bio for kitchen tools!",
              uploader: "Chef",
            },
          },
        });
      }
      if (url.endsWith("/transcribe")) {
        const body = JSON.parse(String(init?.body)) as { mode: string };
        transcribeModes.push(body.mode);
        if (body.mode === "auto") {
          return jsonResponse({
            success: true,
            data: {
              jobId: "t-caps",
              status: "completed",
              result: {
                text: "Music playing in background, welcome back to the channel everyone!",
                source: "platform_captions",
                language: "en",
                duration: 60,
                data: { segments: [] },
              },
            },
          });
        }
        return jsonResponse({
          success: true,
          data: {
            jobId: "t-ai",
            status: "completed",
            result: {
              text: "Simmer 1L vegetable broth with 300g chopped carrots and 1 onion for 20 minutes.",
              source: "importly",
              language: "en",
              duration: 60,
              data: { segments: [] },
            },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const provider = new ImportlyVideoSourceProvider(createImportlyConfig(), {
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });
    const llm = createMockLlm((prompt) => {
      if (prompt.includes("Simmer 1L vegetable broth")) {
        return {
          hasRecipe: true,
          isComplete: true,
          recipe: {
            name: "Carrot Soup",
            recipeIngredient: ["1L vegetable broth", "300g chopped carrots", "1 onion"],
            instructionSections: [{ sectionName: null, steps: ["Simmer everything for 20 minutes."] }],
          },
        };
      }
      return { hasRecipe: false, isComplete: false, reason: "No recipe text" };
    });

    const extractor = new VideoRecipeExtractor(provider, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.youtube.com/watch?v=soup123"));

    expect(transcribeModes).toEqual(["auto", "ai"]);
    expect(result.method).toBe("video-audio-llm");
    expect(result.recipe.name).toBe("Carrot Soup");
  });

  it("falls back to partial description recipe when transcript provider throws an error", async () => {
    const provider: VideoSourceProvider = {
      name: "custom-provider",
      fetchMetadata: vi.fn(async () => ({
        title: "Chili Oil Noodles",
        description: "Ingredients: 200g noodles, 3 cloves garlic, 2 tbsp chili oil. Watch for steps!",
        subtitles: [],
        automaticCaptions: [],
      })),
      fetchTranscript: vi.fn(async () => {
        throw new AppError("TRANSCRIPTION_FAILED", "MAX_COST_EXCEEDED", 502);
      }),
    };

    const llm = createMockLlm(() => ({
      hasRecipe: true,
      isComplete: false,
      reason: "Missing cooking steps",
      recipe: {
        name: "Chili Oil Noodles",
        recipeIngredient: ["200g noodles", "3 cloves garlic", "2 tbsp chili oil"],
        instructionSections: [],
      },
    }));

    const extractor = new VideoRecipeExtractor(provider, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.youtube.com/watch?v=partial1"));

    expect(result.method).toBe("video-description-llm");
    expect(result.recipe.recipeIngredient).toEqual([
      "200g noodles",
      "3 cloves garlic",
      "2 tbsp chili oil",
    ]);
  });

  it("composes independent VideoMetadataProvider and VideoTranscriptProvider via CompositeVideoSourceProvider", async () => {
    const metadataProvider: VideoMetadataProvider = {
      name: "meta-api",
      fetchMetadata: vi.fn(async (): Promise<VideoMetadata> => ({
        title: "Composite Omelette",
        description: "Quick breakfast video!",
        subtitles: [],
        automaticCaptions: [],
      })),
    };
    const transcriptProvider: VideoTranscriptProvider = {
      name: "stt-api",
      fetchTranscript: vi.fn(async () => ({
        text: "Beat 3 eggs with salt and cook in a buttered skillet for 2 minutes.",
        source: "audio" as const,
      })),
    };

    const composite = new CompositeVideoSourceProvider(metadataProvider, transcriptProvider);
    expect(composite.name).toBe("meta-api+stt-api");

    const llm = createMockLlm((prompt) => {
      if (prompt.includes("Source type: video-description")) {
        return { hasRecipe: false, isComplete: false };
      }
      return {
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Composite Omelette",
          recipeIngredient: ["3 eggs", "salt", "butter"],
          instructionSections: [
            { sectionName: null, steps: ["Beat eggs with salt and cook in butter for 2 minutes."] },
          ],
        },
      };
    });

    const extractor = new VideoRecipeExtractor(composite, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.youtube.com/watch?v=comp1"));

    expect(result.method).toBe("video-audio-llm");
    expect(result.recipe.name).toBe("Composite Omelette");
    expect(metadataProvider.fetchMetadata).toHaveBeenCalledOnce();
    expect(transcriptProvider.fetchTranscript).toHaveBeenCalledOnce();
  });

  it("supports YtDlpVideoSourceProvider mode=subtitles and mode=audio explicitly", async () => {
    const metadata: VideoMetadata = {
      title: "Salad",
      subtitles: ["en"],
      automaticCaptions: [],
    };
    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(async () => metadata),
      downloadSubtitles: vi.fn(async () => "Toss greens with olive oil."),
      downloadAudio: vi.fn(async () => "/tmp/audio.mp4"),
    };
    const transcriber: Transcriber = {
      name: "mock-whisper",
      transcribe: vi.fn(async () => "Full spoken audio transcript."),
    };

    const provider = new YtDlpVideoSourceProvider(downloader, transcriber);
    const url = new URL("https://www.youtube.com/watch?v=salad1");

    const sub = await provider.fetchTranscript(url, { metadata, mode: "subtitles" });
    expect(sub).toEqual({ text: "Toss greens with olive oil.", source: "subtitles" });
    expect(downloader.downloadAudio).not.toHaveBeenCalled();

    const audio = await provider.fetchTranscript(url, { metadata, mode: "audio" });
    expect(audio).toEqual({ text: "Full spoken audio transcript.", source: "audio" });
    expect(downloader.downloadAudio).toHaveBeenCalledOnce();
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
  });

  it("discovers yt-dlp subtitles when composed with a metadata provider that omits caption track lists", async () => {
    const metadataProvider: VideoMetadataProvider = {
      name: "lightweight-meta",
      fetchMetadata: vi.fn(async (): Promise<VideoMetadata> => ({
        title: "Pasta",
        description: "Watch for the recipe!",
      })),
    };
    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(async () => ({
        title: "Pasta",
        subtitles: ["en"],
        automaticCaptions: [],
      })),
      downloadSubtitles: vi.fn(async () => "Boil 200g pasta in salted water for 8 minutes."),
      downloadAudio: vi.fn(),
    };
    const ytDlpTranscript = new YtDlpVideoSourceProvider(downloader, {
      name: "mock-whisper",
      transcribe: vi.fn(),
    });

    const composite = new CompositeVideoSourceProvider(metadataProvider, ytDlpTranscript);
    const llm = createMockLlm((prompt) => {
      if (prompt.includes("Source type: video-description")) {
        return { hasRecipe: false, isComplete: false };
      }
      return {
        hasRecipe: true,
        isComplete: true,
        recipe: {
          name: "Pasta",
          recipeIngredient: ["200g pasta", "salted water"],
          instructionSections: [{ sectionName: null, steps: ["Boil pasta for 8 minutes."] }],
        },
      };
    });

    const extractor = new VideoRecipeExtractor(composite, new LlmRecipeExtractor(llm));
    const result = await extractor.extract(new URL("https://www.youtube.com/watch?v=comp-subs"));

    expect(result.method).toBe("video-subtitles-llm");
    expect(metadataProvider.fetchMetadata).toHaveBeenCalledOnce();
    expect(downloader.fetchMetadata).toHaveBeenCalledOnce();
    expect(downloader.downloadSubtitles).toHaveBeenCalledOnce();
    expect(downloader.downloadAudio).not.toHaveBeenCalled();
  });
});

describe("Video provider config and factory", () => {
  it("defaults VIDEO_PROVIDER to ytdlp and validates Importly configuration", () => {
    const defaults = loadConfig({});
    expect(defaults.video.provider).toBe("ytdlp");
    expect(defaults.video.importly.baseUrl).toBe("https://api.importly.io");
    expect(defaults.video.importly.transcribeMode).toBe("auto");
    expect(defaults.video.importly.maxCostDollars).toBeUndefined();

    // Empty IMPORTLY_MAX_COST_DOLLARS stays undefined
    const emptyCap = loadConfig({ IMPORTLY_MAX_COST_DOLLARS: "   " });
    expect(emptyCap.video.importly.maxCostDollars).toBeUndefined();

    // VIDEO_PROVIDER=importly without IMPORTLY_API_KEY fails validation
    expect(() => loadConfig({ VIDEO_PROVIDER: "importly" })).toThrow(/IMPORTLY_API_KEY/);

    // IMPORTLY_MAX_COST_DOLLARS below $0.003 fails validation
    expect(() =>
      loadConfig({
        VIDEO_PROVIDER: "importly",
        IMPORTLY_API_KEY: "imp_key",
        IMPORTLY_MAX_COST_DOLLARS: "0.001",
      }),
    ).toThrow(/Invalid configuration/);

    // IMPORTLY_TRANSCRIBE_MODE=ai requires maxCostDollars >= 0.01 when VIDEO_PROVIDER=importly
    expect(() =>
      loadConfig({
        VIDEO_PROVIDER: "importly",
        IMPORTLY_API_KEY: "imp_key",
        IMPORTLY_TRANSCRIBE_MODE: "ai",
        IMPORTLY_MAX_COST_DOLLARS: "0.005",
      }),
    ).toThrow(/at least 0.01/);

    // Unused Importly settings do not block startup when VIDEO_PROVIDER=ytdlp
    expect(() =>
      loadConfig({
        VIDEO_PROVIDER: "ytdlp",
        IMPORTLY_TRANSCRIBE_MODE: "ai",
        IMPORTLY_MAX_COST_DOLLARS: "0.005",
      }),
    ).not.toThrow();

    // Oversized IMPORTLY_TIMEOUT_MS is rejected at startup
    expect(() =>
      loadConfig({
        IMPORTLY_TIMEOUT_MS: "4294967296",
      }),
    ).toThrow(/Invalid configuration/);

    // Valid Importly config creates ImportlyVideoSourceProvider
    const importlyCfg = loadConfig({
      VIDEO_PROVIDER: "importly",
      IMPORTLY_API_KEY: "imp_live_123",
      IMPORTLY_BASE_URL: "https://api.importly.io/",
      IMPORTLY_MAX_COST_DOLLARS: "0.5",
      IMPORTLY_WAIT_SECONDS: "45",
      IMPORTLY_TRANSCRIBE_MODE: "auto",
    });
    expect(importlyCfg.video.importly.baseUrl).toBe("https://api.importly.io");
    expect(importlyCfg.video.importly.maxCostDollars).toBe(0.5);

    const configuredImportly = createVideoSourceProvider(importlyCfg);
    expect(configuredImportly.providerName).toBe("importly");
    expect(configuredImportly.transcriptionProviderName).toBe("importly");
    expect(configuredImportly.provider).toBeInstanceOf(ImportlyVideoSourceProvider);

    const configuredYtDlp = createVideoSourceProvider(defaults);
    expect(configuredYtDlp.providerName).toBe("ytdlp");
    expect(configuredYtDlp.transcriptionProviderName).toBe("whisper-cli");
    expect(configuredYtDlp.provider).toBeInstanceOf(YtDlpVideoSourceProvider);
  });

  it("blocks livestreams, oversized durations, and oversized Whisper uploads before downloading or reading", async () => {
    const downloader: MediaDownloader = {
      fetchMetadata: vi.fn(),
      downloadSubtitles: vi.fn(),
      downloadAudio: vi.fn(),
    };
    const transcriber: Transcriber = {
      name: "mock",
      transcribe: vi.fn(),
    };
    const provider = new YtDlpVideoSourceProvider(downloader, transcriber, {
      maxDurationSeconds: 600,
    });

    await expect(
      provider.fetchTranscript(new URL("https://www.youtube.com/watch?v=live123"), {
        mode: "audio",
        metadata: { isLive: true, subtitles: [], automaticCaptions: [] },
      }),
    ).rejects.toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", status: 422 });

    await expect(
      provider.fetchTranscript(new URL("https://www.youtube.com/watch?v=long123"), {
        mode: "audio",
        metadata: { duration: 3600, subtitles: [], automaticCaptions: [] },
      }),
    ).rejects.toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", status: 422 });
    expect(downloader.downloadAudio).not.toHaveBeenCalled();

    // Even when options.metadata is omitted, fetchTranscript fetches metadata and enforces guards
    const autoDownloader: MediaDownloader = {
      fetchMetadata: vi.fn(async () => ({
        duration: 7200,
        subtitles: [],
        automaticCaptions: [],
      })),
      downloadSubtitles: vi.fn(),
      downloadAudio: vi.fn(),
    };
    const autoProvider = new YtDlpVideoSourceProvider(autoDownloader, transcriber, {
      maxDurationSeconds: 600,
    });
    await expect(
      autoProvider.fetchTranscript(new URL("https://www.youtube.com/watch?v=long456"), {
        mode: "auto",
      }),
    ).rejects.toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", status: 422 });
    await expect(
      autoProvider.fetchTranscript(new URL("https://www.youtube.com/watch?v=long789"), {
        mode: "audio",
      }),
    ).rejects.toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", status: 422 });
    expect(autoDownloader.downloadAudio).not.toHaveBeenCalled();

    const dir = await mkdtemp(join(tmpdir(), "whisper-limit-test-"));
    try {
      const filePath = join(dir, "big.mp3");
      await writeFile(filePath, Buffer.alloc(2048));
      const whisper = new OpenAiWhisperTranscriber({
        baseUrl: "https://api.openai.com/v1",
        model: "whisper-1",
        timeoutMs: 5000,
        maxFileBytes: 1024,
      });
      await expect(whisper.transcribe(filePath)).rejects.toMatchObject({
        code: "TRANSCRIPTION_FAILED",
        status: 422,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
