import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { AppError } from "./errors.js";

const booleanStringSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("127.0.0.1"),

  LLM_PROVIDER: z.enum(["ollama", "openai", "anthropic"]).default("ollama"),

  OLLAMA_BASE_URL: z.string().url().default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().min(1).default("qwen3.5:latest"),
  OLLAMA_THINK: booleanStringSchema.default("false"),
  OLLAMA_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),

  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().min(1).default("gpt-4o-mini"),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  ANTHROPIC_BASE_URL: z.string().url().default("https://api.anthropic.com"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-4-20250514"),
  ANTHROPIC_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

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
  YTDLP_COOKIES_FILE: z.string().optional(),
  YTDLP_COOKIES_FROM_BROWSER: z.string().optional(),

  FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  FETCH_MAX_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),

  CACHE_ENABLED: booleanStringSchema.default("true"),
  CACHE_DB_PATH: z.string().min(1).default("./data/recipe-cache.sqlite"),
  CACHE_TTL_MS: z.coerce.number().int().min(0).default(0),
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
  };

  return config;
}
