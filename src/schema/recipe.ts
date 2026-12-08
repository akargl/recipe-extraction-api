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

const GENERIC_INGREDIENT_HEADING_REGEX = /^(?:ingredients?|zutaten|recipe|rezept)$/i;
const GENERIC_INSTRUCTION_HEADING_REGEX =
  /^(?:instructions?|directions?|method|preparation|steps?|zubereitung|anleitung|rezept)$/i;

function normalizeSectionHeading(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/[\s:#]+$/, "")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function formatIngredientSectionHeading(heading: string): string {
  return `# ${heading}`;
}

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
        .describe(
          "Explicitly stated recipe-level prep time as ISO 8601 duration (e.g. PT15M). MUST be null unless explicitly declared — NEVER guess, estimate, or infer from steps.",
        ),
      cookTime: z
        .string()
        .nullable()
        .describe(
          "Explicitly stated recipe-level cook/bake time as ISO 8601 duration (e.g. PT45M). MUST be null unless explicitly declared — NEVER guess, estimate, or extract/sum durations mentioned only inside instruction steps.",
        ),
      totalTime: z
        .string()
        .nullable()
        .describe(
          "Explicitly stated recipe-level total time as ISO 8601 duration (e.g. PT1H). MUST be null unless explicitly declared — NEVER guess, estimate, or sum step durations.",
        ),
      recipeYield: z
        .string()
        .nullable()
        .describe("Servings or yield exactly as stated (e.g. '4 servings', '16 cm Springform')."),
      recipeCategory: z
        .string()
        .nullable()
        .describe(
          "Recipe category (e.g. 'Lunch', 'Main Course', 'Dessert', 'Hauptgericht') in the recipe's language; may be inferred from the recipe if not explicitly stated.",
        ),
      recipeCuisine: z
        .string()
        .nullable()
        .describe(
          "Recipe cuisine (e.g. 'Italian', 'Levantine', 'Asiatisch') in the recipe's language; may be inferred from the recipe if not explicitly stated.",
        ),
      keywords: z
        .array(z.string())
        .nullable()
        .describe(
          "Relevant recipe keywords/tags in the recipe's language; may be inferred from the recipe and any hashtags if not explicitly listed.",
        ),
      author: z.string().nullable(),
      ingredientSections: z
        .array(
          z.object({
            sectionName: z
              .string()
              .nullable()
              .describe(
                "Exact ingredient group heading from the source without trailing colon (e.g. 'For the filling', 'Für die Soße'), or null for ungrouped/main ingredients. NEVER use generic labels like 'Ingredients', 'Zutaten', or 'RECIPE'.",
              ),
            ingredients: z
              .array(z.string())
              .describe(
                "Every ingredient in this group in exact original order, with exact quantity, unit, preparation note, and wording as provided. Never omit, deduplicate across groups, convert units, scale, or invent quantities.",
              ),
          }),
        )
        .describe(
          "Ordered ingredient groups matching the source. Use a single entry with sectionName null when ingredients are not grouped. When main ingredients precede a named sub-group (e.g. 'Für die Soße'), put main ingredients first with sectionName null, then the named sub-group.",
        ),
      instructionSections: z
        .array(
          z.object({
            sectionName: z
              .string()
              .nullable()
              .describe(
                "Sub-heading within the instructions (e.g. 'For the crust', 'Assembly'), or null when instructions have no sub-headings (or only a generic heading like 'Instructions'/'Zubereitung').",
              ),
            steps: z
              .array(z.string())
              .describe(
                "Every sequential preparation step in exact original order from step 1 (including preheating the oven / setup) to the final step (including assembly / serving), preserving temperatures, timings, and equipment.",
              ),
          }),
        )
        .describe(
          "ALL preparation instructions grouped into ordered sections. ALWAYS include every step here whenever instructions exist in the source. If the instructions are not divided into named sub-sections, return a single element: [{ sectionName: null, steps: [step1, step2, ...] }].",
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

export const extractedIngredientSectionSchema = z.object({
  sectionName: optionalTrimmedString,
  ingredients: trimmedNonEmptyStringArray.default([]),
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
  ingredientSections: z.array(extractedIngredientSectionSchema).optional().default([]),
  recipeIngredient: trimmedNonEmptyStringArray.optional().default([]),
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
 * Flattens structured `ingredientSections` into a Schema.org-compatible `recipeIngredient` array,
 * marking named ingredient group headings with a `# ` prefix (e.g. `# TOFU FILLING`).
 * Falls back to flat `recipeIngredient` when `ingredientSections` is absent or empty.
 */
export function resolveRecipeIngredients(payload: ExtractedRecipePayload): string[] {
  const flattened: string[] = [];

  for (const section of payload.ingredientSections) {
    const normalizedHeading = normalizeSectionHeading(section.sectionName);
    const heading =
      normalizedHeading !== undefined &&
      !GENERIC_INGREDIENT_HEADING_REGEX.test(normalizedHeading)
        ? normalizedHeading
        : undefined;

    const items = section.ingredients.filter((item, index) => {
      if (
        index === 0 &&
        heading !== undefined &&
        normalizeSectionHeading(item)?.toLowerCase() === heading.toLowerCase()
      ) {
        return false;
      }
      return true;
    });

    if (items.length === 0) continue;

    if (heading !== undefined) {
      flattened.push(formatIngredientSectionHeading(heading));
    }
    flattened.push(...items);
  }

  if (flattened.length > 0) {
    return flattened;
  }

  return payload.recipeIngredient;
}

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

  const resolvedIngredients = resolveRecipeIngredients(payload);
  if (resolvedIngredients.length > 0) {
    recipe.recipeIngredient = resolvedIngredients;
  }

  const nonEmptySections = payload.instructionSections
    .map((section) => {
      const normalizedHeading = normalizeSectionHeading(section.sectionName);
      const sectionName =
        normalizedHeading !== undefined &&
        !GENERIC_INSTRUCTION_HEADING_REGEX.test(normalizedHeading)
          ? normalizedHeading
          : undefined;
      return {
        ...(sectionName !== undefined ? { sectionName } : {}),
        steps: section.steps,
      };
    })
    .filter((s) => s.steps.length > 0);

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
