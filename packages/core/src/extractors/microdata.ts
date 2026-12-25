import type { SchemaHowToStep, SchemaOrgRecipe } from "../schema/recipe.js";
import { isSafeImageUrl } from "./json-ld-core.js";

export function buildMicrodataRecipe(
  props: ReadonlyMap<string, string[]>,
  fallbackTitle: string | undefined,
  sourceUrl?: string,
): SchemaOrgRecipe | undefined {
  const firstProp = (prop: string): string | undefined => props.get(prop)?.[0];
  const allProps = (prop: string): string[] => props.get(prop) ?? [];

  const ingredients = [...allProps("recipeIngredient"), ...allProps("ingredients")];
  const instructionTexts = allProps("recipeInstructions");
  const instructions: SchemaHowToStep[] = instructionTexts.map((text) => ({
    "@type": "HowToStep",
    text,
  }));

  if (ingredients.length === 0 && instructions.length === 0) {
    return undefined;
  }

  const name = firstProp("name") ?? fallbackTitle;
  if (!name) return undefined;

  const recipe: SchemaOrgRecipe = {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name,
  };
  if (sourceUrl) recipe.url = sourceUrl;

  const description = firstProp("description");
  if (description) recipe.description = description;
  const image = firstProp("image")?.trim();
  if (image && isSafeImageUrl(image)) {
    recipe.image = image;
  }
  const author = firstProp("author");
  if (author) recipe.author = { "@type": "Person", name: author };

  const prepTime = firstProp("prepTime");
  if (prepTime) recipe.prepTime = prepTime;
  const cookTime = firstProp("cookTime");
  if (cookTime) recipe.cookTime = cookTime;
  const totalTime = firstProp("totalTime");
  if (totalTime) recipe.totalTime = totalTime;
  const recipeYield = firstProp("recipeYield");
  if (recipeYield) recipe.recipeYield = recipeYield;
  const recipeCategory = firstProp("recipeCategory");
  if (recipeCategory) recipe.recipeCategory = recipeCategory;
  const recipeCuisine = firstProp("recipeCuisine");
  if (recipeCuisine) recipe.recipeCuisine = recipeCuisine;
  const keywords = firstProp("keywords");
  if (keywords) recipe.keywords = keywords;

  if (ingredients.length > 0) recipe.recipeIngredient = ingredients;
  if (instructions.length > 0) recipe.recipeInstructions = instructions;

  return recipe;
}
