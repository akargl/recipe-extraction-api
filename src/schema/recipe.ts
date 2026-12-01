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

const nonEmptyString = z
  .string()
  .transform((s) => s.trim())
  .pipe(z.string().min(1));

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

export const extractedInstructionSectionSchema = z.object({
  sectionName: optionalTrimmedString,
  steps: z.array(nonEmptyString).default([]),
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
    .array(nonEmptyString)
    .nullable()
    .optional()
    .transform((arr) => (arr && arr.length > 0 ? arr : undefined)),
  author: optionalTrimmedString,
  recipeIngredient: z.array(nonEmptyString).default([]),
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
