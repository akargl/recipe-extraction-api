import { z } from "zod";

export interface SchemaHowToStep {
  "@type": "HowToStep";
  text: string;
  name?: string;
  url?: string;
  image?: string | string[];
}

export interface SchemaHowToSection {
  "@type": "HowToSection";
  name: string;
  itemListElement: SchemaHowToStep[];
}

export interface SchemaPersonOrOrg {
  "@type": "Person" | "Organization";
  name: string;
  url?: string;
}

export interface SchemaNutritionInformation {
  "@type": "NutritionInformation";
  calories?: string;
  carbohydrateContent?: string;
  cholesterolContent?: string;
  fatContent?: string;
  fiberContent?: string;
  proteinContent?: string;
  saturatedFatContent?: string;
  servingSize?: string;
  sodiumContent?: string;
  sugarContent?: string;
  transFatContent?: string;
  unsaturatedFatContent?: string;
}

/**
 * Schema.org Recipe JSON-LD representation (https://schema.org/Recipe).
 * Allows additional schema.org properties when returned directly from an existing website JSON-LD.
 */
export interface SchemaOrgRecipe {
  "@context": "https://schema.org";
  "@type": "Recipe";
  name: string;
  description?: string;
  url?: string;
  image?: string | string[] | Record<string, unknown> | Record<string, unknown>[];
  author?: SchemaPersonOrOrg | SchemaPersonOrOrg[] | string;
  datePublished?: string;
  prepTime?: string;
  cookTime?: string;
  totalTime?: string;
  recipeYield?: string | string[];
  recipeCategory?: string | string[];
  recipeCuisine?: string | string[];
  keywords?: string | string[];
  recipeIngredient?: string[];
  recipeInstructions?: Array<SchemaHowToStep | SchemaHowToSection | string> | string;
  nutrition?: SchemaNutritionInformation | Record<string, unknown>;
  [key: string]: unknown;
}

export interface RecipeSourceMetadata {
  url?: string;
  image?: string;
  author?: string;
  title?: string;
}

const nonEmptyString = z.string().trim().min(1);

const trimmedNonEmptyStringArray = z
  .array(z.string())
  .transform((arr) => arr.map((s) => s.trim()).filter((s) => s.length > 0));

const optionalTrimmedString = z
  .string()
  .nullable()
  .optional()
  .transform((v) => {
    if (v === null || v === undefined) return undefined;
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const isoDurationRegex = /^P(?:\d+Y)?(?:\d+M)?(?:\d+W)?(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/;

const optionalDurationString = optionalTrimmedString.transform((v) => {
  if (v === undefined) return undefined;
  const upper = v.toUpperCase();
  if (upper !== "P" && upper !== "PT" && isoDurationRegex.test(upper)) {
    return upper;
  }
  return undefined;
});

/**
 * Strict JSON-Schema-compatible Zod schema sent to LLM providers via Vercel AI SDK `Output.object()`.
 * Uses `.nullable()` (without `.optional()` or `.transform()`) so providers enforcing OpenAI strict
 * structured outputs accept it cleanly.
 */
export const llmRecipeOutputSchema = z.object({
  hasRecipe: z
    .boolean()
    .describe(
      "True if the source actually contains a cooking/baking/drink recipe (ingredients and/or preparation steps). False if it is promotional copy, a bio, hashtags, unrelated text, or only a teaser without actual recipe content.",
    ),
  isComplete: z
    .boolean()
    .describe(
      "True if the source contains both ingredients and preparation steps. False if either ingredients or preparation steps are missing (for example, a description that lists ingredients but tells viewers to watch the video for steps).",
    ),
  reason: z
    .string()
    .nullable()
    .describe("Brief explanation when hasRecipe is false or isComplete is false."),
  recipe: z
    .object({
      name: z
        .string()
        .describe(
          "Recipe title from the source. If no title is provided, generate a concise, accurate title in the same language as the source.",
        ),
      description: z.string().nullable(),
      prepTime: z
        .string()
        .nullable()
        .describe("ISO 8601 duration (e.g. PT15M) if stated, otherwise null."),
      cookTime: z
        .string()
        .nullable()
        .describe("ISO 8601 duration (e.g. PT45M) if stated, otherwise null."),
      totalTime: z
        .string()
        .nullable()
        .describe("ISO 8601 duration (e.g. PT1H) if stated, otherwise null."),
      recipeYield: z
        .string()
        .nullable()
        .describe("Servings or yield exactly as stated (e.g. '4 servings', '16 cm Springform')."),
      recipeCategory: z.string().nullable(),
      recipeCuisine: z.string().nullable(),
      keywords: z.array(z.string()).nullable(),
      author: z.string().nullable(),
      recipeIngredient: z
        .array(z.string())
        .describe(
          "Every ingredient with its exact quantity, unit, preparation note, and wording as provided in the source. Do not convert units, scale, omit, or invent quantities.",
        ),
      instructionSections: z
        .array(
          z.object({
            sectionName: z.string().nullable(),
            steps: z
              .array(z.string())
              .describe(
                "Sequential preparation steps preserving the exact instructions, temperatures, and timings from the source.",
              ),
          }),
        )
        .describe(
          "Ordered instruction sections. Use sectionName when the recipe has named sub-parts (e.g. 'For the crust', 'Sauce'); otherwise use a single section with sectionName null.",
        ),
      nutrition: z
        .object({
          calories: z.string().nullable(),
          carbohydrateContent: z.string().nullable(),
          fatContent: z.string().nullable(),
          fiberContent: z.string().nullable(),
          proteinContent: z.string().nullable(),
          sodiumContent: z.string().nullable(),
          sugarContent: z.string().nullable(),
          servingSize: z.string().nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

export const extractedInstructionSectionSchema = z.object({
  sectionName: optionalTrimmedString,
  steps: trimmedNonEmptyStringArray.default([]),
});

export const extractedRecipePayloadSchema = z.object({
  name: nonEmptyString,
  description: optionalTrimmedString,
  prepTime: optionalDurationString,
  cookTime: optionalDurationString,
  totalTime: optionalDurationString,
  recipeYield: optionalTrimmedString,
  recipeCategory: optionalTrimmedString,
  recipeCuisine: optionalTrimmedString,
  keywords: z
    .array(z.string())
    .nullable()
    .optional()
    .transform((arr) => {
      if (!arr) return undefined;
      const cleaned = arr.map((s) => s.trim()).filter((s) => s.length > 0);
      return cleaned.length > 0 ? cleaned : undefined;
    }),
  author: optionalTrimmedString,
  recipeIngredient: trimmedNonEmptyStringArray.default([]),
  instructionSections: z.array(extractedInstructionSectionSchema).default([]),
  nutrition: z
    .object({
      calories: optionalTrimmedString,
      carbohydrateContent: optionalTrimmedString,
      fatContent: optionalTrimmedString,
      fiberContent: optionalTrimmedString,
      proteinContent: optionalTrimmedString,
      sodiumContent: optionalTrimmedString,
      sugarContent: optionalTrimmedString,
      servingSize: optionalTrimmedString,
    })
    .nullable()
    .optional(),
});

export const llmRecipeExtractionResultSchema = z.object({
  hasRecipe: z.boolean(),
  isComplete: z.boolean().optional().default(true),
  reason: optionalTrimmedString,
  recipe: extractedRecipePayloadSchema.nullable().optional(),
});

export type ExtractedRecipePayload = z.infer<typeof extractedRecipePayloadSchema>;
export type LlmRecipeExtractionResult = z.infer<typeof llmRecipeExtractionResultSchema>;

/**
 * Deterministically converts validated LLM extraction payload into a clean,
 * spec-compliant https://schema.org/Recipe JSON-LD object.
 */
export function buildSchemaOrgRecipe(
  payload: ExtractedRecipePayload,
  metadata?: RecipeSourceMetadata,
): SchemaOrgRecipe {
  const recipe: SchemaOrgRecipe = {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name: payload.name,
  };

  if (payload.description !== undefined) {
    recipe.description = payload.description;
  }
  if (metadata?.url !== undefined) {
    recipe.url = metadata.url;
  }
  if (metadata?.image !== undefined) {
    recipe.image = metadata.image;
  }

  const authorName = payload.author ?? metadata?.author;
  if (authorName !== undefined) {
    recipe.author = {
      "@type": "Person",
      name: authorName,
    };
  }

  if (payload.prepTime !== undefined) recipe.prepTime = payload.prepTime;
  if (payload.cookTime !== undefined) recipe.cookTime = payload.cookTime;
  if (payload.totalTime !== undefined) recipe.totalTime = payload.totalTime;
  if (payload.recipeYield !== undefined) recipe.recipeYield = payload.recipeYield;
  if (payload.recipeCategory !== undefined) recipe.recipeCategory = payload.recipeCategory;
  if (payload.recipeCuisine !== undefined) recipe.recipeCuisine = payload.recipeCuisine;
  if (payload.keywords !== undefined && payload.keywords.length > 0) {
    recipe.keywords = payload.keywords.join(", ");
  }

  if (payload.recipeIngredient.length > 0) {
    recipe.recipeIngredient = payload.recipeIngredient;
  }

  const nonEmptySections = payload.instructionSections.filter((s) => s.steps.length > 0);
  if (nonEmptySections.length > 0) {
    const hasNamedSections =
      nonEmptySections.length > 1 ||
      (nonEmptySections.length === 1 && nonEmptySections[0]?.sectionName !== undefined);

    if (hasNamedSections) {
      const instructions: Array<SchemaHowToStep | SchemaHowToSection> = [];
      for (const section of nonEmptySections) {
        const steps: SchemaHowToStep[] = section.steps.map((text) => ({
          "@type": "HowToStep",
          text,
        }));
        if (section.sectionName !== undefined) {
          instructions.push({
            "@type": "HowToSection",
            name: section.sectionName,
            itemListElement: steps,
          });
        } else {
          instructions.push(...steps);
        }
      }
      recipe.recipeInstructions = instructions;
    } else {
      const single = nonEmptySections[0];
      if (single) {
        recipe.recipeInstructions = single.steps.map((text) => ({
          "@type": "HowToStep",
          text,
        }));
      }
    }
  }

  if (payload.nutrition) {
    const nutritionEntries = Object.entries(payload.nutrition).filter(
      ([, v]) => v !== undefined,
    );
    if (nutritionEntries.length > 0) {
      recipe.nutrition = {
        "@type": "NutritionInformation",
        ...Object.fromEntries(nutritionEntries),
      };
    }
  }

  return recipe;
}
