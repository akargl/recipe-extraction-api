import type { Document } from "domhandler";
import { DomUtils } from "htmlparser2";
import { extractRecipeFromJsonLdBlocks, type SchemaOrgRecipe } from "@recipe-extraction/core";
import { asDocument } from "./html-document.js";

/**
 * Extracts an existing https://schema.org/Recipe JSON-LD object from HTML if present,
 * preserving the website's exposed fields while normalizing @context and @type.
 */
export function extractRecipeJsonLd(
  html: string | Document,
  sourceUrl?: string,
): SchemaOrgRecipe | undefined {
  const scripts = DomUtils.findAll(
    (el) => el.name === "script" && !!el.attribs.type?.toLowerCase().includes("ld+json"),
    asDocument(html),
  );
  return extractRecipeFromJsonLdBlocks(scripts.map(DomUtils.textContent), sourceUrl);
}
