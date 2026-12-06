import type { RecipeExtractionService } from "../extractors/service.js";
import type { ExtractionResult } from "../extractors/types.js";
import {
  assertPublicHostnameOrIp,
  classifyUrl,
  normalizeUrlForCache,
  parseHttpUrl,
} from "../utils/url.js";
import type { JobInput, JobLane, SubmitUrlJobInput } from "./types.js";

export type PreparedUrlSubmission =
  | {
      kind: "cached";
      result: ExtractionResult;
    }
  | {
      kind: "enqueue";
      lane: JobLane;
      input: Extract<JobInput, { kind: "url" }>;
      dedupeKey?: string;
    };

/**
 * Shared URL submission preparation used in front of any ExtractionJobQueue backend:
 * validates syntax & non-private host/IPs, checks cache for an immediate hit,
 * classifies the target lane ("webpage" | "video"), and builds the deduplication key.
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

  const urlKind = classifyUrl(parsedUrl);
  const lane: JobLane = urlKind === "web" ? "webpage" : "video";
  const dedupeKey = !skipCache
    ? lane === "video"
      ? `${normalizedUrl}::${input.language ?? "auto"}`
      : normalizedUrl
    : undefined;

  return {
    kind: "enqueue",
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
