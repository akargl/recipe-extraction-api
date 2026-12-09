import { AppError } from "../errors.js";
import { canonicalizeSourceUrl, tryCanonicalizeSourceUrl } from "../utils/url.js";
import type { ExtractionJob, JobError, JobSnapshot } from "./types.js";

export function toJobError(err: unknown): JobError {
  if (err instanceof AppError) {
    return {
      code: err.code,
      message: err.message,
      status: err.status,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }

  console.error("Unhandled job extraction error:", err);
  return {
    code: "INTERNAL_ERROR",
    message: "An unexpected internal error occurred.",
    status: 500,
  };
}

export function jobToSnapshot(job: ExtractionJob, queuePosition?: number): JobSnapshot {
  const inputSourceUrl =
    job.input.kind === "url" ? tryCanonicalizeSourceUrl(job.input.url) : undefined;
  let result = job.result;
  if (result !== undefined) {
    if (result.sourceUrl !== undefined) {
      let canonical: string;
      try {
        canonical = canonicalizeSourceUrl(result.sourceUrl);
      } catch {
        canonical = inputSourceUrl ?? result.sourceUrl;
      }
      if (canonical !== result.sourceUrl) {
        const recipe =
          result.recipe.url === result.sourceUrl
            ? { ...result.recipe, url: canonical }
            : result.recipe;
        result = {
          ...result,
          recipe,
          sourceUrl: canonical,
        };
      }
    } else if (inputSourceUrl !== undefined) {
      result = {
        ...result,
        sourceUrl: inputSourceUrl,
      };
    }
  }

  const sourceUrl = result?.sourceUrl ?? inputSourceUrl;

  return {
    id: job.id,
    lane: job.lane,
    status: job.status,
    stage: job.stage,
    ...(job.stageDetail !== undefined ? { stageDetail: job.stageDetail } : {}),
    ...(queuePosition !== undefined ? { queuePosition } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.updatedAt).toISOString(),
    ...(job.startedAt !== undefined ? { startedAt: new Date(job.startedAt).toISOString() } : {}),
    ...(job.completedAt !== undefined
      ? { completedAt: new Date(job.completedAt).toISOString() }
      : {}),
    ...(result !== undefined ? { result } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    statusUrl: `/jobs/${job.id}`,
    eventsUrl: `/jobs/${job.id}/events`,
  };
}
