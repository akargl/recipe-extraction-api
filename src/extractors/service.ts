import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import { classifyUrl, parseHttpUrl } from "../utils/url.js";
import type { ExtractionResult } from "./types.js";
import type { VideoRecipeExtractor } from "./video.js";
import type { WebpageRecipeExtractor } from "./webpage.js";

export type ExtractRequest =
  | { url: string; language?: string }
  | { text: string };

export class RecipeExtractionService {
  constructor(
    private readonly webpageExtractor: WebpageRecipeExtractor,
    private readonly videoExtractor: VideoRecipeExtractor,
    private readonly llmExtractor: LlmRecipeExtractor,
  ) {}

  async extract(request: ExtractRequest): Promise<ExtractionResult> {
    if ("text" in request) {
      const assessment = await this.llmExtractor.extract({
        content: request.text,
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

    const parsedUrl = parseHttpUrl(request.url);
    const kind = classifyUrl(parsedUrl);

    if (kind === "youtube" || kind === "instagram") {
      return this.videoExtractor.extract(
        parsedUrl,
        request.language !== undefined ? { language: request.language } : undefined,
      );
    }

    return this.webpageExtractor.extract(parsedUrl);
  }
}
