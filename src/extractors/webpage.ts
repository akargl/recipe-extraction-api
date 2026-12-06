import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import { fetchHtmlPage, type FetchHtmlOptions, type FetchedPage } from "../utils/http.js";
import { extractHtmlText } from "./html-text.js";
import { extractRecipeJsonLd } from "./json-ld.js";
import { extractRecipeMicrodata } from "./microdata.js";
import type { ExtractionResult, StageCallback } from "./types.js";

export type PageFetcher = (url: URL, options: FetchHtmlOptions) => Promise<FetchedPage>;

export interface WebpageExtractOptions {
  onStage?: StageCallback;
  signal?: AbortSignal;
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

    // 1. Existing schema.org/Recipe JSON-LD takes highest precedence — return as-is.
    const jsonLdRecipe = extractRecipeJsonLd(page.html, page.finalUrl);
    if (jsonLdRecipe) {
      return {
        recipe: jsonLdRecipe,
        method: "json-ld",
        sourceUrl: page.finalUrl,
      };
    }

    // 2. Fallback to HTML Microdata if present.
    const microdataRecipe = extractRecipeMicrodata(page.html, page.finalUrl);
    if (microdataRecipe) {
      return {
        recipe: microdataRecipe,
        method: "microdata",
        sourceUrl: page.finalUrl,
      };
    }

    // 3. Otherwise extract readable text from the page and parse via LLM.
    const doc = extractHtmlText(page.html, page.finalUrl);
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
      sourceUrl: page.finalUrl,
    };
  }
}
