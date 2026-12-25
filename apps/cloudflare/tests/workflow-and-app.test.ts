import {
  buildSchemaOrgRecipe,
  createEdgeApp,
  ImportlyVideoSourceProvider,
  type ExtractWithLlmInput,
  type JobSnapshot,
  type LlmRecipeAssessment,
  type LlmRecipeExtractor,
} from "@recipe-extraction/core/edge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { D1RecipeCache } from "../src/cache/d1-recipe-cache.js";
import { loadWorkerConfig, type ExtractionWorkflowParams } from "../src/env.js";
import { D1JobStore } from "../src/jobs/d1-job-store.js";
import { WorkflowExtractionJobQueue } from "../src/jobs/workflow-job-queue.js";
import {
  buildSignedImportlyWebhookUrl,
  createImportlyWebhookHandler,
} from "../src/webhooks/importly-webhook.js";
import {
  runExtractionWorkflow,
  type WorkflowStepRunner,
} from "../src/workflows/extraction-workflow.js";
import { createTestD1Database, type TestD1Database } from "./helpers/mock-d1.js";

const dbs: TestD1Database[] = [];

function setupDb(): TestD1Database {
  const db = createTestD1Database();
  dbs.push(db);
  return db;
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()?.close();
  }
});

function createMockLlm(
  handler: (input: ExtractWithLlmInput) => LlmRecipeAssessment,
): LlmRecipeExtractor {
  return {
    extract: vi.fn(async (input: ExtractWithLlmInput) => handler(input)),
  } as unknown as LlmRecipeExtractor;
}

function createFakeWorkflowStep(options?: {
  onWaitForEvent?: (type: string) => Promise<{ payload: unknown }>;
}): {
  step: WorkflowStepRunner;
  executedSteps: string[];
  sleeps: Array<{ name: string; duration: string | number }>;
} {
  const executedSteps: string[] = [];
  const sleeps: Array<{ name: string; duration: string | number }> = [];

  const step: WorkflowStepRunner = {
    async do(name: string, configOrCb: unknown, maybeCb?: () => Promise<unknown>) {
      executedSteps.push(name);
      const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<unknown>) : maybeCb!;
      return cb() as Promise<never>;
    },
    async sleep(name: string, duration: string | number) {
      sleeps.push({ name, duration });
    },
    async waitForEvent(name: string, opts: { type: string }) {
      executedSteps.push(name);
      if (!options?.onWaitForEvent) {
        throw new Error(`Unexpected waitForEvent("${opts.type}")`);
      }
      return options.onWaitForEvent(opts.type) as Promise<{ payload: never }>;
    },
  };

  return { step, executedSteps, sleeps };
}

describe("Cloudflare Worker config, Workflows, Webhooks, and App", () => {
  it("validates Worker config strictly (fail-closed auth and Importly cost floor)", () => {
    const defaults = loadWorkerConfig({});
    expect(defaults.llm.provider).toBe("openai");
    expect(defaults.http.maxBytes).toBe(1_572_864);
    expect(defaults.auth.enabled).toBe(false);

    expect(() => loadWorkerConfig({ AUTH_ENABLED: "true" })).toThrow(/AUTH_ENABLED is true/);
    expect(() =>
      loadWorkerConfig({
        IMPORTLY_TRANSCRIBE_MODE: "ai",
        IMPORTLY_MAX_COST_DOLLARS: "0.005",
      }),
    ).toThrow(/at least 0.01/);
  });

  it("executes plain-text and webpage (structured + LLM fallback) lanes across isolated Workflow steps", async () => {
    const { db } = setupDb();
    const config = loadWorkerConfig({ OPENAI_API_KEY: "test-key" });
    const jobStore = new D1JobStore({ db });
    const cache = new D1RecipeCache({ db });
    const llmExtractor = createMockLlm((input) => ({
      hasRecipe: true,
      isComplete: true,
      recipe: buildSchemaOrgRecipe(
        {
          name: input.inputKind === "plain-text" ? "Quick Omelette" : "Unstructured Stew",
          ingredientSections: [{ ingredients: ["2 eggs", "butter"] }],
          instructionSections: [{ steps: ["Beat eggs and fry in butter."] }],
        },
        input.metadata,
      ),
    }));

    // 1. Plain-text lane
    const textEnq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "text",
      input: { kind: "text", text: "2 eggs and butter, fry in pan" },
      maxQueueSize: 10,
    });
    if (textEnq.kind !== "enqueued") throw new Error("expected enqueued");

    const textWf = createFakeWorkflowStep();
    const textOutcome = await runExtractionWorkflow(
      { jobId: textEnq.job.id, lane: "text", input: textEnq.job.input },
      textWf.step,
      { config, jobStore, cache, llmExtractor },
      textEnq.job.id,
    );
    expect(textOutcome.status).toBe("completed");
    expect(textWf.executedSteps).toEqual([
      "mark-job-running",
      "extract-text-llm",
      "complete-text-job",
    ]);
    expect((await jobStore.getById(textEnq.job.id))?.result?.recipe.name).toBe("Quick Omelette");

    // 2. Webpage lane: structured JSON-LD fast-path skips LLM step completely
    const webStructEnq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/structured?utm_source=test",
        normalizedUrl: "https://example.com/structured",
      },
      maxQueueSize: 10,
    });
    if (webStructEnq.kind !== "enqueued") throw new Error("expected enqueued");

    const structWf = createFakeWorkflowStep();
    await runExtractionWorkflow(
      { jobId: webStructEnq.job.id, lane: "webpage", input: webStructEnq.job.input },
      structWf.step,
      {
        config,
        jobStore,
        cache,
        llmExtractor,
        fetchAndParseWebpage: async () => ({
          kind: "structured",
          result: {
            recipe: {
              "@context": "https://schema.org",
              "@type": "Recipe",
              name: "Structured Pie",
              url: "https://example.com/canonical-pie",
              recipeIngredient: ["apples"],
            },
            method: "json-ld",
            sourceUrl: "https://example.com/canonical-pie",
          },
        }),
      },
      webStructEnq.job.id,
    );
    expect(structWf.executedSteps).toEqual([
      "mark-job-running",
      "fetch-and-parse-webpage",
      "cache-and-complete-url-job",
    ]);
    // Cached under both submitted and canonical URL
    expect((await cache.get("https://example.com/structured"))?.recipe.name).toBe("Structured Pie");
    expect((await cache.get("https://example.com/canonical-pie"))?.recipe.name).toBe(
      "Structured Pie",
    );

    // 3. Webpage lane: unstructured fallback runs LLM in its own separate Workflow step
    const webLlmEnq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/unstructured",
        normalizedUrl: "https://example.com/unstructured",
      },
      maxQueueSize: 10,
    });
    if (webLlmEnq.kind !== "enqueued") throw new Error("expected enqueued");

    const llmWf = createFakeWorkflowStep();
    await runExtractionWorkflow(
      { jobId: webLlmEnq.job.id, lane: "webpage", input: webLlmEnq.job.input },
      llmWf.step,
      {
        config,
        jobStore,
        cache,
        llmExtractor,
        fetchAndParseWebpage: async () => ({
          kind: "needs_llm",
          sourceUrl: "https://example.com/unstructured",
          text: "2 eggs and butter, simmer gently.",
          metadata: { url: "https://example.com/unstructured", title: "Stew" },
        }),
      },
      webLlmEnq.job.id,
    );
    expect(llmWf.executedSteps).toEqual([
      "mark-job-running",
      "fetch-and-parse-webpage",
      "extract-webpage-llm",
      "cache-and-complete-url-job",
    ]);
    expect((await jobStore.getById(webLlmEnq.job.id))?.result?.method).toBe("webpage-llm");
  });

  it("executes video lane with Importly webhooks (waitForEvent) and skips polling subrequests", async () => {
    const { db } = setupDb();
    const config = loadWorkerConfig({
      OPENAI_API_KEY: "test-key",
      IMPORTLY_API_KEY: "imp_test_key",
      PUBLIC_BASE_URL: "https://recipe-api.example.workers.dev",
      IMPORTLY_WEBHOOK_SECRET: "super-secret-webhook-signing-key",
    });
    const jobStore = new D1JobStore({ db });
    const cache = new D1RecipeCache({ db });

    const seenWebhookUrls: string[] = [];
    const importlyFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (typeof body.webhookUrl === "string") {
        seenWebhookUrls.push(body.webhookUrl);
      }

      if (url.endsWith("/metadata")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { jobId: "imp_meta_1", status: "queued" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/metadata/status?id=imp_meta_1")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: "imp_meta_1",
              status: "completed",
              result: {
                title: "Best Reel Tacos",
                description: "Full recipe in the audio! Follow for more.",
                uploader: "ChefReel",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/transcribe")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { jobId: "imp_tr_1", status: "running" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/transcribe/status?id=imp_tr_1")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: "imp_tr_1",
              status: "completed",
              result: {
                text: "Take warm tortillas and fill them with seasoned black beans.",
                source: "importly",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected Importly fetch URL: ${url}`);
    });

    const importlyProvider = new ImportlyVideoSourceProvider(
      {
        baseUrl: config.importly.baseUrl,
        apiKey: config.importly.apiKey!,
        timeoutMs: config.importly.timeoutMs,
        pollIntervalMs: config.importly.pollIntervalMs,
        waitSeconds: config.importly.waitSeconds,
        transcribeMode: config.importly.transcribeMode,
      },
      { fetchImpl: importlyFetch as unknown as typeof fetch },
    );

    const llmExtractor = createMockLlm((input) => {
      if (input.inputKind === "video-description") {
        return { hasRecipe: false, isComplete: false, reason: "Link in bio only" };
      }
      return {
        hasRecipe: true,
        isComplete: true,
        recipe: buildSchemaOrgRecipe(
          {
            name: "Reel Tacos",
            ingredientSections: [{ ingredients: ["tortillas", "beans"] }],
            instructionSections: [{ steps: ["Warm tortillas and fill."] }],
          },
          input.metadata,
        ),
      };
    });

    const enq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "video",
      input: {
        kind: "url",
        url: "https://www.instagram.com/reel/ABC123/",
        normalizedUrl: "https://www.instagram.com/reel/ABC123/",
      },
      maxQueueSize: 10,
    });
    if (enq.kind !== "enqueued") throw new Error("expected enqueued");

    const wf = createFakeWorkflowStep({
      onWaitForEvent: async () => ({
        // Even an untrusted/forged webhook body is ignored; Workflow polls Importly authoritatively!
        payload: { receivedAt: Date.now(), forged: true },
      }),
    });

    const outcome = await runExtractionWorkflow(
      { jobId: enq.job.id, lane: "video", input: enq.job.input },
      wf.step,
      { config, jobStore, cache, llmExtractor, importlyProvider },
      enq.job.id,
    );

    expect(outcome.status).toBe("completed");
    // 1 POST + 1 authoritative status GET per operation (4 total), zero sleep-polling loops!
    expect(importlyFetch).toHaveBeenCalledTimes(4);
    expect(seenWebhookUrls).toHaveLength(2);
    expect(seenWebhookUrls[0]).toContain("/internal/webhooks/importly?");
    expect(wf.sleeps).toHaveLength(0);

    const finished = await jobStore.getById(enq.job.id);
    expect(finished?.result?.method).toBe("video-audio-llm");
    expect(finished?.result?.recipe.name).toBe("Reel Tacos");
  });

  it("verifies HMAC signatures on /internal/webhooks/importly and forwards valid events to Workflows", async () => {
    const { db } = setupDb();
    const jobStore = new D1JobStore({ db });
    const secret = "webhook-secret-token-123456";

    const enq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "video",
      input: {
        kind: "url",
        url: "https://youtu.be/abc123",
        normalizedUrl: "https://www.youtube.com/watch?v=abc123",
      },
      maxQueueSize: 10,
    });
    if (enq.kind !== "enqueued") throw new Error("expected enqueued");
    await jobStore.markRunning(enq.job.id, "wf_instance_42");

    const delivered: Array<{ instanceId: string; event: { type: string; payload: unknown } }> = [];
    const jobQueue = new WorkflowExtractionJobQueue({
      store: jobStore,
      workflow: {
        create: vi.fn(async ({ id }) => ({ id: id ?? "wf_1" })),
        terminate: vi.fn(async () => {}),
      },
      maxQueueSize: 10,
    });

    const app = createEdgeApp({
      jobQueue,
      healthInfo: {
        llmProvider: "openai",
        llmModel: "gpt-4o-mini",
        videoProvider: "importly",
        transcriptionProvider: "importly",
        cache: { enabled: true, backend: "d1" },
      },
      staticOpenApiSpec: { openapi: "3.1.0", info: { title: "Test", version: "1.0.0" }, paths: {} },
    });

    app.post(
      "/internal/webhooks/importly",
      createImportlyWebhookHandler({
        webhookSecret: secret,
        jobStore,
        sendWorkflowEvent: async (instanceId, event) => {
          delivered.push({ instanceId, event });
        },
      }),
    );

    // Static OpenAPI endpoint works without hono-openapi runtime reflection
    const specRes = await app.request("/openapi.json");
    expect(specRes.status).toBe(200);
    expect((await specRes.json()).openapi).toBe("3.1.0");

    const signedUrl = await buildSignedImportlyWebhookUrl({
      publicBaseUrl: "https://api.example.com",
      secret,
      jobId: enq.job.id,
      eventType: "importly-metadata",
    });
    const pathAndQuery = new URL(signedUrl).pathname + new URL(signedUrl).search;

    // Tampered signature -> 401
    const badRes = await app.request(`${pathAndQuery.replace(/sig=[0-9a-f]+/, "sig=deadbeef")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "completed" }),
    });
    expect(badRes.status).toBe(401);

    // Valid signature -> 200 and delivers wake-up signal (not untrusted body) to workflow instance
    const okRes = await app.request(pathAndQuery, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "completed", result: { title: "Forged" } }),
    });
    expect(okRes.status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.instanceId).toBe("wf_instance_42");
    expect(delivered[0]?.event.type).toBe("importly-metadata");
    expect(delivered[0]?.event.payload).toMatchObject({ receivedAt: expect.any(Number) });
    expect((delivered[0]?.event.payload as Record<string, unknown>).result).toBeUndefined();
  });

  it("handles instant D1 cache hits, Workflow launch + cancel terminate, and bounded D1-polling SSE", async () => {
    const { db } = setupDb();
    const jobStore = new D1JobStore({ db });
    const cache = new D1RecipeCache({ db });
    const launched: ExtractionWorkflowParams[] = [];
    const terminated: string[] = [];

    const jobQueue = new WorkflowExtractionJobQueue({
      store: jobStore,
      cache,
      workflow: {
        create: async ({ id, params }) => {
          launched.push(params);
          return { id: id ?? params.jobId };
        },
        terminate: async (instanceId) => {
          terminated.push(instanceId);
        },
      },
      maxQueueSize: 10,
      ssePollIntervalMs: 10,
      sseMaxPolls: 5,
    });

    const app = createEdgeApp({
      jobQueue,
      healthInfo: {
        llmProvider: "openai",
        llmModel: "gpt-4o-mini",
        videoProvider: "importly",
        transcriptionProvider: "importly",
        cache: { enabled: true, backend: "d1" },
      },
      auth: {
        enabled: true,
        apiKeys: [{ id: "edge", secret: "edge-api-secret-key-123456" }],
      },
    });

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer edge-api-secret-key-123456",
    };

    // Pre-populate D1 cache -> instant 200 OK without launching a workflow
    await cache.set("https://example.com/cached", "https://example.com/cached", {
      recipe: {
        "@context": "https://schema.org",
        "@type": "Recipe",
        name: "Cached Cake",
        recipeIngredient: ["flour"],
      },
      method: "json-ld",
      sourceUrl: "https://example.com/cached",
    });

    const hitRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://example.com/cached" }),
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("x-cache")).toBe("HIT");
    expect(launched).toHaveLength(0);

    // Fresh text job launches Workflow and streams SSE updates via D1 polling
    const submitRes = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Boil water and add noodles." }),
    });
    expect(submitRes.status).toBe(202);
    const job = (await submitRes.json()) as JobSnapshot;
    expect(launched).toHaveLength(1);

    // Open SSE stream and complete job asynchronously in D1
    const ssePromise = app.request(`/jobs/${job.id}/events`, {
      headers: { Authorization: "Bearer edge-api-secret-key-123456" },
    });

    setTimeout(async () => {
      await jobStore.markRunning(job.id, job.id);
      await jobStore.complete(job.id, {
        recipe: {
          "@context": "https://schema.org",
          "@type": "Recipe",
          name: "Noodles",
          recipeIngredient: ["noodles"],
        },
        method: "text-llm",
      });
    }, 15);

    const sseRes = await ssePromise;
    expect(sseRes.status).toBe(200);
    const sseBody = await sseRes.text();
    expect(sseBody).toContain("event: snapshot");
    expect(sseBody).toContain(`id: ${job.id}:terminal`);
    expect(sseBody).toContain("event: completed");
    expect(sseBody).toContain("Noodles");

    // Reconnecting with a pre-terminal Last-Event-ID (e.g. after SSE poll window close) STILL delivers terminal event!
    const reconnectFromSnapshot = await app.request(`/jobs/${job.id}/events`, {
      headers: {
        Authorization: "Bearer edge-api-secret-key-123456",
        "Last-Event-ID": `${job.id}:0`,
      },
    });
    expect(reconnectFromSnapshot.status).toBe(200);
    expect(await reconnectFromSnapshot.text()).toContain("event: completed");

    // Reconnecting AFTER receiving the terminal event returns 204 No Content to stop EventSource loops
    const reconnectAfterTerminal = await app.request(`/jobs/${job.id}/events`, {
      headers: {
        Authorization: "Bearer edge-api-secret-key-123456",
        "Last-Event-ID": `${job.id}:terminal`,
      },
    });
    expect(reconnectAfterTerminal.status).toBe(204);

    // Cancel another queued job -> terminates its Workflow instance
    const cancelSubmit = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Toast bread" }),
    });
    const toCancel = (await cancelSubmit.json()) as JobSnapshot;
    const cancelRes = await app.request(`/jobs/${toCancel.id}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer edge-api-secret-key-123456" },
    });
    expect(cancelRes.status).toBe(200);
    expect(terminated).toEqual([toCancel.id]);
  });

  it("invokes fetch without binding Importly provider as `this` and preserves JobError across Workflow RPC retries", async () => {
    const { db } = setupDb();
    const config = loadWorkerConfig({
      OPENAI_API_KEY: "test-key",
      IMPORTLY_API_KEY: "imp_test_key",
    });
    const jobStore = new D1JobStore({ db });

    // Simulate workerd WebIDL fetch strictness: throws TypeError if called with non-global `this`
    const strictWorkerdFetch = vi.fn(async function (this: unknown) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect `this` reference");
      }
      throw new Error("ECONNREFUSED");
    });

    const importlyProvider = new ImportlyVideoSourceProvider(
      {
        baseUrl: config.importly.baseUrl,
        apiKey: config.importly.apiKey!,
        timeoutMs: config.importly.timeoutMs,
        pollIntervalMs: config.importly.pollIntervalMs,
        waitSeconds: config.importly.waitSeconds,
        transcribeMode: config.importly.transcribeMode,
      },
      { fetchImpl: strictWorkerdFetch as unknown as typeof fetch },
    );

    const enq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "video",
      input: {
        kind: "url",
        url: "https://www.instagram.com/reel/XYZ/",
        normalizedUrl: "https://www.instagram.com/reel/XYZ/",
      },
      maxQueueSize: 10,
    });
    if (enq.kind !== "enqueued") throw new Error("expected enqueued");

    // Simulate Cloudflare Workflows RPC error serialization (stripping custom Error prototypes)
    const rpcStep: WorkflowStepRunner = {
      async do(_name, configOrCb, maybeCb) {
        const cb =
          typeof configOrCb === "function" ? (configOrCb as () => Promise<unknown>) : maybeCb!;
        try {
          return (await cb()) as never;
        } catch (err) {
          throw new Error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
      async sleep() {},
      async waitForEvent() {
        throw new Error("not used");
      },
    };

    const outcome = await runExtractionWorkflow(
      { jobId: enq.job.id, lane: "video", input: enq.job.input },
      rpcStep,
      {
        config,
        jobStore,
        llmExtractor: createMockLlm(() => ({ hasRecipe: false, isComplete: false })),
        importlyProvider,
      },
      enq.job.id,
    );

    expect(outcome.status).toBe("failed");
    const failedJob = await jobStore.getById(enq.job.id);
    // Must NOT fail with Illegal invocation or degrade to 500 INTERNAL_ERROR!
    expect(failedJob?.error?.code).toBe("VIDEO_EXTRACTION_FAILED");
    expect(failedJob?.error?.status).toBe(502);
    expect(failedJob?.error?.message).toContain("ECONNREFUSED");
    expect(failedJob?.error?.message).not.toContain("Illegal invocation");
  });

  it("aborts workflow before paid LLM step when job was cancelled between steps", async () => {
    const { db } = setupDb();
    const config = loadWorkerConfig({ OPENAI_API_KEY: "test-key" });
    const jobStore = new D1JobStore({ db });
    const llmExtract = vi.fn(async () => ({
      hasRecipe: true,
      isComplete: true,
      recipe: buildSchemaOrgRecipe({
        name: "Should Never Run",
        ingredientSections: [{ ingredients: ["flour"] }],
        instructionSections: [{ steps: ["bake"] }],
      }),
    }));
    const llmExtractor = { extract: llmExtract } as unknown as LlmRecipeExtractor;

    const enq = await jobStore.enqueue({
      ownerId: "anon",
      lane: "webpage",
      input: {
        kind: "url",
        url: "https://example.com/slow-page",
        normalizedUrl: "https://example.com/slow-page",
      },
      maxQueueSize: 10,
    });
    if (enq.kind !== "enqueued") throw new Error("expected enqueued");

    const wf = createFakeWorkflowStep();
    const outcome = await runExtractionWorkflow(
      { jobId: enq.job.id, lane: "webpage", input: enq.job.input },
      wf.step,
      {
        config,
        jobStore,
        llmExtractor,
        fetchAndParseWebpage: async () => {
          // Simulate client cancelling the job during webpage fetch
          await jobStore.cancel(enq.job.id, "anon");
          return {
            kind: "needs_llm",
            sourceUrl: "https://example.com/slow-page",
            text: "200g flour, 2 eggs, fry in butter.",
            metadata: { url: "https://example.com/slow-page" },
          };
        },
      },
      enq.job.id,
    );

    expect(outcome.status).toBe("cancelled");
    expect(llmExtract).not.toHaveBeenCalled();
  });

  it("reuses cached Worker app instance across requests and invalidates on env/binding change", async () => {
    vi.doMock("cloudflare:workers", () => ({
      WorkflowEntrypoint: class {},
    }));
    const { getOrCreateCloudflareApp } = await import("../src/index.js");

    const { db } = setupDb();
    const { db: db2 } = setupDb();
    const workflow = {
      create: vi.fn(async ({ id }: { id?: string }) => ({ id: id ?? "wf_1" })),
      get: vi.fn(),
    } as unknown as Workflow<ExtractionWorkflowParams>;

    const baseEnv = {
      RECIPE_DB: db,
      EXTRACTION_WORKFLOW: workflow,
      AUTH_ENABLED: "false",
      OPENAI_API_KEY: "sk-1",
    };

    const app1 = getOrCreateCloudflareApp(baseEnv);
    const app2 = getOrCreateCloudflareApp({ ...baseEnv, OPENAI_API_KEY: "sk-2" });
    // Workflow-only secrets do not invalidate the HTTP app cache
    expect(app2).toBe(app1);

    // Changing API_KEYS or D1 binding invalidates and rebuilds cleanly
    const app3 = getOrCreateCloudflareApp({
      ...baseEnv,
      AUTH_ENABLED: "true",
      API_KEYS: "client:secret-token-123456",
    });
    expect(app3).not.toBe(app1);

    const app4 = getOrCreateCloudflareApp({
      ...baseEnv,
      RECIPE_DB: db2,
      AUTH_ENABLED: "true",
      API_KEYS: "client:secret-token-123456",
    });
    expect(app4).not.toBe(app3);
  });
});
