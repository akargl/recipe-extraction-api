import * as cheerio from "cheerio";
import { extractRecipeFromJsonLdBlocks, type SchemaOrgRecipe } from "@recipe-extraction/core";

/**
 * Extracts an existing https://schema.org/Recipe JSON-LD object from HTML if present,
 * preserving the website's exposed fields while normalizing @context and @type.
 */
export function extractRecipeJsonLd(html: string, sourceUrl?: string): SchemaOrgRecipe | undefined {
  const $ = cheerio.load(html);
  const blocks = $('script[type*="ld+json"]')
    .toArray()
    .map((script) => $(script).text());
  return extractRecipeFromJsonLdBlocks(blocks, sourceUrl);
}
