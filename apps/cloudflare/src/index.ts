import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  createCloudLlmModel,
  createEdgeApp,
  ImportlyVideoSourceProvider,
  LlmRecipeExtractor,
} from "@recipe-extraction/core/edge";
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
    const llmExtractor = new LlmRecipeExtractor(llm.model, { timeoutMs: llm.timeoutMs });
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

export function createCloudflareApp(env: CloudflareEnv) {
  const config = loadWorkerConfig(env);
  const llmModelId =
    config.llm.provider === "openai" ? config.llm.openai.model : config.llm.anthropic.model;

  const cache = config.cache.enabled
    ? new D1RecipeCache({ db: env.RECIPE_DB, ttlMs: config.cache.ttlMs })
    : undefined;
  const jobStore = new D1JobStore({ db: env.RECIPE_DB });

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
    staticOpenApiSpec: staticOpenApiSpec as unknown as Record<string, unknown>,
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
    const app = createCloudflareApp(env);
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
