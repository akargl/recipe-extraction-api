import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod/v4";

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

export const errorCodeSchema = z.enum(ERROR_CODES).meta({
  id: "ErrorCode",
  description: "Machine-readable application error code.",
});

export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const API_ERROR_CODES = [...ERROR_CODES, "NOT_FOUND"] as const;

export const apiErrorCodeSchema = z.enum(API_ERROR_CODES).meta({
  id: "ApiErrorCode",
  description:
    "Machine-readable HTTP API error code (including `NOT_FOUND` for unmatched routes).",
});

export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

export const errorDetailSchema = z
  .object({
    code: apiErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "ErrorDetail" });

export type ErrorDetail = z.infer<typeof errorDetailSchema>;

export const errorResponseSchema = z
  .object({
    error: errorDetailSchema,
  })
  .meta({ id: "ErrorResponse" });

export type ErrorResponse = z.infer<typeof errorResponseSchema>;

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
