import { AppError } from "../errors.js";
import {
  buildSchemaOrgRecipe,
  llmRecipeExtractionResultSchema,
  type RecipeSourceMetadata,
  type SchemaOrgRecipe,
} from "../schema/recipe.js";
import type { LlmProvider } from "./types.js";

export type ExtractionInputKind =
  | "plain-text"
  | "webpage"
  | "video-description"
  | "video-transcript";

export interface ExtractWithLlmInput {
  content: string;
  inputKind: ExtractionInputKind;
  metadata?: RecipeSourceMetadata;
}

export interface LlmRecipeAssessment {
  hasRecipe: boolean;
  isComplete: boolean;
  reason?: string;
  recipe?: SchemaOrgRecipe;
}

const MAX_INPUT_CHARS = 48_000;

const EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["hasRecipe", "isComplete"],
  properties: {
    hasRecipe: {
      type: "boolean",
      description:
        "True if the source actually contains a cooking/baking/drink recipe (ingredients and/or preparation steps). False if it is promotional copy, a bio, hashtags, unrelated text, or only a teaser without actual recipe content.",
    },
    isComplete: {
      type: "boolean",
      description:
        "True if the source contains both ingredients and preparation steps. False if either ingredients or preparation steps are missing (for example, a description that lists ingredients but tells viewers to watch the video for steps).",
    },
    reason: {
      type: ["string", "null"],
      description: "Brief explanation when hasRecipe is false or isComplete is false.",
    },
    recipe: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["name", "recipeIngredient", "instructionSections"],
      properties: {
        name: {
          type: "string",
          description:
            "Recipe title from the source. If no title is provided, generate a concise, accurate title in the same language as the source.",
        },
        description: { type: ["string", "null"] },
        prepTime: {
          type: ["string", "null"],
          description: "ISO 8601 duration (e.g. PT15M) if stated, otherwise null.",
        },
        cookTime: {
          type: ["string", "null"],
          description: "ISO 8601 duration (e.g. PT45M) if stated, otherwise null.",
        },
        totalTime: {
          type: ["string", "null"],
          description: "ISO 8601 duration (e.g. PT1H) if stated, otherwise null.",
        },
        recipeYield: {
          type: ["string", "null"],
          description: "Servings or yield exactly as stated (e.g. '4 servings', '16 cm Springform').",
        },
        recipeCategory: { type: ["string", "null"] },
        recipeCuisine: { type: ["string", "null"] },
        keywords: {
          type: ["array", "null"],
          items: { type: "string" },
        },
        author: { type: ["string", "null"] },
        recipeIngredient: {
          type: "array",
          items: { type: "string" },
          description:
            "Every ingredient with its exact quantity, unit, preparation note, and wording as provided in the source. Do not convert units, scale, omit, or invent quantities.",
        },
        instructionSections: {
          type: "array",
          description:
            "Ordered instruction sections. Use sectionName when the recipe has named sub-parts (e.g. 'For the crust', 'Sauce'); otherwise use a single section with sectionName null.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["steps"],
            properties: {
              sectionName: { type: ["string", "null"] },
              steps: {
                type: "array",
                items: { type: "string" },
                description:
                  "Sequential preparation steps preserving the exact instructions, temperatures, and timings from the source.",
              },
            },
          },
        },
        nutrition: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            calories: { type: ["string", "null"] },
            carbohydrateContent: { type: ["string", "null"] },
            fatContent: { type: ["string", "null"] },
            fiberContent: { type: ["string", "null"] },
            proteinContent: { type: ["string", "null"] },
            sodiumContent: { type: ["string", "null"] },
            sugarContent: { type: ["string", "null"] },
            servingSize: { type: ["string", "null"] },
          },
        },
      },
    },
  },
};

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

export class LlmRecipeExtractor {
  constructor(private readonly provider: LlmProvider) {}

  async extract(input: ExtractWithLlmInput): Promise<LlmRecipeAssessment> {
    const raw = await this.provider.completeJson({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: buildUserPrompt(input),
      schemaName: "recipe_extraction",
      jsonSchema: EXTRACTION_JSON_SCHEMA,
    });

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
}
