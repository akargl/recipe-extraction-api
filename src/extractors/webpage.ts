import * as cheerio from "cheerio";
import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import { fetchHtmlPage, type FetchHtmlOptions, type FetchedPage } from "../utils/http.js";
import {
  assertPublicHostnameOrIp,
  canonicalizeSourceUrl,
  parseHttpUrl,
} from "../utils/url.js";
import { extractHtmlText } from "./html-text.js";
import { extractRecipeJsonLd } from "./json-ld.js";
import { extractRecipeMicrodata } from "./microdata.js";
import type { ExtractionResult, StageCallback } from "./types.js";

export type PageFetcher = (url: URL, options: FetchHtmlOptions) => Promise<FetchedPage>;

export interface WebpageExtractOptions {
  onStage?: StageCallback;
  signal?: AbortSignal;
}

function normalizeComparableHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .replace(/^(?:www|m|mobile|amp)\./, "");
}

function isSameSiteCanonical(pageUrl: URL, candidate: URL): boolean {
  if (candidate.username || candidate.password) {
    return false;
  }
  if (pageUrl.protocol === "https:" && candidate.protocol !== "https:") {
    return false;
  }
  if (candidate.port !== pageUrl.port) {
    return false;
  }
  const pageHost = pageUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const candidateHost = candidate.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (pageHost === candidateHost) {
    return true;
  }
  return normalizeComparableHost(pageHost) === normalizeComparableHost(candidateHost);
}

/**
 * Resolves the canonical URL for a fetched HTML page.
 * Prefers a valid same-site `<head><link rel="canonical" href="..."></head>` when present and not
 * collapsed to the site root for a non-root page, falling back to `finalUrl`, then strips tracking
 * params and fragments.
 */
export function resolveCanonicalWebUrl(html: string, finalUrl: string): string {
  const parsedFinalUrl = parseHttpUrl(finalUrl);
  const $ = cheerio.load(html);

  let baseUrl = parsedFinalUrl;
  const baseHref = $("head base[href]").first().attr("href")?.trim();
  if (baseHref) {
    try {
      baseUrl = parseHttpUrl(new URL(baseHref, parsedFinalUrl).href);
    } catch {
      baseUrl = parsedFinalUrl;
    }
  }

  const canonicalCandidates: string[] = [];
  $("head link[rel][href]").each((_, el) => {
    const rel = $(el).attr("rel") ?? "";
    const tokens = rel
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (!tokens.includes("canonical")) return;
    const href = $(el).attr("href")?.trim();
    if (href) {
      canonicalCandidates.push(href);
    }
  });

  const normalizedFinalPath = parsedFinalUrl.pathname.replace(/\/{2,}$/, "/");

  for (const canonicalHref of canonicalCandidates) {
    try {
      const resolved = new URL(canonicalHref, baseUrl);
      const parsedCandidate = parseHttpUrl(resolved.href);
      assertPublicHostnameOrIp(parsedCandidate);

      if (!isSameSiteCanonical(parsedFinalUrl, parsedCandidate)) {
        continue;
      }

      const canonicalString = canonicalizeSourceUrl(parsedCandidate);
      const normalizedCandidate = new URL(canonicalString);
      const collapsesToRoot =
        normalizedFinalPath !== "/" &&
        normalizedCandidate.pathname === "/" &&
        normalizedCandidate.search === "";

      if (!collapsesToRoot) {
        return canonicalString;
      }
    } catch {
      // Ignore malformed, non-HTTP, or non-public canonical link tags and try the next candidate.
    }
  }

  return canonicalizeSourceUrl(parsedFinalUrl);
}

export class WebpageRecipeExtractor {
  private readonly fetcher: PageFetcher;

  constructor(
    private readonly llmExtractor: LlmRecipeExtractor,
    private readonly fetchOptions: FetchHtmlOptions,
    fetcher: PageFetcher = fetchHtmlPage,
  ) {
    this.fetcher = fetcher;
  }

  async extract(url: URL, options?: WebpageExtractOptions): Promise<ExtractionResult> {
    options?.signal?.throwIfAborted();
    options?.onStage?.("fetching_page", "Fetching webpage content");
    const fetchOpts: FetchHtmlOptions = {
      ...this.fetchOptions,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };
    const page = await this.fetcher(url, fetchOpts);
    const sourceUrl = resolveCanonicalWebUrl(page.html, page.finalUrl);

    // 1. Existing schema.org/Recipe JSON-LD takes highest precedence — return as-is.
    const jsonLdRecipe = extractRecipeJsonLd(page.html, sourceUrl);
    if (jsonLdRecipe) {
      return {
        recipe: jsonLdRecipe,
        method: "json-ld",
        sourceUrl,
      };
    }

    // 2. Fallback to HTML Microdata if present.
    const microdataRecipe = extractRecipeMicrodata(page.html, sourceUrl);
    if (microdataRecipe) {
      return {
        recipe: microdataRecipe,
        method: "microdata",
        sourceUrl,
      };
    }

    // 3. Otherwise extract readable text from the page and parse via LLM.
    const doc = extractHtmlText(page.html, sourceUrl);
    if (doc.text.length < 30) {
      throw new AppError(
        "NO_RECIPE_FOUND",
        "No readable text or recipe schema was found on the target webpage.",
        422,
      );
    }

    options?.signal?.throwIfAborted();
    options?.onStage?.("extracting_recipe", "Extracting recipe from webpage text");
    const assessment = await this.llmExtractor.extract({
      content: doc.text,
      inputKind: "webpage",
      metadata: doc.metadata,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });

    if (!assessment.hasRecipe || !assessment.recipe) {
      throw new AppError(
        "NO_RECIPE_FOUND",
        assessment.reason ?? "Could not extract a recipe from the webpage text.",
        422,
      );
    }

    return {
      recipe: assessment.recipe,
      method: "webpage-llm",
      sourceUrl,
    };
  }
}
