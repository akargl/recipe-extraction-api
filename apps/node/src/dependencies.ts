import {
  LlmRecipeExtractor,
  RecipeExtractionService,
  VideoRecipeExtractor,
  type AppDependencies,
  type RecipeCache,
} from "@recipe-extraction/core";
import { SqliteRecipeCache } from "./cache/sqlite-recipe-cache.js";
import type { AppConfig } from "./config.js";
import { WebpageRecipeExtractor } from "./extractors/webpage.js";
import { LocalExtractionJobQueue } from "./jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "./jobs/sqlite-job-store.js";
import { createLlmModel } from "./llm/factory.js";
import { createVideoSourceProvider } from "./video/factory.js";

export function createDependenciesFromConfig(config: AppConfig): AppDependencies {
  const llm = createLlmModel(config.llm);
  const llmExtractor = new LlmRecipeExtractor(llm.model, { timeoutMs: llm.timeoutMs });
  const videoSource = createVideoSourceProvider(config);

  let cache: RecipeCache | undefined;
  if (config.cache.enabled) {
    cache = new SqliteRecipeCache({
      dbPath: config.cache.dbPath,
      ttlMs: config.cache.ttlMs,
    });
  }

  const webpageExtractor = new WebpageRecipeExtractor(llmExtractor, config.http);
  const videoExtractor = new VideoRecipeExtractor(videoSource.provider, llmExtractor);
  const service = new RecipeExtractionService(webpageExtractor, videoExtractor, llmExtractor, cache);

  const jobStore = new SqliteJobQueueStore({
    dbPath: config.jobs.dbPath,
  });
  const jobQueue = new LocalExtractionJobQueue({
    store: jobStore,
    service,
    concurrency: config.jobs.concurrency,
    maxQueueSize: config.jobs.maxQueueSize,
    ...(config.jobs.maxQueueSizePerLane !== undefined
      ? { maxQueueSizePerLane: config.jobs.maxQueueSizePerLane }
      : {}),
    retryAfterSeconds: config.jobs.retryAfterSeconds,
    retentionMs: config.jobs.retentionMs,
    maxAttempts: config.jobs.maxAttempts,
  });

  return {
    jobQueue,
    healthInfo: {
      llmProvider: llm.providerName,
      llmModel: llm.modelId,
      videoProvider: videoSource.providerName,
      transcriptionProvider: videoSource.transcriptionProviderName,
      cache: {
        enabled: cache !== undefined,
        backend: cache?.backend ?? "none",
      },
    },
    auth: config.auth,
    sseHeartbeatMs: config.jobs.sseHeartbeatMs,
    enableLogger: true,
    close: async () => {
      await jobQueue.close();
      await cache?.close();
    },
  };
}
