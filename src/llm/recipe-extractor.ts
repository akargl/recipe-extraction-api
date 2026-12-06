import {
  APICallError,
  generateText,
  NoObjectGeneratedError,
  Output,
  zodSchema,
  type LanguageModel,
} from "ai";
import { AppError } from "../errors.js";
import {
  buildSchemaOrgRecipe,
  llmRecipeExtractionResultSchema,
  llmRecipeOutputSchema,
  type RecipeSourceMetadata,
  type SchemaOrgRecipe,
} from "../schema/recipe.js";

export type ExtractionInputKind =
  | "plain-text"
  | "webpage"
  | "video-description"
  | "video-transcript";

export interface ExtractWithLlmInput {
  content: string;
  inputKind: ExtractionInputKind;
  metadata?: RecipeSourceMetadata;
  signal?: AbortSignal;
}

export interface LlmRecipeAssessment {
  hasRecipe: boolean;
  isComplete: boolean;
  reason?: string;
  recipe?: SchemaOrgRecipe;
}

export interface LlmRecipeExtractorOptions {
  timeoutMs?: number;
}

const MAX_INPUT_CHARS = 48_000;

const SYSTEM_PROMPT = `You are a precise, faithful recipe extraction engine. Your job is to extract structured recipe data from arbitrary text (web pages, plain text, social media captions, or video audio transcripts) into the requested JSON schema.

Core rules:
1. Detect recipe presence honestly:
   - Set hasRecipe=false if the text does NOT contain an actual recipe (e.g. only promotional links, creator bios, hashtags, calls to follow/subscribe, or vague teasing without ingredients or cooking steps).
   - Set hasRecipe=true if actual ingredients and/or preparation steps are present, even if the source is informal, spoken, or uses approximate amounts (e.g. "a handful of spinach", "a splash of soy sauce", "some garlic").
2. Assess completeness honestly:
   - Set isComplete=true ONLY if BOTH ingredients AND preparation steps are present in the provided text.
   - If only ingredients are listed (without how to prepare them) OR only preparation steps are given without ingredients, set hasRecipe=true and isComplete=false.
3. Preserve ingredients and instructions faithfully — NEVER modify them:
   - Keep the exact original language of the recipe. Never translate.
   - Keep every ingredient, quantity, unit, brand name, alternative, and parenthetical note as provided. Never convert units (e.g. g to cups), never scale quantities, never invent missing measurements, and never drop ingredients.
   - If the source groups ingredients under sub-sections (e.g. "For the dough", "For the sauce"), keep all ingredients in order and do not merge duplicate entries across sections; include the section context in parentheses only if needed to avoid ambiguity.
   - Keep preparation instructions faithful to the source, preserving temperatures, times, equipment, and order. Never invent extra steps or ingredients.
   - For spoken transcripts only: you may omit non-recipe chatter (greetings, sponsor segments, "like and subscribe", filler words like "um"/"uh") and break continuous speech into clean sequential steps, while keeping every actual cooking instruction and ingredient nuance intact.
4. Title:
   - Use the title from the source when present.
   - If no title is provided, generate a concise, descriptive title in the same language as the recipe.
5. Optional fields:
   - Only fill prepTime, cookTime, totalTime (ISO 8601 durations like PT20M, PT1H15M), recipeYield, recipeCategory, recipeCuisine, keywords, author, description, and nutrition when explicitly stated or directly supported by the source. Otherwise set them to null.`;

/**
 * Parses JSON returned by an LLM, tolerating optional Markdown fences or surrounding prose.
 */
export function parseLlmJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new SyntaxError("No valid JSON object found in LLM output.");
  }
}

function buildUserPrompt(input: ExtractWithLlmInput): string {
  const truncated =
    input.content.length > MAX_INPUT_CHARS
      ? `${input.content.slice(0, MAX_INPUT_CHARS)}\n\n[truncated]`
      : input.content;

  const contextLines: string[] = [`Source type: ${input.inputKind}`];
  if (input.metadata?.title) {
    contextLines.push(`Source title: ${input.metadata.title}`);
  }
  if (input.metadata?.author) {
    contextLines.push(`Source author/creator: ${input.metadata.author}`);
  }
  if (input.metadata?.url) {
    contextLines.push(`Source URL: ${input.metadata.url}`);
  }

  return `${contextLines.join("\n")}\n\nExtract the recipe from the following content:\n\n<<<CONTENT\n${truncated}\nCONTENT>>>`;
}

function extractStatusCode(err: unknown): number | undefined {
  if (APICallError.isInstance(err)) {
    return err.statusCode;
  }
  if (typeof err === "object" && err !== null) {
    const record = err as Record<string, unknown>;
    if (typeof record.statusCode === "number") return record.statusCode;
    if (typeof record.status_code === "number") return record.status_code;
    if (typeof record.cause === "object" && record.cause !== null) {
      return extractStatusCode(record.cause);
    }
  }
  return undefined;
}

function extractErrorText(err: unknown): string {
  const parts: string[] = [];
  if (err instanceof Error && err.message) {
    parts.push(err.message);
  }
  if (APICallError.isInstance(err) && err.responseBody) {
    parts.push(err.responseBody);
  }
  if (typeof err === "object" && err !== null && "cause" in err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      parts.push(cause.message);
    }
  }
  return parts.join(" ");
}

function isStructuredOutputUnsupportedError(err: unknown): boolean {
  const status = extractStatusCode(err);
  const text = extractErrorText(err);

  if (status === 501) {
    return true;
  }
  if (status === 400 && /structured output|response_format|json_schema/i.test(text)) {
    return true;
  }
  return /structured output is unavailable/i.test(text);
}

function toLlmAppError(err: unknown): AppError {
  if (err instanceof AppError) {
    return err;
  }
  if (APICallError.isInstance(err)) {
    const statusText = err.statusCode !== undefined ? `HTTP ${err.statusCode}: ` : "";
    return new AppError("LLM_ERROR", `LLM request failed (${statusText}${err.message})`, 502, {
      cause: err,
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new AppError("LLM_ERROR", `LLM request failed: ${message}`, 502, { cause: err });
}

let cachedFallbackSystemPrompt: Promise<string> | undefined;

async function getFallbackSystemPrompt(): Promise<string> {
  if (!cachedFallbackSystemPrompt) {
    cachedFallbackSystemPrompt = Promise.resolve(zodSchema(llmRecipeOutputSchema).jsonSchema).then(
      (schema) =>
        `${SYSTEM_PROMPT}\n\nRespond with ONLY a single valid raw JSON object (no markdown fences, no commentary) conforming strictly to this JSON Schema:\n${JSON.stringify(schema)}`,
    );
  }
  return cachedFallbackSystemPrompt;
}

export class LlmRecipeExtractor {
  private supportsStructuredOutput = true;
  private readonly timeoutMs?: number;

  constructor(
    private readonly model: LanguageModel,
    options?: LlmRecipeExtractorOptions,
  ) {
    if (options?.timeoutMs !== undefined) {
      this.timeoutMs = options.timeoutMs;
    }
  }

  async extract(input: ExtractWithLlmInput): Promise<LlmRecipeAssessment> {
    input.signal?.throwIfAborted();
    const userPrompt = buildUserPrompt(input);
    const raw = await this.generateExtractionPayload(userPrompt, input.signal);

    const parsed = llmRecipeExtractionResultSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError(
        "LLM_ERROR",
        `LLM output failed schema validation: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        502,
      );
    }

    const result = parsed.data;
    if (!result.hasRecipe || !result.recipe) {
      return {
        hasRecipe: false,
        isComplete: false,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
    }

    const hasIngredients = result.recipe.recipeIngredient.length > 0;
    const hasSteps = result.recipe.instructionSections.some((s) => s.steps.length > 0);
    if (!hasIngredients && !hasSteps) {
      return {
        hasRecipe: false,
        isComplete: false,
        reason: result.reason ?? "No ingredients or preparation instructions found.",
      };
    }

    const recipe = buildSchemaOrgRecipe(result.recipe, input.metadata);
    const isComplete = Boolean(result.isComplete && hasIngredients && hasSteps);

    return {
      hasRecipe: true,
      isComplete,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      recipe,
    };
  }

  private createAbortSignal(externalSignal?: AbortSignal): AbortSignal | undefined {
    const timeoutSignal =
      this.timeoutMs !== undefined ? AbortSignal.timeout(this.timeoutMs) : undefined;
    if (timeoutSignal && externalSignal) {
      return AbortSignal.any([timeoutSignal, externalSignal]);
    }
    return externalSignal ?? timeoutSignal;
  }

  private async generateExtractionPayload(
    userPrompt: string,
    externalSignal?: AbortSignal,
  ): Promise<unknown> {
    if (this.supportsStructuredOutput) {
      const abortSignal = this.createAbortSignal(externalSignal);
      try {
        const result = await generateText({
          model: this.model,
          system: SYSTEM_PROMPT,
          prompt: userPrompt,
          temperature: 0,
          maxRetries: 1,
          ...(abortSignal !== undefined ? { abortSignal } : {}),
          output: Output.object({
            name: "recipe_extraction",
            schema: llmRecipeOutputSchema,
          }),
        });
        return result.output;
      } catch (err) {
        if (externalSignal?.aborted) {
          throw err;
        }
        if (isStructuredOutputUnsupportedError(err)) {
          // Some backends (e.g. Ollama MLX/NVFP4 or OpenAI-compatible gateways) do not support
          // grammar-constrained / json_schema structured outputs yet.
          this.supportsStructuredOutput = false;
        } else if (NoObjectGeneratedError.isInstance(err) && err.text) {
          // Tolerate models that emit valid JSON wrapped in markdown fences or omit nullable keys.
          try {
            return parseLlmJson(err.text);
          } catch {
            throw toLlmAppError(err);
          }
        } else {
          throw toLlmAppError(err);
        }
      }
    }

    externalSignal?.throwIfAborted();
    const fallbackSystem = await getFallbackSystemPrompt();
    const abortSignal = this.createAbortSignal(externalSignal);
    let text: string;
    try {
      const result = await generateText({
        model: this.model,
        system: fallbackSystem,
        prompt: userPrompt,
        temperature: 0,
        maxRetries: 1,
        ...(abortSignal !== undefined ? { abortSignal } : {}),
      });
      text = result.text;
    } catch (err) {
      if (externalSignal?.aborted) {
        throw err;
      }
      throw toLlmAppError(err);
    }

    if (!text.trim()) {
      throw new AppError("LLM_ERROR", "LLM returned empty content.", 502);
    }

    try {
      return parseLlmJson(text);
    } catch (err) {
      throw new AppError("LLM_ERROR", "LLM returned invalid JSON output.", 502, { cause: err });
    }
  }
}
