import * as cheerio from "cheerio";
import {
  AppError,
  selectCanonicalWebUrl,
  type ExtractionResult,
  type FetchedPage,
  type FetchHtmlOptions,
  type LlmRecipeExtractor,
  type WebpageExtractor,
  type WebpageExtractOptions,
} from "@recipe-extraction/core";
import { fetchHtmlPageNode } from "../utils/dns.js";
import { extractHtmlText } from "./html-text.js";
import { extractRecipeJsonLd } from "./json-ld.js";
import { extractRecipeMicrodata } from "./microdata.js";

export type PageFetcher = (url: URL, options: FetchHtmlOptions) => Promise<FetchedPage>;
export type { WebpageExtractOptions };

/**
 * Resolves the canonical URL for a fetched HTML page.
 * Prefers a valid same-site `<head><link rel="canonical" href="..."></head>` when present and not
 * collapsed to the site root for a non-root page, falling back to `finalUrl`, then strips tracking
 * params and fragments.
 */
export function resolveCanonicalWebUrl(html: string, finalUrl: string): string {
  const $ = cheerio.load(html);
  const baseHref = $("head base[href]").first().attr("href")?.trim();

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

  return selectCanonicalWebUrl(finalUrl, baseHref, canonicalCandidates);
}

export class WebpageRecipeExtractor implements WebpageExtractor {
  private readonly fetcher: PageFetcher;

  constructor(
    private readonly llmExtractor: LlmRecipeExtractor,
    private readonly fetchOptions: FetchHtmlOptions,
    fetcher: PageFetcher = fetchHtmlPageNode,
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
