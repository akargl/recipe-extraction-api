import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  ApiKeyAuthenticator,
  createCloudLlmModel,
  createEdgeApp,
  ImportlyVideoSourceProvider,
  LlmRecipeExtractor,
  type AppEnv,
} from "@recipe-extraction/core/edge";
import type { Hono } from "hono";
import staticOpenApiSpec from "../../../openapi.json" with { type: "json" };
import { D1RecipeCache } from "./cache/d1-recipe-cache.js";
import {
  loadWorkerConfig,
  type CloudflareEnv,
  type ExtractionWorkflowParams,
  type WorkerConfig,
} from "./env.js";
import { D1JobStore } from "./jobs/d1-job-store.js";
import { WorkflowExtractionJobQueue } from "./jobs/workflow-job-queue.js";
import { createImportlyWebhookHandler } from "./webhooks/importly-webhook.js";
import {
  runExtractionWorkflow,
  type WorkflowStepRunner,
} from "./workflows/extraction-workflow.js";

const STATIC_OPENAPI_SPEC_JSON = JSON.stringify(staticOpenApiSpec);

// Only env keys actually consumed by createCloudflareApp() (excludes workflow-only secrets
// like OPENAI_API_KEY, ANTHROPIC_API_KEY, and IMPORTLY_API_KEY).
const APP_ENV_KEYS = [
  "LLM_PROVIDER",
  "OPENAI_MODEL",
  "ANTHROPIC_MODEL",
  "IMPORTLY_WEBHOOK_SECRET",
  "CACHE_ENABLED",
  "CACHE_TTL_MS",
  "JOBS_MAX_QUEUE_SIZE",
  "JOBS_MAX_QUEUE_SIZE_TEXT",
  "JOBS_MAX_QUEUE_SIZE_WEBPAGE",
  "JOBS_MAX_QUEUE_SIZE_VIDEO",
  "JOBS_RETRY_AFTER_SECONDS",
  "JOBS_SSE_HEARTBEAT_MS",
  "JOBS_SSE_POLL_INTERVAL_MS",
  "JOBS_SSE_MAX_POLLS",
  "AUTH_ENABLED",
  "API_KEYS",
] as const satisfies ReadonlyArray<keyof CloudflareEnv>;

type AppEnvSnapshot = Record<(typeof APP_ENV_KEYS)[number], string | undefined>;

function captureAppEnvSnapshot(env: CloudflareEnv): AppEnvSnapshot {
  const snapshot = {} as AppEnvSnapshot;
  for (const key of APP_ENV_KEYS) {
    const val = env[key];
    snapshot[key] = typeof val === "string" ? val : undefined;
  }
  return snapshot;
}

function appEnvMatches(snapshot: AppEnvSnapshot, env: CloudflareEnv): boolean {
  for (const key of APP_ENV_KEYS) {
    const val = env[key];
    const current = typeof val === "string" ? val : undefined;
    if (snapshot[key] !== current) {
      return false;
    }
  }
  return true;
}

interface CachedWorkerApp {
  db: D1Database;
  workflow: Workflow<ExtractionWorkflowParams>;
  envSnapshot: AppEnvSnapshot;
  app: Hono<AppEnv>;
}

let cachedWorkerApp: CachedWorkerApp | undefined;
let warnedUnauthenticatedWorker = false;

function createImportlyProviderIfConfigured(
  config: WorkerConfig,
): ImportlyVideoSourceProvider | undefined {
  if (!config.importly.apiKey) {
    return undefined;
  }
  return new ImportlyVideoSourceProvider({
    baseUrl: config.importly.baseUrl,
    apiKey: config.importly.apiKey,
    timeoutMs: config.importly.timeoutMs,
    pollIntervalMs: config.importly.pollIntervalMs,
    waitSeconds: config.importly.waitSeconds,
    transcribeMode: config.importly.transcribeMode,
    ...(config.importly.maxCostDollars !== undefined
      ? { maxCostDollars: config.importly.maxCostDollars }
      : {}),
  });
}

export class ExtractionWorkflow extends WorkflowEntrypoint<
  CloudflareEnv,
  ExtractionWorkflowParams
> {
  override async run(
    event: WorkflowEvent<ExtractionWorkflowParams>,
    step: WorkflowStep,
  ): Promise<{ status: "completed" | "failed" | "cancelled" }> {
    const config = loadWorkerConfig(this.env);
    const llm = createCloudLlmModel(config.llm);
    // Durable step.do() owns retries in Cloudflare Workflows, so disable inner SDK retries.
    const llmExtractor = new LlmRecipeExtractor(llm.model, {
      timeoutMs: llm.timeoutMs,
      maxRetries: 0,
    });
    const jobStore = new D1JobStore({ db: this.env.RECIPE_DB });
    const cache = config.cache.enabled
      ? new D1RecipeCache({ db: this.env.RECIPE_DB, ttlMs: config.cache.ttlMs })
      : undefined;
    const importlyProvider = createImportlyProviderIfConfigured(config);

    return runExtractionWorkflow(
      event.payload,
      step as unknown as WorkflowStepRunner,
      {
        config,
        jobStore,
        ...(cache !== undefined ? { cache } : {}),
        llmExtractor,
        ...(importlyProvider !== undefined ? { importlyProvider } : {}),
      },
      event.instanceId,
    );
  }
}

export function createCloudflareApp(env: CloudflareEnv): Hono<AppEnv> {
  const config = loadWorkerConfig(env);
  if (!config.auth.enabled && !warnedUnauthenticatedWorker) {
    warnedUnauthenticatedWorker = true;
    console.warn(
      "WARNING: Cloudflare Worker running with authentication disabled — /jobs/* endpoints are publicly accessible. Set API_KEYS or AUTH_ENABLED=true for production.",
    );
  }

  const llmModelId =
    config.llm.provider === "openai" ? config.llm.openai.model : config.llm.anthropic.model;

  const cache = config.cache.enabled
    ? new D1RecipeCache({ db: env.RECIPE_DB, ttlMs: config.cache.ttlMs })
    : undefined;
  const jobStore = new D1JobStore({ db: env.RECIPE_DB });
  const authenticator = new ApiKeyAuthenticator(config.auth);

  const jobQueue = new WorkflowExtractionJobQueue({
    store: jobStore,
    ...(cache !== undefined ? { cache } : {}),
    workflow: {
      create: (opts) => env.EXTRACTION_WORKFLOW.create(opts),
      terminate: async (instanceId) => {
        const instance = await env.EXTRACTION_WORKFLOW.get(instanceId);
        await instance.terminate();
      },
    },
    maxQueueSize: config.jobs.maxQueueSize,
    ...(config.jobs.maxQueueSizePerLane !== undefined
      ? { maxQueueSizePerLane: config.jobs.maxQueueSizePerLane }
      : {}),
    retryAfterSeconds: config.jobs.retryAfterSeconds,
    ssePollIntervalMs: config.jobs.ssePollIntervalMs,
    sseMaxPolls: config.jobs.sseMaxPolls,
  });

  const app = createEdgeApp({
    jobQueue,
    healthInfo: {
      llmProvider: config.llm.provider,
      llmModel: llmModelId,
      videoProvider: "importly",
      transcriptionProvider: "importly",
      cache: {
        enabled: cache !== undefined,
        backend: cache?.backend ?? "none",
      },
    },
    auth: config.auth,
    authenticator,
    staticOpenApiSpecJson: STATIC_OPENAPI_SPEC_JSON,
    sseHeartbeatMs: config.jobs.sseHeartbeatMs,
    enableLogger: false,
  });

  app.post(
    "/internal/webhooks/importly",
    createImportlyWebhookHandler({
      ...(config.webhooks.importlySecret !== undefined
        ? { webhookSecret: config.webhooks.importlySecret }
        : {}),
      jobStore,
      sendWorkflowEvent: async (instanceId, event) => {
        const instance = await env.EXTRACTION_WORKFLOW.get(instanceId);
        await instance.sendEvent(event);
      },
    }),
  );

  return app;
}

export function getOrCreateCloudflareApp(env: CloudflareEnv): Hono<AppEnv> {
  if (
    cachedWorkerApp &&
    cachedWorkerApp.db === env.RECIPE_DB &&
    cachedWorkerApp.workflow === env.EXTRACTION_WORKFLOW &&
    appEnvMatches(cachedWorkerApp.envSnapshot, env)
  ) {
    return cachedWorkerApp.app;
  }

  const app = createCloudflareApp(env);
  cachedWorkerApp = {
    db: env.RECIPE_DB,
    workflow: env.EXTRACTION_WORKFLOW,
    envSnapshot: captureAppEnvSnapshot(env),
    app,
  };
  return app;
}

export async function runScheduledCleanup(env: CloudflareEnv, now = Date.now): Promise<{
  prunedJobs: number;
  prunedCacheEntries: number;
}> {
  const config = loadWorkerConfig(env);
  const jobStore = new D1JobStore({ db: env.RECIPE_DB, now });
  const prunedJobs =
    config.jobs.retentionMs > 0 ? await jobStore.pruneExpired(now() - config.jobs.retentionMs) : 0;

  let prunedCacheEntries = 0;
  if (config.cache.enabled && config.cache.ttlMs > 0) {
    const cache = new D1RecipeCache({
      db: env.RECIPE_DB,
      ttlMs: config.cache.ttlMs,
      now,
    });
    prunedCacheEntries = await cache.pruneExpired();
  }

  return { prunedJobs, prunedCacheEntries };
}

export default {
  async fetch(
    request: Request,
    env: CloudflareEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const app = getOrCreateCloudflareApp(env);
    return app.fetch(request, env, ctx);
  },

  async scheduled(
    _controller: ScheduledController,
    env: CloudflareEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      runScheduledCleanup(env).then(({ prunedJobs, prunedCacheEntries }) => {
        console.log(
          `Scheduled D1 cleanup finished: pruned ${prunedJobs} expired jobs and ${prunedCacheEntries} expired cache entries.`,
        );
      }),
    );
  },
};
