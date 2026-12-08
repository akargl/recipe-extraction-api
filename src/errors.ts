import type { ContentfulStatusCode } from "hono/utils/http-status";

export const ERROR_CODES = [
  "INVALID_REQUEST",
  "INVALID_URL",
  "UNAUTHORIZED",
  "FETCH_FAILED",
  "FETCH_BLOCKED",
  "NO_RECIPE_FOUND",
  "TRANSCRIPTION_FAILED",
  "VIDEO_EXTRACTION_FAILED",
  "LLM_ERROR",
  "QUEUE_FULL",
  "SERVICE_UNAVAILABLE",
  "JOB_NOT_FOUND",
  "JOB_NOT_CANCELLABLE",
  "CONFIGURATION_ERROR",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: ContentfulStatusCode;
  readonly details?: Record<string, unknown>;
  readonly headers?: Record<string, string>;

  constructor(
    code: ErrorCode,
    message: string,
    status: ContentfulStatusCode,
    options?: {
      cause?: unknown;
      details?: Record<string, unknown>;
      headers?: Record<string, string>;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
    if (options?.headers !== undefined) {
      this.headers = options.headers;
    }
  }
}
