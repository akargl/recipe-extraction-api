import { AppError, type ErrorCode } from "../errors.js";
import { readBodyWithLimit } from "../utils/http.js";
import type {
  VideoMetadata,
  VideoMetadataFetchOptions,
  VideoSourceProvider,
  VideoTranscript,
  VideoTranscriptFetchOptions,
} from "./types.js";

export type ImportlyTranscribeMode = "auto" | "captions" | "ai";

export interface ImportlyConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  pollIntervalMs: number;
  waitSeconds: number;
  transcribeMode: ImportlyTranscribeMode;
  maxCostDollars?: number;
}

export interface ImportlyProviderDependencies {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ImportlyStepResult<T> {
  status: "completed" | "pending";
  jobId?: string;
  value?: T;
}
const IMPORTLY_STT_MIN_COST_DOLLARS = 0.01;
const MAX_ERROR_BODY_CHARS = 400;
const MAX_IMPORTLY_RESPONSE_BYTES = 5 * 1024 * 1024;
const TRANSCRIBE_WAIT_HEADROOM_MS = 5_000;
const MAX_ABORT_TIMEOUT_MS = 2_147_483_647;

interface ImportlyErrorEnvelope {
  success?: unknown;
  error?: unknown;
  code?: unknown;
  retryAfter?: unknown;
}

export interface ImportlyJobData {
  jobId?: unknown;
  status?: unknown;
  result?: unknown;
  message?: unknown;
  code?: unknown;
  retryable?: unknown;
  retryAfterSeconds?: unknown;
}

interface ImportlySuccessEnvelope {
  success?: unknown;
  data?: unknown;
  error?: unknown;
  code?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeLanguageHint(language: string | undefined): string | undefined {
  const trimmed = asNonEmptyString(language);
  if (!trimmed || trimmed.toLowerCase() === "auto") {
    return undefined;
  }
  return trimmed;
}

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: unknown }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    unrefTimer(timer);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJsonSafe(rawText: string): unknown {
  try {
    return JSON.parse(rawText);
  } catch {
    return undefined;
  }
}

function extractRetryAfterMs(response: Response, parsedBody: unknown): number | undefined {
  if (isRecord(parsedBody)) {
    const bodyRetryAfter = (parsedBody as ImportlyErrorEnvelope).retryAfter;
    if (typeof bodyRetryAfter === "number" && Number.isFinite(bodyRetryAfter) && bodyRetryAfter > 0) {
      return Math.ceil(bodyRetryAfter * 1000);
    }
  }

  const header = response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.ceil(seconds * 1000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : undefined;
  }
  return undefined;
}

function selectBestThumbnail(raw: Record<string, unknown>): string | undefined {
  const direct = asNonEmptyString(raw.thumbnail);
  if (direct !== undefined) {
    return direct;
  }

  if (!Array.isArray(raw.thumbnails)) {
    return undefined;
  }

  let bestUrl: string | undefined;
  let bestPreference = Number.NEGATIVE_INFINITY;
  let sawNumericPreference = false;

  for (const item of raw.thumbnails) {
    if (!isRecord(item)) continue;
    const url = asNonEmptyString(item.url);
    if (!url) continue;

    if (typeof item.preference === "number" && Number.isFinite(item.preference)) {
      if (!sawNumericPreference || item.preference >= bestPreference) {
        bestPreference = item.preference;
        bestUrl = url;
        sawNumericPreference = true;
      }
    } else if (!sawNumericPreference) {
      bestUrl = url;
    }
  }

  return bestUrl;
}

export function mapImportlyMetadata(raw: Record<string, unknown>): VideoMetadata {
  const title = asNonEmptyString(raw.title);
  const description = asNonEmptyString(raw.description);
  const uploader = asNonEmptyString(raw.uploader);
  const channel = asNonEmptyString(raw.channel);
  const thumbnail = selectBestThumbnail(raw);
  const webpageUrl = asNonEmptyString(raw.webpage_url) ?? asNonEmptyString(raw.original_url);
  const language = asNonEmptyString(raw.language);

  const metadata: VideoMetadata = {
    subtitles: isRecord(raw.subtitles) ? Object.keys(raw.subtitles) : [],
    automaticCaptions: isRecord(raw.automatic_captions) ? Object.keys(raw.automatic_captions) : [],
  };
  if (title !== undefined) metadata.title = title;
  if (description !== undefined) metadata.description = description;
  if (uploader !== undefined) metadata.uploader = uploader;
  if (channel !== undefined) metadata.channel = channel;
  if (thumbnail !== undefined) metadata.thumbnail = thumbnail;
  if (webpageUrl !== undefined) metadata.webpageUrl = webpageUrl;
  if (language !== undefined) metadata.language = language;
  if (typeof raw.duration === "number" && Number.isFinite(raw.duration)) {
    metadata.duration = raw.duration;
  }

  return metadata;
}

export function mapImportlyTranscript(
  raw: Record<string, unknown>,
  effectiveMode: ImportlyTranscribeMode,
): VideoTranscript | undefined {
  const text = asNonEmptyString(raw.text);
  if (text === undefined) {
    return undefined;
  }

  const rawSource = asNonEmptyString(raw.source);
  const source =
    rawSource === "platform_captions"
      ? "subtitles"
      : rawSource === "importly"
        ? "audio"
        : effectiveMode === "captions"
          ? "subtitles"
          : "audio";

  const language = asNonEmptyString(raw.language);
  return {
    text,
    source,
    ...(language !== undefined ? { language } : {}),
  };
}

function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "Importly API";
  }
}

export class ImportlyVideoSourceProvider implements VideoSourceProvider {
  readonly name = "importly";

  private readonly baseUrl: string;
  private readonly safeBaseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    private readonly config: ImportlyConfig,
    deps?: ImportlyProviderDependencies,
  ) {
    const trimmedKey = config.apiKey.trim();
    if (trimmedKey.length === 0) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        "IMPORTLY_API_KEY must be set when VIDEO_PROVIDER=importly.",
        500,
      );
    }
    this.apiKey = trimmedKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.safeBaseUrl = sanitizeUrlForError(this.baseUrl);
    this.fetchImpl = deps?.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleepImpl = deps?.sleepImpl ?? defaultSleep;
  }

  async fetchMetadata(url: URL, options?: VideoMetadataFetchOptions): Promise<VideoMetadata> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    const deadline = Date.now() + this.config.timeoutMs;
    const initial = await this.requestWithRateLimitRetry(
      `${this.baseUrl}/metadata`,
      () => ({
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify({ url: url.href }),
      }),
      "VIDEO_EXTRACTION_FAILED",
      "metadata",
      deadline,
      signal,
    );

    const completed = await this.awaitJobCompletion(
      initial,
      "/metadata/status",
      "VIDEO_EXTRACTION_FAILED",
      "metadata",
      deadline,
      signal,
    );

    if (!completed || !isRecord(completed.result)) {
      throw new AppError(
        "VIDEO_EXTRACTION_FAILED",
        "Importly metadata job completed without a valid result object.",
        502,
      );
    }

    return mapImportlyMetadata(completed.result);
  }

  async fetchTranscript(
    url: URL,
    options?: VideoTranscriptFetchOptions,
  ): Promise<VideoTranscript | undefined> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    const effectiveMode = this.resolveTranscribeMode(options?.mode);
    if (effectiveMode === undefined) {
      return undefined;
    }

    if (effectiveMode === "captions") {
      options?.onStage?.("downloading_subtitles", "Fetching platform captions via Importly");
    } else {
      options?.onStage?.("transcribing_audio", "Fetching video transcript via Importly");
    }

    const deadline = Date.now() + this.config.timeoutMs;
    const language = normalizeLanguageHint(options?.language);

    const initial = await this.requestWithRateLimitRetry(
      `${this.baseUrl}/transcribe`,
      (remainingMs) => {
        const usableWaitMs = remainingMs - TRANSCRIBE_WAIT_HEADROOM_MS;
        const waitSeconds =
          usableWaitMs > 0
            ? Math.min(this.config.waitSeconds, Math.floor(usableWaitMs / 1000))
            : 0;

        const payload: Record<string, unknown> = {
          url: url.href,
          mode: effectiveMode,
        };
        if (waitSeconds > 0) {
          payload.wait = waitSeconds;
        }
        if (language !== undefined) {
          payload.language = language;
        }
        if (this.config.maxCostDollars !== undefined) {
          payload.maxCostDollars = this.config.maxCostDollars;
        }

        return {
          method: "POST",
          headers: this.headers(true),
          body: JSON.stringify(payload),
        };
      },
      "TRANSCRIPTION_FAILED",
      "transcription",
      deadline,
      signal,
    );

    const completed = await this.awaitJobCompletion(
      initial,
      "/transcribe/status",
      "TRANSCRIPTION_FAILED",
      "transcription",
      deadline,
      signal,
      {
        allowMissingCaptions: effectiveMode === "captions",
      },
    );

    if (completed === undefined) {
      return undefined;
    }

    if (!isRecord(completed.result)) {
      throw new AppError(
        "TRANSCRIPTION_FAILED",
        "Importly transcription job completed without a valid result object.",
        502,
      );
    }

    return mapImportlyTranscript(completed.result, effectiveMode);
  }

  /**
   * Single-request metadata submission for durable workflow engines (supports optional webhookUrl).
   */
  async submitMetadataJob(
    url: URL,
    options?: { webhookUrl?: string; signal?: AbortSignal },
  ): Promise<ImportlyStepResult<VideoMetadata>> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const deadline = Date.now() + this.config.timeoutMs;
    const payload: Record<string, unknown> = { url: url.href };
    if (options?.webhookUrl) {
      payload.webhookUrl = options.webhookUrl;
    }

    const data = await this.requestWithRateLimitRetry(
      `${this.baseUrl}/metadata`,
      () => ({
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify(payload),
      }),
      "VIDEO_EXTRACTION_FAILED",
      "metadata",
      deadline,
      signal,
      2,
    );

    return this.interpretMetadataStepData(data);
  }

  /**
   * Single-request metadata status poll for durable workflow engines.
   */
  async pollMetadataJob(
    jobId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ImportlyStepResult<VideoMetadata>> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const deadline = Date.now() + this.config.timeoutMs;

    const data = await this.requestWithRateLimitRetry(
      `${this.baseUrl}/metadata/status?id=${encodeURIComponent(jobId)}`,
      () => ({
        method: "GET",
        headers: this.headers(false),
      }),
      "VIDEO_EXTRACTION_FAILED",
      "metadata",
      deadline,
      signal,
      2,
    );

    return this.interpretMetadataStepData(data);
  }

  /**
   * Single-request transcription submission for durable workflow engines (supports waitSeconds + optional webhookUrl).
   */
  async submitTranscriptJob(
    url: URL,
    options?: {
      mode?: VideoTranscriptFetchOptions["mode"];
      language?: string;
      webhookUrl?: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    effectiveMode?: ImportlyTranscribeMode;
    step: ImportlyStepResult<VideoTranscript | undefined>;
  }> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    const effectiveMode = this.resolveTranscribeMode(options?.mode);
    if (effectiveMode === undefined) {
      return {
        step: { status: "completed", value: undefined },
      };
    }

    const deadline = Date.now() + this.config.timeoutMs;
    const language = normalizeLanguageHint(options?.language);

    const data = await this.requestWithRateLimitRetry(
      `${this.baseUrl}/transcribe`,
      (remainingMs) => {
        const usableWaitMs = remainingMs - TRANSCRIBE_WAIT_HEADROOM_MS;
        const waitSeconds =
          usableWaitMs > 0
            ? Math.min(this.config.waitSeconds, Math.floor(usableWaitMs / 1000))
            : 0;

        const payload: Record<string, unknown> = {
          url: url.href,
          mode: effectiveMode,
        };
        if (waitSeconds > 0) {
          payload.wait = waitSeconds;
        }
        if (language !== undefined) {
          payload.language = language;
        }
        if (this.config.maxCostDollars !== undefined) {
          payload.maxCostDollars = this.config.maxCostDollars;
        }
        if (options?.webhookUrl) {
          payload.webhookUrl = options.webhookUrl;
        }

        return {
          method: "POST",
          headers: this.headers(true),
          body: JSON.stringify(payload),
        };
      },
      "TRANSCRIPTION_FAILED",
      "transcription",
      deadline,
      signal,
      2,
    );

    return {
      effectiveMode,
      step: this.interpretTranscriptStepData(data, effectiveMode),
    };
  }

  /**
   * Single-request transcription status poll for durable workflow engines.
   */
  async pollTranscriptJob(
    jobId: string,
    effectiveMode: ImportlyTranscribeMode,
    options?: { signal?: AbortSignal },
  ): Promise<ImportlyStepResult<VideoTranscript | undefined>> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const deadline = Date.now() + this.config.timeoutMs;

    const data = await this.requestWithRateLimitRetry(
      `${this.baseUrl}/transcribe/status?id=${encodeURIComponent(jobId)}`,
      () => ({
        method: "GET",
        headers: this.headers(false),
      }),
      "TRANSCRIPTION_FAILED",
      "transcription",
      deadline,
      signal,
      2,
    );

    return this.interpretTranscriptStepData(data, effectiveMode);
  }

  interpretMetadataStepData(data: ImportlyJobData): ImportlyStepResult<VideoMetadata> {
    const status = asNonEmptyString(data.status);
    if (status === "completed") {
      if (!isRecord(data.result)) {
        throw new AppError(
          "VIDEO_EXTRACTION_FAILED",
          "Importly metadata job completed without a valid result object.",
          502,
        );
      }
      return { status: "completed", value: mapImportlyMetadata(data.result) };
    }
    if (status === "failed") {
      this.throwFailedJobError(data, "VIDEO_EXTRACTION_FAILED", "metadata");
    }
    if (status === "queued" || status === "running") {
      const jobId = asNonEmptyString(data.jobId);
      if (!jobId) {
        throw new AppError(
          "VIDEO_EXTRACTION_FAILED",
          `Importly metadata job is ${status} but did not return a jobId.`,
          502,
        );
      }
      return { status: "pending", jobId };
    }
    throw new AppError(
      "VIDEO_EXTRACTION_FAILED",
      `Importly metadata returned unexpected job status "${String(data.status)}".`,
      502,
    );
  }

  interpretTranscriptStepData(
    data: ImportlyJobData,
    effectiveMode: ImportlyTranscribeMode,
  ): ImportlyStepResult<VideoTranscript | undefined> {
    const status = asNonEmptyString(data.status);
    if (status === "completed") {
      if (!isRecord(data.result)) {
        throw new AppError(
          "TRANSCRIPTION_FAILED",
          "Importly transcription job completed without a valid result object.",
          502,
        );
      }
      return { status: "completed", value: mapImportlyTranscript(data.result, effectiveMode) };
    }
    if (status === "failed") {
      const importlyCode = asNonEmptyString(data.code);
      if (effectiveMode === "captions" && importlyCode === "TRANSCRIPTION_PROVIDER_REQUIRED") {
        return { status: "completed", value: undefined };
      }
      this.throwFailedJobError(data, "TRANSCRIPTION_FAILED", "transcription");
    }
    if (status === "queued" || status === "running") {
      const jobId = asNonEmptyString(data.jobId);
      if (!jobId) {
        throw new AppError(
          "TRANSCRIPTION_FAILED",
          `Importly transcription job is ${status} but did not return a jobId.`,
          502,
        );
      }
      return { status: "pending", jobId };
    }
    throw new AppError(
      "TRANSCRIPTION_FAILED",
      `Importly transcription returned unexpected job status "${String(data.status)}".`,
      502,
    );
  }

  private throwFailedJobError(
    current: ImportlyJobData,
    errorCode: ErrorCode,
    operation: string,
  ): never {
    const importlyCode = asNonEmptyString(current.code);
    const message = asNonEmptyString(current.message) ?? "Job failed.";
    const formatted = importlyCode
      ? `Importly ${operation} failed (${importlyCode}): ${message}`
      : `Importly ${operation} failed: ${message}`;
    const details: Record<string, unknown> = {};
    if (importlyCode !== undefined) details.importlyCode = importlyCode;
    if (typeof current.retryable === "boolean") details.retryable = current.retryable;
    if (
      typeof current.retryAfterSeconds === "number" &&
      Number.isFinite(current.retryAfterSeconds)
    ) {
      details.retryAfterSeconds = current.retryAfterSeconds;
    }
    throw new AppError(
      errorCode,
      formatted,
      502,
      Object.keys(details).length > 0 ? { details } : undefined,
    );
  }

  resolveTranscribeMode(
    requestedMode: VideoTranscriptFetchOptions["mode"],
  ): ImportlyTranscribeMode | undefined {
    const mode = requestedMode ?? "auto";
    if (mode === "audio") {
      if (this.config.transcribeMode === "captions") {
        return undefined;
      }
      if (
        this.config.maxCostDollars !== undefined &&
        this.config.maxCostDollars < IMPORTLY_STT_MIN_COST_DOLLARS
      ) {
        return undefined;
      }
      return "ai";
    }

    if (mode === "subtitles") {
      if (this.config.transcribeMode === "ai") {
        return undefined;
      }
      return "captions";
    }

    return this.config.transcribeMode;
  }

  private headers(includeContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (includeContentType) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  private async awaitJobCompletion(
    initialData: ImportlyJobData,
    statusPath: string,
    errorCode: ErrorCode,
    operation: string,
    deadline: number,
    signal?: AbortSignal,
    options?: { allowMissingCaptions?: boolean },
  ): Promise<ImportlyJobData | undefined> {
    let current = initialData;

    while (true) {
      const status = asNonEmptyString(current.status);
      if (status === "completed") {
        return current;
      }

      if (status === "failed") {
        const importlyCode = asNonEmptyString(current.code);
        if (options?.allowMissingCaptions && importlyCode === "TRANSCRIPTION_PROVIDER_REQUIRED") {
          return undefined;
        }
        const message = asNonEmptyString(current.message) ?? "Job failed.";
        const formatted = importlyCode
          ? `Importly ${operation} failed (${importlyCode}): ${message}`
          : `Importly ${operation} failed: ${message}`;
        const details: Record<string, unknown> = {};
        if (importlyCode !== undefined) details.importlyCode = importlyCode;
        if (typeof current.retryable === "boolean") details.retryable = current.retryable;
        if (
          typeof current.retryAfterSeconds === "number" &&
          Number.isFinite(current.retryAfterSeconds)
        ) {
          details.retryAfterSeconds = current.retryAfterSeconds;
        }
        throw new AppError(
          errorCode,
          formatted,
          502,
          Object.keys(details).length > 0 ? { details } : undefined,
        );
      }

      if (status !== "queued" && status !== "running") {
        throw new AppError(
          errorCode,
          `Importly ${operation} returned unexpected job status "${String(current.status)}".`,
          502,
        );
      }

      const jobId = asNonEmptyString(current.jobId);
      if (!jobId) {
        throw new AppError(
          errorCode,
          `Importly ${operation} job is ${status} but did not return a jobId.`,
          502,
        );
      }

      const remainingBeforeSleep = deadline - Date.now();
      if (remainingBeforeSleep <= 0) {
        throw new AppError(
          errorCode,
          `Importly ${operation} timed out after ${this.config.timeoutMs}ms.`,
          502,
        );
      }

      await this.sleepImpl(Math.min(this.config.pollIntervalMs, remainingBeforeSleep), signal);
      signal?.throwIfAborted();

      current = await this.requestWithRateLimitRetry(
        `${this.baseUrl}${statusPath}?id=${encodeURIComponent(jobId)}`,
        () => ({
          method: "GET",
          headers: this.headers(false),
        }),
        errorCode,
        operation,
        deadline,
        signal,
      );
    }
  }

  private async requestWithRateLimitRetry(
    url: string,
    buildInit: (remainingMs: number) => RequestInit,
    errorCode: ErrorCode,
    operation: string,
    deadline: number,
    signal?: AbortSignal,
    maxRateLimitRetries = Number.POSITIVE_INFINITY,
  ): Promise<ImportlyJobData> {
    let rateLimitRetries = 0;
    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new AppError(
          errorCode,
          `Importly ${operation} timed out after ${this.config.timeoutMs}ms.`,
          502,
        );
      }

      const { response, rawText } = await this.performRequest(
        url,
        buildInit(remainingMs),
        errorCode,
        operation,
        remainingMs,
        signal,
      );
      const parsed = parseJsonSafe(rawText);

      if (response.status === 429 && rateLimitRetries < maxRateLimitRetries) {
        const retryAfterMs = extractRetryAfterMs(response, parsed) ?? this.config.pollIntervalMs;
        const remainingAfter = deadline - Date.now();
        if (retryAfterMs < remainingAfter) {
          rateLimitRetries += 1;
          await this.sleepImpl(retryAfterMs, signal);
          signal?.throwIfAborted();
          continue;
        }
      }

      return this.unwrapJobEnvelope(response, rawText, parsed, errorCode, operation);
    }
  }

  private async performRequest(
    url: string,
    init: RequestInit,
    errorCode: ErrorCode,
    operation: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ response: Response; rawText: string }> {
    signal?.throwIfAborted();
    const boundedTimeoutMs = Math.max(1, Math.min(timeoutMs, MAX_ABORT_TIMEOUT_MS));
    const timeoutSignal = AbortSignal.timeout(boundedTimeoutMs);
    const requestSignal =
      signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

    try {
      const fetchFn = this.fetchImpl;
      const response = await fetchFn(url, {
        ...init,
        signal: requestSignal,
      });
      const rawText = await readBodyWithLimit(response, MAX_IMPORTLY_RESPONSE_BYTES);
      return { response, rawText };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (err instanceof AppError) {
        throw new AppError(errorCode, `Importly ${operation} response error: ${err.message}`, 502, {
          cause: err,
        });
      }
      if (timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
        throw new AppError(
          errorCode,
          `Importly ${operation} timed out after ${this.config.timeoutMs}ms.`,
          502,
          { cause: err },
        );
      }
      const causeMessage =
        err instanceof Error && err.message.trim().length > 0
          ? ` (${err.message.trim().slice(0, 200)})`
          : "";
      throw new AppError(
        errorCode,
        `Failed to reach Importly API at "${this.safeBaseUrl}"${causeMessage}.`,
        502,
        { cause: err },
      );
    }
  }

  private unwrapJobEnvelope(
    response: Response,
    rawText: string,
    parsed: unknown,
    errorCode: ErrorCode,
    operation: string,
  ): ImportlyJobData {
    if (!response.ok) {
      const errBody = isRecord(parsed) ? (parsed as ImportlyErrorEnvelope) : undefined;
      const importlyCode = asNonEmptyString(errBody?.code);
      const importlyMessage = asNonEmptyString(errBody?.error);
      const snippet = importlyMessage ?? rawText.trim().slice(0, MAX_ERROR_BODY_CHARS);
      const message = importlyCode
        ? `Importly ${operation} API returned HTTP ${response.status} (${importlyCode}): ${snippet}`
        : `Importly ${operation} API returned HTTP ${response.status}: ${snippet}`;
      throw new AppError(errorCode, message, 502, {
        details: {
          upstreamStatus: response.status,
          ...(importlyCode !== undefined ? { importlyCode } : {}),
        },
      });
    }

    if (!isRecord(parsed)) {
      throw new AppError(
        errorCode,
        `Importly ${operation} API returned invalid JSON.`,
        502,
      );
    }

    const envelope = parsed as ImportlySuccessEnvelope;
    if (envelope.success !== true || !isRecord(envelope.data)) {
      const importlyCode = asNonEmptyString(envelope.code);
      const importlyError = asNonEmptyString(envelope.error) ?? "Unexpected API response envelope.";
      throw new AppError(
        errorCode,
        importlyCode
          ? `Importly ${operation} failed (${importlyCode}): ${importlyError}`
          : `Importly ${operation} failed: ${importlyError}`,
        502,
        importlyCode !== undefined ? { details: { importlyCode } } : undefined,
      );
    }

    return envelope.data as ImportlyJobData;
  }
}
