import { isTag, isText, type Document } from "domhandler";
import { parseDocument } from "htmlparser2";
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
import { asDocument } from "./html-document.js";
import { extractHtmlText } from "./html-text.js";
import { extractRecipeJsonLd } from "./json-ld.js";
import { extractRecipeMicrodata } from "./microdata.js";

export type PageFetcher = (url: URL, options: FetchHtmlOptions) => Promise<FetchedPage>;
export type { WebpageExtractOptions };

const HEAD_TAGS = new Set([
  "base", "basefont", "bgsound", "link", "meta", "noframes", "noscript", "script", "style",
  "template", "title",
]);

/** Read only leading head content, even when the HTML omits <html>, <head> or </head>. */
export function resolveCanonicalWebUrl(html: string | Document, finalUrl: string): string {
  let baseHref: string | undefined;
  const canonicalCandidates: string[] = [];
  let node = asDocument(html).firstChild;
  while (node) {
    if (isText(node) && node.data.trim()) break;
    if (isTag(node)) {
      if (node.name === "html" || node.name === "head") {
        node = node.firstChild;
        continue;
      }
      if (!HEAD_TAGS.has(node.name)) break;

      const href = node.attribs.href?.trim();
      if (node.name === "base") baseHref ??= href;
      if (node.name === "link" && href && /(?:^|\s)canonical(?:\s|$)/i.test(node.attribs.rel ?? "")) {
        canonicalCandidates.push(href);
      }
    }
    node = node.next;
  }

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
    const document = parseDocument(page.html);
    const sourceUrl = resolveCanonicalWebUrl(document, page.finalUrl);

    // 1. Existing schema.org/Recipe JSON-LD takes highest precedence — return as-is.
    const jsonLdRecipe = extractRecipeJsonLd(document, sourceUrl);
    if (jsonLdRecipe) {
      return {
        recipe: jsonLdRecipe,
        method: "json-ld",
        sourceUrl,
      };
    }

    // 2. Fallback to HTML Microdata if present.
    const microdataRecipe = extractRecipeMicrodata(document, sourceUrl);
    if (microdataRecipe) {
      return {
        recipe: microdataRecipe,
        method: "microdata",
        sourceUrl,
      };
    }

    // 3. Otherwise extract readable text from the page and parse via LLM.
    const doc = extractHtmlText(document, sourceUrl);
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
