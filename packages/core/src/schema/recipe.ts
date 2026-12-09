import { z } from "zod/v4";

const schemaImageValueSchema = z.union([
  z.string(),
  z.record(z.string(), z.unknown()),
  z.array(z.union([z.string(), z.record(z.string(), z.unknown())])),
]);

export const schemaHowToStepSchema = z
  .looseObject({
    "@type": z.literal("HowToStep"),
    text: z.string().describe("Preparation step instruction text.").optional(),
    name: z.string().describe("Optional short step title.").optional(),
    url: z.url().optional(),
    image: schemaImageValueSchema.optional(),
  })
  .meta({ id: "SchemaHowToStep" });

export type SchemaHowToStep = z.infer<typeof schemaHowToStepSchema>;

export const schemaHowToSectionSchema = z
  .looseObject({
    "@type": z.literal("HowToSection"),
    name: z.string().describe("Section heading (e.g. 'For the crust').").optional(),
    itemListElement: z.array(z.union([schemaHowToStepSchema, z.string()])),
  })
  .meta({ id: "SchemaHowToSection" });

export type SchemaHowToSection = z.infer<typeof schemaHowToSectionSchema>;

export const schemaPersonOrOrgSchema = z
  .looseObject({
    "@type": z.enum(["Person", "Organization"]),
    name: z.string(),
    url: z.url().optional(),
  })
  .meta({ id: "SchemaPersonOrOrg" });

export type SchemaPersonOrOrg = z.infer<typeof schemaPersonOrOrgSchema>;

export const schemaNutritionInformationSchema = z
  .looseObject({
    "@type": z.literal("NutritionInformation"),
    calories: z.string().optional(),
    carbohydrateContent: z.string().optional(),
    cholesterolContent: z.string().optional(),
    fatContent: z.string().optional(),
    fiberContent: z.string().optional(),
    proteinContent: z.string().optional(),
    saturatedFatContent: z.string().optional(),
    servingSize: z.string().optional(),
    sodiumContent: z.string().optional(),
    sugarContent: z.string().optional(),
    transFatContent: z.string().optional(),
    unsaturatedFatContent: z.string().optional(),
  })
  .meta({ id: "SchemaNutritionInformation" });

export type SchemaNutritionInformation = z.infer<typeof schemaNutritionInformationSchema>;

/**
 * Schema.org Recipe JSON-LD representation (https://schema.org/Recipe).
 * Allows additional schema.org properties when returned directly from an existing website JSON-LD.
 */
export const schemaOrgRecipeSchema = z
  .looseObject({
    "@context": z.literal("https://schema.org"),
    "@type": z.literal("Recipe"),
    name: z.string().describe("Recipe title."),
    description: z.string().optional(),
    url: z.url().optional(),
    image: schemaImageValueSchema.optional(),
    author: z
      .union([
        schemaPersonOrOrgSchema,
        z.string(),
        z.record(z.string(), z.unknown()),
        z.array(z.union([schemaPersonOrOrgSchema, z.string(), z.record(z.string(), z.unknown())])),
      ])
      .optional(),
    datePublished: z.string().optional(),
    prepTime: z.string().describe("ISO 8601 duration (e.g. `PT15M`).").optional(),
    cookTime: z.string().describe("ISO 8601 duration (e.g. `PT45M`).").optional(),
    totalTime: z.string().describe("ISO 8601 duration (e.g. `PT1H`).").optional(),
    recipeYield: z
      .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
      .optional(),
    recipeCategory: z.union([z.string(), z.array(z.string())]).optional(),
    recipeCuisine: z.union([z.string(), z.array(z.string())]).optional(),
    keywords: z.union([z.string(), z.array(z.string())]).optional(),
    recipeIngredient: z
      .array(z.string())
      .describe(
        "Ordered ingredient strings. Named ingredient groups produced by LLM extraction are prefixed with `# ` (e.g. `# For the sauce`).",
      )
      .optional(),
    recipeInstructions: z
      .union([
        z.array(
          z.union([
            schemaHowToStepSchema,
            schemaHowToSectionSchema,
            z.string(),
            z.record(z.string(), z.unknown()),
          ]),
        ),
        z.string(),
      ])
      .optional(),
    nutrition: z
      .union([schemaNutritionInformationSchema, z.record(z.string(), z.unknown())])
      .optional(),
  })
  .meta({
    id: "SchemaOrgRecipe",
    description:
      "Schema.org Recipe JSON-LD object (`https://schema.org/Recipe`). May include additional Schema.org properties when returned directly from existing website JSON-LD.",
  });

export type SchemaOrgRecipe = z.infer<typeof schemaOrgRecipeSchema>;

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
