import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import { classifyUrl, parseHttpUrl } from "../utils/url.js";
import type { ExtractionResult } from "./types.js";
import type { VideoRecipeExtractor } from "./video.js";
import type { WebpageRecipeExtractor } from "./webpage.js";

export interface ExtractUrlOptions {
  language?: string;
}

export class RecipeExtractionService {
  constructor(
    private readonly webpageExtractor: WebpageRecipeExtractor,
    private readonly videoExtractor: VideoRecipeExtractor,
    private readonly llmExtractor: LlmRecipeExtractor,
  ) {}

  async extractFromUrl(url: string, options?: ExtractUrlOptions): Promise<ExtractionResult> {
    const parsedUrl = parseHttpUrl(url);
    const kind = classifyUrl(parsedUrl);

    if (kind === "youtube" || kind === "instagram") {
      return this.videoExtractor.extract(parsedUrl, options);
    }

    return this.webpageExtractor.extract(parsedUrl);
  }

  async extractFromText(text: string): Promise<ExtractionResult> {
    const assessment = await this.llmExtractor.extract({
      content: text,
      inputKind: "plain-text",
    });

    if (!assessment.hasRecipe || !assessment.recipe) {
      throw new AppError(
        "NO_RECIPE_FOUND",
        assessment.reason ?? "Could not extract a recipe from the provided text.",
        422,
      );
    }

    return {
      recipe: assessment.recipe,
      method: "text-llm",
    };
  }
}
