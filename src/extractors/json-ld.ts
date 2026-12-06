import * as cheerio from "cheerio";
import type { SchemaOrgRecipe } from "../schema/recipe.js";

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRecipeType(typeValue: unknown): boolean {
  const matches = (t: unknown): boolean => {
    if (typeof t !== "string") return false;
    const normalized = t.trim().toLowerCase();
    return (
      normalized === "recipe" ||
      normalized === "http://schema.org/recipe" ||
      normalized === "https://schema.org/recipe" ||
      normalized === "schema:recipe"
    );
  };

  if (Array.isArray(typeValue)) {
    return typeValue.some(matches);
  }
  return matches(typeValue);
}

function indexIds(node: unknown, idMap: Map<string, JsonObject>): void {
  if (Array.isArray(node)) {
    for (const item of node) indexIds(item, idMap);
    return;
  }
  if (!isJsonObject(node)) return;

  if (typeof node["@id"] === "string" && Object.keys(node).length > 1) {
    idMap.set(node["@id"], node);
  }

  for (const value of Object.values(node)) {
    indexIds(value, idMap);
  }
}

function resolveIdReferences(
  node: unknown,
  idMap: Map<string, JsonObject>,
  seen: Set<string>,
  depth = 0,
): unknown {
  if (depth > 8) return node;

  if (Array.isArray(node)) {
    return node.map((item) => resolveIdReferences(item, idMap, seen, depth + 1));
  }

  if (!isJsonObject(node)) return node;

  const keys = Object.keys(node);
  if (keys.length === 1 && typeof node["@id"] === "string") {
    const id = node["@id"];
    if (!seen.has(id)) {
      const target = idMap.get(id);
      if (target) {
        const nextSeen = new Set(seen);
        nextSeen.add(id);
        return resolveIdReferences(target, idMap, nextSeen, depth + 1);
      }
    }
    return node;
  }

  const resolved: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    resolved[key] = resolveIdReferences(value, idMap, seen, depth + 1);
  }
  return resolved;
}

function findRecipeNodes(node: unknown, out: JsonObject[]): void {
  if (Array.isArray(node)) {
    for (const item of node) findRecipeNodes(item, out);
    return;
  }
  if (!isJsonObject(node)) return;

  if (isRecipeType(node["@type"])) {
    out.push(node);
  }

  if (Array.isArray(node["@graph"])) {
    findRecipeNodes(node["@graph"], out);
  }

  // Some websites embed the Recipe inside mainEntity / mainEntityOfPage / itemListElement.
  for (const key of ["mainEntity", "itemListElement", "about", "hasPart"]) {
    if (node[key] !== undefined) {
      findRecipeNodes(node[key], out);
    }
  }
}

function hasUsableRecipeFields(node: JsonObject): boolean {
  const hasIngredients =
    Array.isArray(node.recipeIngredient) && node.recipeIngredient.length > 0;
  const hasLegacyIngredients =
    Array.isArray(node.ingredients) && node.ingredients.length > 0;
  const hasInstructions =
    (Array.isArray(node.recipeInstructions) && node.recipeInstructions.length > 0) ||
    (typeof node.recipeInstructions === "string" && node.recipeInstructions.trim().length > 0);
  return hasIngredients || hasLegacyIngredients || hasInstructions;
}

function parseJsonLdBlock(raw: string): unknown | undefined {
  const cleaned = raw
    .trim()
    .replace(/^<!--\s*/, "")
    .replace(/\s*-->$/, "")
    .trim();
  if (!cleaned) return undefined;

  try {
    return JSON.parse(cleaned);
  } catch {
    // Retry after stripping illegal unescaped control characters inside strings.
    try {
      const sanitized = cleaned.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ");
      return JSON.parse(sanitized);
    } catch {
      return undefined;
    }
  }
}

/**
 * Extracts an existing https://schema.org/Recipe JSON-LD object from HTML if present,
 * preserving the website's exposed fields while normalizing @context and @type.
 */
export function extractRecipeJsonLd(html: string, sourceUrl?: string): SchemaOrgRecipe | undefined {
  const $ = cheerio.load(html);
  const scripts = $('script[type*="ld+json"]').toArray();

  for (const script of scripts) {
    const raw = $(script).text();
    const parsed = parseJsonLdBlock(raw);
    if (parsed === undefined) continue;

    const idMap = new Map<string, JsonObject>();
    indexIds(parsed, idMap);

    const candidates: JsonObject[] = [];
    findRecipeNodes(parsed, candidates);

    const usable = candidates.find(hasUsableRecipeFields) ?? candidates[0];
    if (!usable) continue;
    if (!hasUsableRecipeFields(usable)) continue;

    const resolved = resolveIdReferences(usable, idMap, new Set<string>()) as JsonObject;
    const name =
      typeof resolved.name === "string" && resolved.name.trim().length > 0
        ? resolved.name.trim()
        : undefined;

    if (!name) continue;

    const normalized: SchemaOrgRecipe = {
      ...resolved,
      "@context": "https://schema.org",
      "@type": "Recipe",
      name,
    };

    if (
      (typeof normalized.url !== "string" || normalized.url.trim().length === 0) &&
      sourceUrl !== undefined
    ) {
      normalized.url = sourceUrl;
    }

    return normalized;
  }

  return undefined;
}
