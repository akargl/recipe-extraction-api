import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { AppError, parseApiKeysEnv, type AuthConfig } from "@recipe-extraction/core";
import { z } from "zod/v4";

const booleanStringSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("127.0.0.1"),

  LLM_PROVIDER: z.enum(["ollama", "openai", "anthropic"]).default("ollama"),

  OLLAMA_BASE_URL: z.string().url().default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().min(1).default("qwen3.5:latest"),
  OLLAMA_THINK: booleanStringSchema.default(false),
  OLLAMA_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),

  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().min(1).default("gpt-4o-mini"),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  ANTHROPIC_BASE_URL: z.string().url().default("https://api.anthropic.com"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-4-20250514"),
  ANTHROPIC_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  VIDEO_PROVIDER: z.enum(["ytdlp", "importly"]).default("ytdlp"),

  IMPORTLY_BASE_URL: z.string().url().default("https://api.importly.io"),
  IMPORTLY_API_KEY: z.string().optional(),
  IMPORTLY_TIMEOUT_MS: z.coerce.number().int().positive().max(3_600_000).default(180_000),
  IMPORTLY_POLL_INTERVAL_MS: z.coerce.number().int().min(200).max(30_000).default(1_500),
  IMPORTLY_WAIT_SECONDS: z.coerce.number().int().min(0).max(60).default(30),
  IMPORTLY_TRANSCRIBE_MODE: z.enum(["auto", "captions", "ai"]).default("auto"),
  IMPORTLY_MAX_COST_DOLLARS: z.coerce.number().finite().min(0.003).optional(),

  TRANSCRIPTION_PROVIDER: z.enum(["whisper-cli", "openai"]).default("whisper-cli"),

  WHISPER_CLI_PATH: z.string().min(1).default("whisper-cli"),
  WHISPER_MODEL_PATH: z.string().min(1).default("./models/ggml-large-v3-turbo-q5_0.bin"),
  WHISPER_LANGUAGE: z.string().min(1).default("auto"),
  WHISPER_THREADS: z.coerce.number().int().min(1).max(64).default(4),
  WHISPER_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),

  TRANSCRIPTION_API_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  TRANSCRIPTION_API_KEY: z.string().optional(),
  TRANSCRIPTION_API_MODEL: z.string().min(1).default("whisper-1"),
  TRANSCRIPTION_API_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  YTDLP_PATH: z.string().min(1).default("yt-dlp"),
  FFMPEG_PATH: z.string().min(1).default("ffmpeg"),
  YTDLP_TIMEOUT_MS: z.coerce.number().int().positive().default(90_000),
  YTDLP_MAX_DURATION_SECONDS: z.coerce.number().int().min(0).max(86_400).default(1_800),
  YTDLP_MAX_FILESIZE: z
    .string()
    .regex(/^\d+(?:\.\d+)?[KMG]?$/i, "YTDLP_MAX_FILESIZE must be a size like 50M or 100M.")
    .default("100M"),
  YTDLP_COOKIES_FILE: z.string().optional(),
  YTDLP_COOKIES_FROM_BROWSER: z.string().optional(),

  FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  FETCH_MAX_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),

  CACHE_ENABLED: booleanStringSchema.default(true),
  CACHE_DB_PATH: z.string().min(1).default("./data/recipe-cache.sqlite"),
  CACHE_TTL_MS: z.coerce.number().int().min(0).default(0),

  JOBS_DB_PATH: z.string().min(1).default("./data/recipe-jobs.sqlite"),
  JOBS_CONCURRENCY_TEXT: z.coerce.number().int().min(1).max(64).default(2),
  JOBS_CONCURRENCY_WEBPAGE: z.coerce.number().int().min(1).max(64).default(4),
  JOBS_CONCURRENCY_VIDEO: z.coerce.number().int().min(1).max(64).default(1),
  JOBS_MAX_QUEUE_SIZE: z.coerce.number().int().min(1).max(10_000).default(100),
  JOBS_MAX_QUEUE_SIZE_TEXT: z.coerce.number().int().min(0).max(10_000).default(0),
  JOBS_MAX_QUEUE_SIZE_WEBPAGE: z.coerce.number().int().min(0).max(10_000).default(0),
  JOBS_MAX_QUEUE_SIZE_VIDEO: z.coerce.number().int().min(0).max(10_000).default(0),
  JOBS_RETENTION_MS: z.coerce.number().int().min(0).default(24 * 60 * 60 * 1000),
  JOBS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(2),
  JOBS_RETRY_AFTER_SECONDS: z.coerce.number().int().min(1).max(3600).default(5),
  JOBS_SSE_HEARTBEAT_MS: z.coerce.number().int().min(1_000).max(300_000).default(15_000),

  AUTH_ENABLED: booleanStringSchema.optional(),
  API_KEYS: z.string().optional(),
}).superRefine((data, ctx) => {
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

  if (data.VIDEO_PROVIDER === "importly") {
    if (!data.IMPORTLY_API_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["IMPORTLY_API_KEY"],
        message: "IMPORTLY_API_KEY must be set when VIDEO_PROVIDER=importly.",
      });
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
  }
});

export interface AppConfig {
  server: {
    port: number;
    host: string;
  };
  llm: {
    provider: "ollama" | "openai" | "anthropic";
    ollama: {
      baseUrl: string;
      model: string;
      think: boolean;
      timeoutMs: number;
    };
    openai: {
      baseUrl: string;
      apiKey?: string;
      model: string;
      timeoutMs: number;
    };
    anthropic: {
      baseUrl: string;
      apiKey?: string;
      model: string;
      timeoutMs: number;
    };
  };
  video: {
    provider: "ytdlp" | "importly";
    importly: {
      baseUrl: string;
      apiKey?: string;
      timeoutMs: number;
      pollIntervalMs: number;
      waitSeconds: number;
      transcribeMode: "auto" | "captions" | "ai";
      maxCostDollars?: number;
    };
  };
  transcription: {
    provider: "whisper-cli" | "openai";
    whisperCli: {
      binaryPath: string;
      modelPath: string;
      language: string;
      threads: number;
      timeoutMs: number;
    };
    openai: {
      baseUrl: string;
      apiKey?: string;
      model: string;
      timeoutMs: number;
    };
  };
  media: {
    ytdlpPath: string;
    ffmpegPath: string;
    ytdlpTimeoutMs: number;
    ytdlpMaxDurationSeconds: number;
    ytdlpMaxFileSize: string;
    cookiesFile?: string;
    cookiesFromBrowser?: string;
  };
  http: {
    timeoutMs: number;
    maxBytes: number;
  };
  cache: {
    enabled: boolean;
    dbPath: string;
    ttlMs: number;
  };
  jobs: {
    dbPath: string;
    concurrency: {
      text: number;
      webpage: number;
      video: number;
    };
    maxQueueSize: number;
    maxQueueSizePerLane?: {
      text?: number;
      webpage?: number;
      video?: number;
    };
    retentionMs: number;
    maxAttempts: number;
    retryAfterSeconds: number;
    sseHeartbeatMs: number;
  };
  auth: AuthConfig;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function loadDotEnv(path = resolve(process.cwd(), ".env")): void {
  if (existsSync(path)) {
    process.loadEnvFile(path);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, val] of Object.entries(env)) {
    sanitized[key] = emptyToUndefined(val);
  }

  const parsed = envSchema.safeParse(sanitized);
  if (!parsed.success) {
    throw new AppError(
      "CONFIGURATION_ERROR",
      `Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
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

  const config: AppConfig = {
    server: {
      port: data.PORT,
      host: data.HOST,
    },
    llm: {
      provider: data.LLM_PROVIDER,
      ollama: {
        baseUrl: data.OLLAMA_BASE_URL.replace(/\/+$/, ""),
        model: data.OLLAMA_MODEL,
        think: data.OLLAMA_THINK,
        timeoutMs: data.OLLAMA_TIMEOUT_MS,
      },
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
    video: {
      provider: data.VIDEO_PROVIDER,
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
    },
    transcription: {
      provider: data.TRANSCRIPTION_PROVIDER,
      whisperCli: {
        binaryPath: data.WHISPER_CLI_PATH,
        modelPath: resolve(data.WHISPER_MODEL_PATH),
        language: data.WHISPER_LANGUAGE,
        threads: data.WHISPER_THREADS,
        timeoutMs: data.WHISPER_TIMEOUT_MS,
      },
      openai: {
        baseUrl: data.TRANSCRIPTION_API_BASE_URL.replace(/\/+$/, ""),
        model: data.TRANSCRIPTION_API_MODEL,
        timeoutMs: data.TRANSCRIPTION_API_TIMEOUT_MS,
        ...(data.TRANSCRIPTION_API_KEY !== undefined
          ? { apiKey: data.TRANSCRIPTION_API_KEY }
          : {}),
      },
    },
    media: {
      ytdlpPath: data.YTDLP_PATH,
      ffmpegPath: data.FFMPEG_PATH,
      ytdlpTimeoutMs: data.YTDLP_TIMEOUT_MS,
      ytdlpMaxDurationSeconds: data.YTDLP_MAX_DURATION_SECONDS,
      ytdlpMaxFileSize: data.YTDLP_MAX_FILESIZE,
      ...(data.YTDLP_COOKIES_FILE !== undefined
        ? { cookiesFile: resolve(data.YTDLP_COOKIES_FILE) }
        : {}),
      ...(data.YTDLP_COOKIES_FROM_BROWSER !== undefined
        ? { cookiesFromBrowser: data.YTDLP_COOKIES_FROM_BROWSER }
        : {}),
    },
    http: {
      timeoutMs: data.FETCH_TIMEOUT_MS,
      maxBytes: data.FETCH_MAX_BYTES,
    },
    cache: {
      enabled: data.CACHE_ENABLED,
      dbPath: data.CACHE_DB_PATH === ":memory:" ? ":memory:" : resolve(data.CACHE_DB_PATH),
      ttlMs: data.CACHE_TTL_MS,
    },
    jobs: {
      dbPath: data.JOBS_DB_PATH === ":memory:" ? ":memory:" : resolve(data.JOBS_DB_PATH),
      concurrency: {
        text: data.JOBS_CONCURRENCY_TEXT,
        webpage: data.JOBS_CONCURRENCY_WEBPAGE,
        video: data.JOBS_CONCURRENCY_VIDEO,
      },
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
      maxAttempts: data.JOBS_MAX_ATTEMPTS,
      retryAfterSeconds: data.JOBS_RETRY_AFTER_SECONDS,
      sseHeartbeatMs: data.JOBS_SSE_HEARTBEAT_MS,
    },
    auth: {
      enabled: authEnabled,
      apiKeys,
    },
  };

  return config;
}
