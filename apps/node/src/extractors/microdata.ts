import * as cheerio from "cheerio";
import type { SchemaHowToStep, SchemaOrgRecipe } from "@recipe-extraction/core";

function readPropValue($el: cheerio.Cheerio<any>): string {
  const tag = ($el.prop("tagName") as string | undefined)?.toLowerCase();
  if (tag === "meta") return ($el.attr("content") ?? "").trim();
  if (tag === "time") return ($el.attr("datetime") ?? $el.text()).trim();
  if (tag === "img") return ($el.attr("src") ?? "").trim();
  if (tag === "a" || tag === "link") return ($el.attr("href") ?? $el.text()).trim();
  if (tag === "data") return ($el.attr("value") ?? $el.text()).trim();
  return $el.text().replace(/\s+/g, " ").trim();
}

/**
 * Fallback extractor for older recipe sites that expose schema.org/Recipe via HTML Microdata
 * instead of JSON-LD script blocks.
 */
export function extractRecipeMicrodata(
  html: string,
  sourceUrl?: string,
): SchemaOrgRecipe | undefined {
  const $ = cheerio.load(html);
  const root = $('[itemscope][itemtype*="schema.org/Recipe"]').first();
  if (root.length === 0) return undefined;

  const firstProp = (prop: string): string | undefined => {
    const $el = root.find(`[itemprop="${prop}"]`).first();
    if ($el.length === 0) return undefined;
    const val = readPropValue($el);
    return val.length > 0 ? val : undefined;
  };

  const allProps = (prop: string): string[] => {
    const values: string[] = [];
    root.find(`[itemprop="${prop}"]`).each((_, el) => {
      const val = readPropValue($(el));
      if (val.length > 0) values.push(val);
    });
    return values;
  };

  const ingredients = [
    ...allProps("recipeIngredient"),
    ...allProps("ingredients"),
  ];

  const instructionTexts = allProps("recipeInstructions");
  const instructions: SchemaHowToStep[] = instructionTexts.map((text) => ({
    "@type": "HowToStep",
    text,
  }));

  if (ingredients.length === 0 && instructions.length === 0) {
    return undefined;
  }

  const name =
    firstProp("name") ??
    ($("h1").first().text().replace(/\s+/g, " ").trim() ||
      $("title").first().text().replace(/\s+/g, " ").trim());
  if (!name) return undefined;

  const recipe: SchemaOrgRecipe = {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name,
  };

  const description = firstProp("description");
  if (description) recipe.description = description;
  if (sourceUrl) recipe.url = sourceUrl;

  const image = firstProp("image");
  if (image) recipe.image = image;

  const author = firstProp("author");
  if (author) {
    recipe.author = { "@type": "Person", name: author };
  }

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
