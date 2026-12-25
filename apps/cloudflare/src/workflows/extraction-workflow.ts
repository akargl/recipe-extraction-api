import {
  AppError,
  assertPublicHostnameOrIp,
  canonicalizeSourceUrl,
  canonicalizeUrlExtractionResult,
  classifyUrl,
  ImportlyVideoSourceProvider,
  LlmRecipeExtractor,
  normalizeUrlForCache,
  parseHttpUrl,
  toJobError,
  type ExtractionResult,
  type ImportlyStepResult,
  type ImportlyTranscribeMode,
  type JobError,
  type RecipeSourceMetadata,
  type SchemaOrgRecipe,
  type VideoMetadata,
  type VideoTranscript,
} from "@recipe-extraction/core/edge";
import type { D1RecipeCache } from "../cache/d1-recipe-cache.js";
import type { ExtractionWorkflowParams, WorkerConfig } from "../env.js";
import {
  fetchAndParseWebpageEdge,
  type ParsedWebpageResult,
} from "../extractors/html-rewriter-webpage.js";
import type { D1JobStore } from "../jobs/d1-job-store.js";
import { buildSignedImportlyWebhookUrl } from "../webhooks/importly-webhook.js";

const MIN_USEFUL_TEXT_CHARS = 20;

export interface WorkflowStepRunner {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: {
      retries?: {
        limit: number;
        delay: string | number;
        backoff?: "constant" | "linear" | "exponential";
      };
      timeout?: string | number;
    },
    callback: () => Promise<T>,
  ): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
  waitForEvent<T = unknown>(
    name: string,
    options: { type: string; timeout?: string | number },
  ): Promise<{ payload: T }>;
}

export interface WorkflowRuntimeDeps {
  config: WorkerConfig;
  jobStore: D1JobStore;
  cache?: D1RecipeCache;
  llmExtractor: LlmRecipeExtractor;
  importlyProvider?: ImportlyVideoSourceProvider;
  fetchAndParseWebpage?: (url: URL) => Promise<ParsedWebpageResult>;
}

class JobCancelledError extends Error {
  constructor() {
    super("Job was cancelled.");
    this.name = "JobCancelledError";
  }
}

type StepOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; error: JobError };

async function assertStageUpdated(
  jobStore: D1JobStore,
  jobId: string,
  stage: Parameters<D1JobStore["updateStage"]>[1],
  detail?: string,
): Promise<void> {
  const updated = await jobStore.updateStage(jobId, stage, detail);
  if (!updated) {
    throw new JobCancelledError();
  }
}

function isRetryableNetworkOrUpstreamError(err: unknown): boolean {
  if (err instanceof AppError) {
    // 4xx errors (INVALID_URL, NO_RECIPE_FOUND, UNAUTHORIZED, etc.) and bot blocks should not be retried.
    if (err.status < 500 || err.code === "FETCH_BLOCKED" || err.code === "CONFIGURATION_ERROR") {
      return false;
    }
    const details = err.details;
    if (details && details.retryable === false) {
      return false;
    }
    const upstreamStatus = details?.upstreamStatus;
    if (typeof upstreamStatus === "number" && upstreamStatus >= 400 && upstreamStatus < 500 && upstreamStatus !== 429) {
      return false;
    }
    return true;
  }
  return true;
}

const WORKFLOW_JOB_ERROR_PREFIX = "WORKFLOW_JOB_ERROR:";

function decodeWorkflowJobError(err: unknown): JobError {
  if (err instanceof AppError) {
    return toJobError(err);
  }
  const message = err instanceof Error ? err.message : String(err);
  const idx = message.indexOf(WORKFLOW_JOB_ERROR_PREFIX);
  if (idx !== -1) {
    const jsonPart = message.slice(idx + WORKFLOW_JOB_ERROR_PREFIX.length);
    try {
      const parsed = JSON.parse(jsonPart) as Partial<JobError>;
      if (
        typeof parsed.code === "string" &&
        typeof parsed.message === "string" &&
        typeof parsed.status === "number"
      ) {
        return parsed as JobError;
      }
    } catch {
      // Fall back to default error conversion below.
    }
  }
  return toJobError(err);
}

async function runGuardedStep<T>(
  step: WorkflowStepRunner,
  name: string,
  fn: () => Promise<T>,
  retryLimit = 2,
): Promise<StepOutcome<T>> {
  return step.do(
    name,
    {
      retries: {
        limit: retryLimit,
        delay: "2 seconds",
        backoff: "exponential",
      },
    },
    async (): Promise<StepOutcome<T>> => {
      try {
        return { ok: true, data: await fn() };
      } catch (err) {
        if (err instanceof JobCancelledError) {
          return { ok: false, cancelled: true };
        }
        if (isRetryableNetworkOrUpstreamError(err)) {
          // Encode structured JobError into the Error message so Cloudflare Workflows'
          // RPC serialization preserves code/status/message if retries are exhausted.
          throw new Error(`${WORKFLOW_JOB_ERROR_PREFIX}${JSON.stringify(toJobError(err))}`);
        }
        return { ok: false, error: toJobError(err) };
      }
    },
  );
}

function resolveCanonicalVideoUrl(url: URL, video: VideoMetadata): string {
  if (video.webpageUrl !== undefined) {
    try {
      const parsedCandidate = parseHttpUrl(video.webpageUrl);
      assertPublicHostnameOrIp(parsedCandidate);
      if (
        !parsedCandidate.username &&
        !parsedCandidate.password &&
        classifyUrl(parsedCandidate) === classifyUrl(url)
      ) {
        return canonicalizeSourceUrl(parsedCandidate);
      }
    } catch {
      // Fall back to submitted URL.
    }
  }
  return canonicalizeSourceUrl(url);
}

function toVideoSourceMetadata(sourceUrl: string, video: VideoMetadata): RecipeSourceMetadata {
  const meta: RecipeSourceMetadata = { url: sourceUrl };
  if (video.title !== undefined) meta.title = video.title;
  if (video.thumbnail !== undefined) meta.image = video.thumbnail;
  const author = video.channel ?? video.uploader;
  if (author !== undefined) meta.author = author;
  return meta;
}

function buildCombinedTranscriptInput(
  description: string | undefined,
  transcript: string,
): string {
  const parts: string[] = [];
  if (description && description.trim().length > 0) {
    parts.push(`Video caption / description:\n${description.trim()}`);
  }
  parts.push(`Video audio transcript:\n${transcript.trim()}`);
  return parts.join("\n\n---\n\n");
}

async function writeUrlCacheSafe(
  cache: D1RecipeCache | undefined,
  parsedUrl: URL,
  result: ExtractionResult,
): Promise<void> {
  if (!cache) return;
  const keys = new Set<string>([normalizeUrlForCache(parsedUrl)]);
  if (result.sourceUrl !== undefined) {
    try {
      keys.add(normalizeUrlForCache(parseHttpUrl(result.sourceUrl)));
    } catch {
      // Ignore invalid source URLs for secondary cache aliasing.
    }
  }

  try {
    await cache.setMany(
      [...keys].map((cacheKey) => ({
        cacheKey,
        originalUrl: parsedUrl.href,
        result,
      })),
    );
  } catch (err) {
    console.warn("D1 recipe cache write failed:", err);
  }
}

async function awaitImportlyOperation<T>(params: {
  step: WorkflowStepRunner;
  deps: WorkflowRuntimeDeps;
  jobId: string;
  operationName: string;
  eventType: string;
  initial: ImportlyStepResult<T>;
  pollOnce: (importlyJobId: string) => Promise<ImportlyStepResult<T>>;
}): Promise<StepOutcome<T>> {
  const { step, deps, operationName, eventType, initial, pollOnce } = params;
  if (initial.status === "completed") {
    return { ok: true, data: initial.value as T };
  }

  const importlyJobId = initial.jobId!;
  const webhooksEnabled = Boolean(
    deps.config.webhooks.publicBaseUrl && deps.config.webhooks.importlySecret,
  );
  const timeoutSec = Math.max(15, Math.ceil(deps.config.importly.timeoutMs / 1000));

  if (webhooksEnabled) {
    try {
      // Treat the signed webhook strictly as a wake-up signal, then fetch authoritative status
      // for our exact upstream `importlyJobId` so an unsigned webhook body can never forge results.
      await step.waitForEvent(`wait-${operationName}`, {
        type: eventType,
        timeout: `${timeoutSec} seconds`,
      });
      const afterWebhook = await runGuardedStep(step, `poll-${operationName}-after-webhook`, () =>
        pollOnce(importlyJobId),
      );
      if (!afterWebhook.ok) return afterWebhook;
      if (afterWebhook.data.status === "completed") {
        return { ok: true, data: afterWebhook.data.value as T };
      }
    } catch {
      // Webhook wait timed out: do one final authoritative poll before reporting timeout.
      const finalPoll = await runGuardedStep(step, `poll-${operationName}-timeout-check`, () =>
        pollOnce(importlyJobId),
      );
      if (!finalPoll.ok) return finalPoll;
      if (finalPoll.data.status === "completed") {
        return { ok: true, data: finalPoll.data.value as T };
      }
      return {
        ok: false,
        error: {
          code: operationName.includes("metadata")
            ? "VIDEO_EXTRACTION_FAILED"
            : "TRANSCRIPTION_FAILED",
          message: `Importly ${operationName} timed out after ${deps.config.importly.timeoutMs}ms.`,
          status: 502,
        },
      };
    }
  }

  // Durable sleep-poll fallback when webhooks are not configured (or if woke early while still running).
  const pollIntervalSec = Math.max(2, Math.ceil(deps.config.importly.pollIntervalMs / 1000));
  const maxPolls = Math.max(1, Math.min(60, Math.ceil(timeoutSec / pollIntervalSec)));

  for (let attempt = 1; attempt <= maxPolls; attempt++) {
    await step.sleep(`sleep-${operationName}-${attempt}`, `${pollIntervalSec} seconds`);
    const polled = await runGuardedStep(step, `poll-${operationName}-${attempt}`, () =>
      pollOnce(importlyJobId),
    );
    if (!polled.ok) return polled;
    if (polled.data.status === "completed") {
      return { ok: true, data: polled.data.value as T };
    }
  }

  return {
    ok: false,
    error: {
      code: operationName.includes("metadata")
        ? "VIDEO_EXTRACTION_FAILED"
        : "TRANSCRIPTION_FAILED",
      message: `Importly ${operationName} timed out after ${deps.config.importly.timeoutMs}ms.`,
      status: 502,
    },
  };
}

/**
 * Durable multi-step extraction workflow runner supporting all three lanes (`text`, `webpage`, `video`).
 * Each heavy operation (HTMLRewriter parse, Importly API call, LLM call, D1 write) executes in its own
 * Workflow step so every step gets a fresh 10ms Free Tier CPU budget.
 */
export async function runExtractionWorkflow(
  params: ExtractionWorkflowParams,
  step: WorkflowStepRunner,
  deps: WorkflowRuntimeDeps,
  workflowInstanceId?: string,
): Promise<{ status: "completed" | "failed" | "cancelled" }> {
  const { jobId, lane, input } = params;

  const started = await step.do("mark-job-running", async () => {
    const job = await deps.jobStore.markRunning(jobId, workflowInstanceId);
    return job !== undefined;
  });

  if (!started) {
    // Job was already cancelled or pruned before the workflow started.
    return { status: "cancelled" };
  }

  const failAndReturn = async (error: JobError): Promise<{ status: "failed" }> => {
    await step.do("mark-job-failed", async () => {
      await deps.jobStore.fail(jobId, error);
      return true;
    });
    return { status: "failed" };
  };

  try {
    // -------------------------------------------------------------------------
    // LANE 1: PLAIN TEXT
    // -------------------------------------------------------------------------
    if (lane === "text" || input.kind === "text") {
      if (input.kind !== "text") {
        return failAndReturn({
          code: "INVALID_REQUEST",
          message: "Text lane requires text job input.",
          status: 400,
        });
      }

      const llmOutcome = await runGuardedStep(step, "extract-text-llm", async () => {
        await assertStageUpdated(
          deps.jobStore,
          jobId,
          "extracting_recipe",
          "Extracting recipe from plain text",
        );
        const assessment = await deps.llmExtractor.extract({
          content: input.text,
          inputKind: "plain-text",
        });
        if (!assessment.hasRecipe || !assessment.recipe) {
          throw new AppError(
            "NO_RECIPE_FOUND",
            assessment.reason ?? "Could not extract a recipe from the provided text.",
            422,
          );
        }
        return {
          recipe: assessment.recipe,
          method: "text-llm" as const,
        };
      });

      if (!llmOutcome.ok) {
        return llmOutcome.cancelled ? { status: "cancelled" } : failAndReturn(llmOutcome.error);
      }

      const completed = await step.do("complete-text-job", async () => {
        const updated = await deps.jobStore.complete(jobId, llmOutcome.data);
        if (!updated) {
          const existing = await deps.jobStore.getById(jobId);
          return existing?.status === "completed";
        }
        return true;
      });
      return { status: completed ? "completed" : "cancelled" };
    }

    const parsedUrl = parseHttpUrl(input.url);
    const skipCache = input.skipCache === true;

    const finalizeUrlResult = async (
      rawResult: ExtractionResult,
    ): Promise<{ status: "completed" | "cancelled" }> => {
      const completed = await step.do("cache-and-complete-url-job", async () => {
        const canonicalized = canonicalizeUrlExtractionResult(rawResult, parsedUrl);
        const resultWithCacheStatus: ExtractionResult = deps.cache
          ? { ...canonicalized, cacheStatus: skipCache ? "bypass" : "miss" }
          : canonicalized;

        // Guarded complete FIRST so a cancelled job can never publish to the shared cache.
        const updated = await deps.jobStore.complete(jobId, resultWithCacheStatus);
        if (!updated) {
          // Idempotent on Workflow step replay if D1 already committed `completed`.
          const existing = await deps.jobStore.getById(jobId);
          if (existing?.status === "completed") {
            await writeUrlCacheSafe(deps.cache, parsedUrl, canonicalized);
            return true;
          }
          return false;
        }

        await writeUrlCacheSafe(deps.cache, parsedUrl, canonicalized);
        return true;
      });
      return { status: completed ? "completed" : "cancelled" };
    };

    // -------------------------------------------------------------------------
    // LANE 2: WEBPAGE URL (HTMLRewriter + optional LLM in isolated step)
    // -------------------------------------------------------------------------
    if (lane === "webpage") {
      const fetchParse = await runGuardedStep(step, "fetch-and-parse-webpage", async () => {
        await assertStageUpdated(deps.jobStore, jobId, "fetching_page", "Fetching webpage content");
        if (deps.fetchAndParseWebpage) {
          return deps.fetchAndParseWebpage(parsedUrl);
        }
        return fetchAndParseWebpageEdge(parsedUrl, {
          fetchOptions: deps.config.http,
        });
      });

      if (!fetchParse.ok) {
        return fetchParse.cancelled ? { status: "cancelled" } : failAndReturn(fetchParse.error);
      }

      if (fetchParse.data.kind === "structured") {
        return await finalizeUrlResult(fetchParse.data.result);
      }

      const webpageTextPayload = fetchParse.data;

      // Structured schema missed -> isolate LLM extraction in its own 10ms CPU step.
      const llmOutcome = await runGuardedStep(step, "extract-webpage-llm", async () => {
        await assertStageUpdated(
          deps.jobStore,
          jobId,
          "extracting_recipe",
          "Extracting recipe from webpage text",
        );
        const assessment = await deps.llmExtractor.extract({
          content: webpageTextPayload.text,
          inputKind: "webpage",
          metadata: webpageTextPayload.metadata,
        });
        if (!assessment.hasRecipe || !assessment.recipe) {
          throw new AppError(
            "NO_RECIPE_FOUND",
            assessment.reason ?? "Could not extract a recipe from the webpage text.",
            422,
          );
        }
        return {
          recipe: assessment.recipe,
          method: "webpage-llm" as const,
          sourceUrl: webpageTextPayload.sourceUrl,
        };
      });

      if (!llmOutcome.ok) {
        return llmOutcome.cancelled ? { status: "cancelled" } : failAndReturn(llmOutcome.error);
      }

      return await finalizeUrlResult(llmOutcome.data);
    }

    // -------------------------------------------------------------------------
    // LANE 3: VIDEO URL (Importly.io + Webhook / Durable Sleep + LLM steps)
    // -------------------------------------------------------------------------
    const importly = deps.importlyProvider;
    if (!importly) {
      return failAndReturn({
        code: "CONFIGURATION_ERROR",
        message: "IMPORTLY_API_KEY must be configured to extract recipes from video URLs.",
        status: 500,
      });
    }

    const buildWebhook = async (eventType: string): Promise<string | undefined> => {
      if (!deps.config.webhooks.publicBaseUrl || !deps.config.webhooks.importlySecret) {
        return undefined;
      }
      return buildSignedImportlyWebhookUrl({
        publicBaseUrl: deps.config.webhooks.publicBaseUrl,
        secret: deps.config.webhooks.importlySecret,
        jobId,
        eventType,
      });
    };

    // Step 1: Fetch video metadata via Importly (limit POST retries to 1 to avoid duplicate paid jobs)
    const submitMeta = await runGuardedStep(
      step,
      "importly-submit-metadata",
      async () => {
        await assertStageUpdated(deps.jobStore, jobId, "fetching_metadata", "Fetching video metadata");
        const webhookUrl = await buildWebhook("importly-metadata");
        return importly.submitMetadataJob(parsedUrl, {
          ...(webhookUrl !== undefined ? { webhookUrl } : {}),
        });
      },
      1,
    );

    if (!submitMeta.ok) {
      return submitMeta.cancelled ? { status: "cancelled" } : await failAndReturn(submitMeta.error);
    }

    const metaOutcome = await awaitImportlyOperation<VideoMetadata>({
      step,
      deps,
      jobId,
      operationName: "metadata",
      eventType: "importly-metadata",
      initial: submitMeta.data,
      pollOnce: (id) => importly.pollMetadataJob(id),
    });

    if (!metaOutcome.ok) {
      return metaOutcome.cancelled ? { status: "cancelled" } : failAndReturn(metaOutcome.error);
    }

    const metadata = metaOutcome.data;
    const sourceUrl = resolveCanonicalVideoUrl(parsedUrl, metadata);
    const sourceMeta = toVideoSourceMetadata(sourceUrl, metadata);
    let partialDescriptionRecipe: SchemaOrgRecipe | undefined;

    // Step 2: Description-first LLM check (avoids Importly transcription cost if complete!)
    if (metadata.description && metadata.description.trim().length >= MIN_USEFUL_TEXT_CHARS) {
      const descOutcome = await runGuardedStep(step, "extract-video-description-llm", async () => {
        await assertStageUpdated(
          deps.jobStore,
          jobId,
          "extracting_recipe",
          "Extracting recipe from video description",
        );
        return deps.llmExtractor.extract({
          content: metadata.description!,
          inputKind: "video-description",
          metadata: sourceMeta,
        });
      });

      if (!descOutcome.ok) {
        return descOutcome.cancelled ? { status: "cancelled" } : failAndReturn(descOutcome.error);
      }

      if (descOutcome.data.hasRecipe && descOutcome.data.recipe) {
        if (descOutcome.data.isComplete) {
          return await finalizeUrlResult({
            recipe: descOutcome.data.recipe,
            method: "video-description-llm",
            sourceUrl,
          });
        }
        partialDescriptionRecipe = descOutcome.data.recipe;
      }
    }

    const tryAcquireTranscript = async (
      requestedMode: "auto" | "audio",
      stepPrefix: string,
      eventType: string,
    ): Promise<StepOutcome<VideoTranscript | undefined>> => {
      const submitted = await runGuardedStep(
        step,
        `importly-submit-${stepPrefix}`,
        async () => {
          const effectiveMode = importly.resolveTranscribeMode(requestedMode);
          if (effectiveMode === "captions") {
            await assertStageUpdated(
              deps.jobStore,
              jobId,
              "downloading_subtitles",
              "Fetching platform captions via Importly",
            );
          } else if (effectiveMode !== undefined) {
            await assertStageUpdated(
              deps.jobStore,
              jobId,
              "transcribing_audio",
              "Fetching video transcript via Importly",
            );
          }
          const webhookUrl = await buildWebhook(eventType);
          return importly.submitTranscriptJob(parsedUrl, {
            mode: requestedMode,
            ...(input.language !== undefined ? { language: input.language } : {}),
            ...(webhookUrl !== undefined ? { webhookUrl } : {}),
          });
        },
        1,
      );

      if (!submitted.ok) {
        return submitted;
      }

      const effectiveMode: ImportlyTranscribeMode | undefined = submitted.data.effectiveMode;
      if (effectiveMode === undefined) {
        return { ok: true, data: undefined };
      }

      return awaitImportlyOperation<VideoTranscript | undefined>({
        step,
        deps,
        jobId,
        operationName: stepPrefix,
        eventType,
        initial: submitted.data.step,
        pollOnce: (id) => importly.pollTranscriptJob(id, effectiveMode),
      });
    };

    const tryLlmOnTranscript = async (
      transcript: VideoTranscript,
      stepName: string,
    ): Promise<StepOutcome<ExtractionResult | undefined>> => {
      const trimmed = transcript.text.trim();
      if (trimmed.length < MIN_USEFUL_TEXT_CHARS) {
        return { ok: true, data: undefined };
      }

      return runGuardedStep(step, stepName, async () => {
        const isSubtitles = transcript.source === "subtitles";
        await assertStageUpdated(
          deps.jobStore,
          jobId,
          "extracting_recipe",
          isSubtitles
            ? "Extracting recipe from video subtitles"
            : "Extracting recipe from audio transcript",
        );
        const combined = buildCombinedTranscriptInput(metadata.description, trimmed);
        const assessment = await deps.llmExtractor.extract({
          content: combined,
          inputKind: "video-transcript",
          metadata: sourceMeta,
        });
        if (assessment.hasRecipe && assessment.recipe) {
          return {
            recipe: assessment.recipe,
            method: isSubtitles ? ("video-subtitles-llm" as const) : ("video-audio-llm" as const),
            sourceUrl,
          };
        }
        return undefined;
      });
    };

    // Step 3: Auto transcription (captions first, then Importly AI STT)
    const firstTranscriptOutcome = await tryAcquireTranscript(
      "auto",
      "transcribe-auto",
      "importly-transcribe-auto",
    );

    if (!firstTranscriptOutcome.ok) {
      if (firstTranscriptOutcome.cancelled) {
        return { status: "cancelled" };
      }
      if (partialDescriptionRecipe) {
        return await finalizeUrlResult({
          recipe: partialDescriptionRecipe,
          method: "video-description-llm",
          sourceUrl,
        });
      }
      return await failAndReturn(firstTranscriptOutcome.error);
    }

    if (firstTranscriptOutcome.data) {
      const extracted = await tryLlmOnTranscript(
        firstTranscriptOutcome.data,
        "extract-video-transcript-auto-llm",
      );
      if (!extracted.ok) {
        if (extracted.cancelled) {
          return { status: "cancelled" };
        }
        if (partialDescriptionRecipe) {
          return await finalizeUrlResult({
            recipe: partialDescriptionRecipe,
            method: "video-description-llm",
            sourceUrl,
          });
        }
        return await failAndReturn(extracted.error);
      }
      if (extracted.data) {
        return await finalizeUrlResult(extracted.data);
      }

      // If platform subtitles yielded no recipe, fall back to audio AI STT.
      if (firstTranscriptOutcome.data.source === "subtitles") {
        const audioOutcome = await tryAcquireTranscript(
          "audio",
          "transcribe-audio",
          "importly-transcribe-audio",
        );
        if (!audioOutcome.ok) {
          if (audioOutcome.cancelled) {
            return { status: "cancelled" };
          }
          if (partialDescriptionRecipe) {
            return await finalizeUrlResult({
              recipe: partialDescriptionRecipe,
              method: "video-description-llm",
              sourceUrl,
            });
          }
          return await failAndReturn(audioOutcome.error);
        }
        if (audioOutcome.data) {
          const audioExtracted = await tryLlmOnTranscript(
            audioOutcome.data,
            "extract-video-transcript-audio-llm",
          );
          if (!audioExtracted.ok) {
            if (audioExtracted.cancelled) {
              return { status: "cancelled" };
            }
            if (partialDescriptionRecipe) {
              return await finalizeUrlResult({
                recipe: partialDescriptionRecipe,
                method: "video-description-llm",
                sourceUrl,
              });
            }
            return await failAndReturn(audioExtracted.error);
          }
          if (audioExtracted.data) {
            return await finalizeUrlResult(audioExtracted.data);
          }
        }
      }
    }

    if (partialDescriptionRecipe) {
      return await finalizeUrlResult({
        recipe: partialDescriptionRecipe,
        method: "video-description-llm",
        sourceUrl,
      });
    }

    return await failAndReturn({
      code: "NO_RECIPE_FOUND",
      message: "Could not extract a recipe from the video description or audio transcript.",
      status: 422,
    });
  } catch (err) {
    return await failAndReturn(decodeWorkflowJobError(err));
  }
}
