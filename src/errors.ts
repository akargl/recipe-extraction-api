import type { ContentfulStatusCode } from "hono/utils/http-status";

export type ErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_URL"
  | "FETCH_FAILED"
  | "FETCH_BLOCKED"
  | "NO_RECIPE_FOUND"
  | "TRANSCRIPTION_FAILED"
  | "VIDEO_EXTRACTION_FAILED"
  | "LLM_ERROR"
  | "CONFIGURATION_ERROR"
  | "INTERNAL_ERROR";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: ContentfulStatusCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    status: ContentfulStatusCode,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}
