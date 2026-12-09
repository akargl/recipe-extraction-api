import type { RecipeExtractionService } from "../extractors/service.js";
import type { ExtractionResult } from "../extractors/types.js";
import {
  assertPublicHostnameOrIp,
  classifyUrl,
  normalizeUrlForCache,
  parseHttpUrl,
} from "../utils/url.js";
import {
  DEFAULT_JOB_OWNER_ID,
  type JobInput,
  type JobLane,
  type SubmitUrlJobInput,
} from "./types.js";

export type PreparedUrlSubmission =
  | {
      kind: "cached";
      result: ExtractionResult;
    }
  | {
      kind: "enqueue";
      ownerId: string;
      lane: JobLane;
      input: Extract<JobInput, { kind: "url" }>;
      dedupeKey?: string;
    };

/**
 * Shared URL submission preparation used in front of any ExtractionJobQueue backend:
 * validates syntax & non-private host/IPs, checks cache for an immediate hit,
 * classifies the target lane ("webpage" | "video"), and builds an owner-scoped dedupe key.
 */
export async function prepareUrlSubmission(
  service: Pick<RecipeExtractionService, "getCachedUrl">,
  input: SubmitUrlJobInput,
): Promise<PreparedUrlSubmission> {
  const parsedUrl = parseHttpUrl(input.url);
  assertPublicHostnameOrIp(parsedUrl);

  const normalizedUrl = normalizeUrlForCache(parsedUrl);
  const skipCache = input.skipCache === true;

  if (!skipCache) {
    const cached = await service.getCachedUrl(parsedUrl);
    if (cached) {
      return {
        kind: "cached",
        result: cached,
      };
    }
  }

  const ownerId = input.ownerId ?? DEFAULT_JOB_OWNER_ID;
  const urlKind = classifyUrl(parsedUrl);
  const lane: JobLane = urlKind === "web" ? "webpage" : "video";
  const dedupeKey = !skipCache
    ? lane === "video"
      ? `${ownerId}::${normalizedUrl}::${input.language ?? "auto"}`
      : `${ownerId}::${normalizedUrl}`
    : undefined;

  return {
    kind: "enqueue",
    ownerId,
    lane,
    input: {
      kind: "url",
      url: parsedUrl.href,
      normalizedUrl,
      ...(input.language !== undefined ? { language: input.language } : {}),
      ...(skipCache ? { skipCache: true } : {}),
    },
    ...(dedupeKey !== undefined ? { dedupeKey } : {}),
  };
}
