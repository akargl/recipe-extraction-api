import {
  AppError,
  parseApiKeysEnv,
  type AuthConfig,
  type CloudLlmConfig,
  type ImportlyTranscribeMode,
  type JobInput,
  type JobLane,
} from "@recipe-extraction/core/edge";
import { z } from "zod/v4";

export interface ExtractionWorkflowParams {
  jobId: string;
  lane: JobLane;
  input: JobInput;
}

export interface CloudflareEnv {
  RECIPE_DB: D1Database;
  EXTRACTION_WORKFLOW: Workflow<ExtractionWorkflowParams>;

  LLM_PROVIDER?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  OPENAI_TIMEOUT_MS?: string;
  ANTHROPIC_BASE_URL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  ANTHROPIC_TIMEOUT_MS?: string;

  IMPORTLY_BASE_URL?: string;
  IMPORTLY_API_KEY?: string;
  IMPORTLY_TIMEOUT_MS?: string;
  IMPORTLY_POLL_INTERVAL_MS?: string;
  IMPORTLY_WAIT_SECONDS?: string;
  IMPORTLY_TRANSCRIBE_MODE?: string;
  IMPORTLY_MAX_COST_DOLLARS?: string;

  PUBLIC_BASE_URL?: string;
  IMPORTLY_WEBHOOK_SECRET?: string;

  FETCH_TIMEOUT_MS?: string;
  FETCH_MAX_BYTES?: string;

  CACHE_ENABLED?: string;
  CACHE_TTL_MS?: string;

  JOBS_MAX_QUEUE_SIZE?: string;
  JOBS_MAX_QUEUE_SIZE_TEXT?: string;
  JOBS_MAX_QUEUE_SIZE_WEBPAGE?: string;
  JOBS_MAX_QUEUE_SIZE_VIDEO?: string;
  JOBS_RETENTION_MS?: string;
  JOBS_RETRY_AFTER_SECONDS?: string;
  JOBS_SSE_HEARTBEAT_MS?: string;
  JOBS_SSE_POLL_INTERVAL_MS?: string;
  JOBS_SSE_MAX_POLLS?: string;

  AUTH_ENABLED?: string;
  API_KEYS?: string;
}

const booleanStringSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const workerEnvSchema = z
  .object({
    LLM_PROVIDER: z.enum(["openai", "anthropic"]).default("openai"),

    OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_MODEL: z.string().min(1).default("gpt-4o-mini"),
    OPENAI_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

    ANTHROPIC_BASE_URL: z.string().url().default("https://api.anthropic.com"),
    ANTHROPIC_API_KEY: z.string().optional(),
    ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-4-20250514"),
    ANTHROPIC_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

    IMPORTLY_BASE_URL: z.string().url().default("https://api.importly.io"),
    IMPORTLY_API_KEY: z.string().optional(),
    IMPORTLY_TIMEOUT_MS: z.coerce.number().int().positive().max(3_600_000).default(180_000),
    IMPORTLY_POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).max(30_000).default(4_000),
    IMPORTLY_WAIT_SECONDS: z.coerce.number().int().min(0).max(60).default(30),
    IMPORTLY_TRANSCRIBE_MODE: z.enum(["auto", "captions", "ai"]).default("auto"),
    IMPORTLY_MAX_COST_DOLLARS: z.coerce.number().finite().min(0.003).optional(),

    PUBLIC_BASE_URL: z.string().url().optional(),
    IMPORTLY_WEBHOOK_SECRET: z.string().min(16).optional(),

    FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
    FETCH_MAX_BYTES: z.coerce.number().int().positive().max(4 * 1024 * 1024).default(1_572_864),

    CACHE_ENABLED: booleanStringSchema.default(true),
    CACHE_TTL_MS: z.coerce.number().int().min(0).default(0),

    JOBS_MAX_QUEUE_SIZE: z.coerce.number().int().min(1).max(10_000).default(100),
    JOBS_MAX_QUEUE_SIZE_TEXT: z.coerce.number().int().min(0).max(10_000).default(0),
    JOBS_MAX_QUEUE_SIZE_WEBPAGE: z.coerce.number().int().min(0).max(10_000).default(0),
    JOBS_MAX_QUEUE_SIZE_VIDEO: z.coerce.number().int().min(0).max(10_000).default(0),
    JOBS_RETENTION_MS: z.coerce.number().int().min(0).default(24 * 60 * 60 * 1000),
    JOBS_RETRY_AFTER_SECONDS: z.coerce.number().int().min(1).max(3600).default(5),
    JOBS_SSE_HEARTBEAT_MS: z.coerce.number().int().min(1_000).max(300_000).default(15_000),
    JOBS_SSE_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(15_000).default(1_500),
    JOBS_SSE_MAX_POLLS: z.coerce.number().int().min(1).max(45).default(35),

    AUTH_ENABLED: booleanStringSchema.optional(),
    API_KEYS: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    const laneCaps: Array<[string, number]> = [
      ["JOBS_MAX_QUEUE_SIZE_TEXT", data.JOBS_MAX_QUEUE_SIZE_TEXT],
      ["JOBS_MAX_QUEUE_SIZE_WEBPAGE", data.JOBS_MAX_QUEUE_SIZE_WEBPAGE],
      ["JOBS_MAX_QUEUE_SIZE_VIDEO", data.JOBS_MAX_QUEUE_SIZE_VIDEO],
    ];
    for (const [key, limit] of laneCaps) {
      if (limit > data.JOBS_MAX_QUEUE_SIZE) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} (${limit}) cannot exceed JOBS_MAX_QUEUE_SIZE (${data.JOBS_MAX_QUEUE_SIZE}).`,
        });
      }
    }

    if (
      data.IMPORTLY_TRANSCRIBE_MODE === "ai" &&
      data.IMPORTLY_MAX_COST_DOLLARS !== undefined &&
      data.IMPORTLY_MAX_COST_DOLLARS < 0.01
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["IMPORTLY_MAX_COST_DOLLARS"],
        message: "IMPORTLY_MAX_COST_DOLLARS must be at least 0.01 when IMPORTLY_TRANSCRIBE_MODE=ai.",
      });
    }
  });

export interface WorkerConfig {
  llm: CloudLlmConfig;
  importly: {
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    pollIntervalMs: number;
    waitSeconds: number;
    transcribeMode: ImportlyTranscribeMode;
    maxCostDollars?: number;
  };
  webhooks: {
    publicBaseUrl?: string;
    importlySecret?: string;
  };
  http: {
    timeoutMs: number;
    maxBytes: number;
  };
  cache: {
    enabled: boolean;
    ttlMs: number;
  };
  jobs: {
    maxQueueSize: number;
    maxQueueSizePerLane?: Partial<Record<JobLane, number>>;
    retentionMs: number;
    retryAfterSeconds: number;
    sseHeartbeatMs: number;
    ssePollIntervalMs: number;
    sseMaxPolls: number;
  };
  auth: AuthConfig;
}

function emptyToUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function loadWorkerConfig(env: Partial<CloudflareEnv>): WorkerConfig {
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, val] of Object.entries(env)) {
    if (typeof val === "string") {
      sanitized[key] = emptyToUndefined(val);
    }
  }

  const parsed = workerEnvSchema.safeParse(sanitized);
  if (!parsed.success) {
    throw new AppError(
      "CONFIGURATION_ERROR",
      `Invalid Worker configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      500,
    );
  }

  const data = parsed.data;
  const apiKeys = parseApiKeysEnv(data.API_KEYS);
  const authEnabled = data.AUTH_ENABLED ?? apiKeys.length > 0;
  if (authEnabled && apiKeys.length === 0) {
    throw new AppError(
      "CONFIGURATION_ERROR",
      "Invalid configuration: AUTH_ENABLED is true but API_KEYS is empty. Set API_KEYS or AUTH_ENABLED=false.",
      500,
    );
  }

  return {
    llm: {
      provider: data.LLM_PROVIDER,
      openai: {
        baseUrl: data.OPENAI_BASE_URL.replace(/\/+$/, ""),
        model: data.OPENAI_MODEL,
        timeoutMs: data.OPENAI_TIMEOUT_MS,
        ...(data.OPENAI_API_KEY !== undefined ? { apiKey: data.OPENAI_API_KEY } : {}),
      },
      anthropic: {
        baseUrl: data.ANTHROPIC_BASE_URL.replace(/\/+$/, ""),
        model: data.ANTHROPIC_MODEL,
        timeoutMs: data.ANTHROPIC_TIMEOUT_MS,
        ...(data.ANTHROPIC_API_KEY !== undefined ? { apiKey: data.ANTHROPIC_API_KEY } : {}),
      },
    },
    importly: {
      baseUrl: data.IMPORTLY_BASE_URL.replace(/\/+$/, ""),
      ...(data.IMPORTLY_API_KEY !== undefined ? { apiKey: data.IMPORTLY_API_KEY } : {}),
      timeoutMs: data.IMPORTLY_TIMEOUT_MS,
      pollIntervalMs: data.IMPORTLY_POLL_INTERVAL_MS,
      waitSeconds: data.IMPORTLY_WAIT_SECONDS,
      transcribeMode: data.IMPORTLY_TRANSCRIBE_MODE,
      ...(data.IMPORTLY_MAX_COST_DOLLARS !== undefined
        ? { maxCostDollars: data.IMPORTLY_MAX_COST_DOLLARS }
        : {}),
    },
    webhooks: {
      ...(data.PUBLIC_BASE_URL !== undefined
        ? { publicBaseUrl: data.PUBLIC_BASE_URL.replace(/\/+$/, "") }
        : {}),
      ...(data.IMPORTLY_WEBHOOK_SECRET !== undefined
        ? { importlySecret: data.IMPORTLY_WEBHOOK_SECRET }
        : {}),
    },
    http: {
      timeoutMs: data.FETCH_TIMEOUT_MS,
      maxBytes: data.FETCH_MAX_BYTES,
    },
    cache: {
      enabled: data.CACHE_ENABLED,
      ttlMs: data.CACHE_TTL_MS,
    },
    jobs: {
      maxQueueSize: data.JOBS_MAX_QUEUE_SIZE,
      ...(data.JOBS_MAX_QUEUE_SIZE_TEXT > 0 ||
      data.JOBS_MAX_QUEUE_SIZE_WEBPAGE > 0 ||
      data.JOBS_MAX_QUEUE_SIZE_VIDEO > 0
        ? {
            maxQueueSizePerLane: {
              ...(data.JOBS_MAX_QUEUE_SIZE_TEXT > 0 ? { text: data.JOBS_MAX_QUEUE_SIZE_TEXT } : {}),
              ...(data.JOBS_MAX_QUEUE_SIZE_WEBPAGE > 0
                ? { webpage: data.JOBS_MAX_QUEUE_SIZE_WEBPAGE }
                : {}),
              ...(data.JOBS_MAX_QUEUE_SIZE_VIDEO > 0
                ? { video: data.JOBS_MAX_QUEUE_SIZE_VIDEO }
                : {}),
            },
          }
        : {}),
      retentionMs: data.JOBS_RETENTION_MS,
      retryAfterSeconds: data.JOBS_RETRY_AFTER_SECONDS,
      sseHeartbeatMs: data.JOBS_SSE_HEARTBEAT_MS,
      ssePollIntervalMs: data.JOBS_SSE_POLL_INTERVAL_MS,
      sseMaxPolls: data.JOBS_SSE_MAX_POLLS,
    },
    auth: {
      enabled: authEnabled,
      apiKeys,
    },
  };
}
