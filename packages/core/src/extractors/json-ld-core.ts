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

const MAX_JSONLD_DEPTH = 32;
const MAX_RESOLVE_DEPTH = 8;
const MAX_DEREF_NODES = 500;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isSafeImageUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    try {
      return new URL(trimmed, "https://relative.invalid").origin === "https://relative.invalid";
    } catch {
      return false;
    }
  }
  return isSafeHttpUrl(trimmed);
}

function sanitizeImageValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    return isSafeImageUrl(value) ? value.trim() : undefined;
  }
  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => sanitizeImageValue(item, depth + 1))
      .filter((item) => item !== undefined);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (isJsonObject(value)) {
    const copy: JsonObject = { ...value };
    if ("url" in copy) {
      const safeUrl = sanitizeImageValue(copy.url, depth + 1);
      if (safeUrl === undefined) return undefined;
      copy.url = safeUrl;
    }
    if ("contentUrl" in copy) {
      const safeContentUrl = sanitizeImageValue(copy.contentUrl, depth + 1);
      if (safeContentUrl === undefined) return undefined;
      copy.contentUrl = safeContentUrl;
    }
    return copy;
  }
  return undefined;
}

function indexIds(node: unknown, idMap: Map<string, JsonObject>, depth = 0): void {
  if (depth > MAX_JSONLD_DEPTH) return;
  if (Array.isArray(node)) {
    for (const item of node) indexIds(item, idMap, depth + 1);
    return;
  }
  if (!isJsonObject(node)) return;

  if (typeof node["@id"] === "string" && Object.keys(node).length > 1) {
    idMap.set(node["@id"], node);
  }

  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    indexIds(value, idMap, depth + 1);
  }
}

interface ResolveBudget {
  /** Counts nodes materialized via `@id` dereferencing (prevents DAG expansion DoS without truncating inline Recipe fields). */
  derefNodes: number;
}

function resolveIdReferences(
  node: unknown,
  idMap: Map<string, JsonObject>,
  seen: Set<string>,
  budget: ResolveBudget,
  depth = 0,
): unknown {
  if (depth > MAX_JSONLD_DEPTH) return undefined;

  const inDeref = seen.size > 0;
  if (inDeref && budget.derefNodes >= MAX_DEREF_NODES) {
    return undefined;
  }

  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const item of node) {
      if (inDeref && budget.derefNodes >= MAX_DEREF_NODES) break;
      const resolvedItem = resolveIdReferences(item, idMap, seen, budget, depth + 1);
      if (resolvedItem !== undefined) {
        out.push(resolvedItem);
      }
    }
    return out;
  }

  if (!isJsonObject(node)) return node;

  const keys = Object.keys(node);
  if (keys.length === 1 && typeof node["@id"] === "string") {
    const id = node["@id"];
    if (!seen.has(id) && depth < MAX_RESOLVE_DEPTH && budget.derefNodes < MAX_DEREF_NODES) {
      const target = idMap.get(id);
      if (target) {
        budget.derefNodes += 1;
        const nextSeen = new Set(seen);
        nextSeen.add(id);
        return resolveIdReferences(target, idMap, nextSeen, budget, depth + 1);
      }
    }
    return { "@id": id };
  }

  if (inDeref) {
    budget.derefNodes += 1;
  }
  const resolved: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    if (inDeref && budget.derefNodes >= MAX_DEREF_NODES) break;
    const resolvedVal = resolveIdReferences(value, idMap, seen, budget, depth + 1);
    if (resolvedVal !== undefined) {
      resolved[key] = resolvedVal;
    }
  }
  return resolved;
}

function findRecipeNodes(node: unknown, out: JsonObject[], depth = 0): void {
  if (depth > MAX_JSONLD_DEPTH) return;
  if (Array.isArray(node)) {
    for (const item of node) findRecipeNodes(item, out, depth + 1);
    return;
  }
  if (!isJsonObject(node)) return;

  if (isRecipeType(node["@type"])) {
    out.push(node);
  }

  if (Array.isArray(node["@graph"])) {
    findRecipeNodes(node["@graph"], out, depth + 1);
  }

  for (const key of ["mainEntity", "itemListElement", "about", "hasPart"]) {
    if (node[key] !== undefined) {
      findRecipeNodes(node[key], out, depth + 1);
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

export function parseJsonLdBlock(raw: string): unknown | undefined {
  const cleaned = raw
    .trim()
    .replace(/^<!--\s*/, "")
    .replace(/\s*-->$/, "")
    .trim();
  if (!cleaned) return undefined;

  try {
    return JSON.parse(cleaned);
  } catch {
    try {
      const sanitized = cleaned.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ");
      return JSON.parse(sanitized);
    } catch {
      return undefined;
    }
  }
}

/**
 * Extracts an existing https://schema.org/Recipe JSON-LD object from raw `<script type="application/ld+json">`
 * text blocks (runtime-agnostic: used by both htmlparser2 in Node and HTMLRewriter in Cloudflare Workers).
 */
export function extractRecipeFromJsonLdBlocks(
  rawBlocks: Iterable<string>,
  sourceUrl?: string,
): SchemaOrgRecipe | undefined {
  for (const raw of rawBlocks) {
    const parsed = parseJsonLdBlock(raw);
    if (parsed === undefined) continue;

    const idMap = new Map<string, JsonObject>();
    indexIds(parsed, idMap);

    const candidates: JsonObject[] = [];
    findRecipeNodes(parsed, candidates);

    const usable = candidates.find(hasUsableRecipeFields) ?? candidates[0];
    if (!usable) continue;
    if (!hasUsableRecipeFields(usable)) continue;

    const resolved = resolveIdReferences(usable, idMap, new Set<string>(), {
      derefNodes: 0,
    }) as JsonObject;
    if (!hasUsableRecipeFields(resolved)) continue;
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

    if (typeof normalized.url === "string") {
      if (isSafeHttpUrl(normalized.url)) {
        normalized.url = normalized.url.trim();
      } else {
        delete normalized.url;
      }
    } else if (normalized.url !== undefined) {
      delete normalized.url;
    }

    if (normalized.url === undefined && sourceUrl !== undefined) {
      normalized.url = sourceUrl;
    }

    if (normalized.image !== undefined) {
      const safeImage = sanitizeImageValue(normalized.image);
      if (safeImage !== undefined) {
        normalized.image = safeImage as SchemaOrgRecipe["image"];
      } else {
        delete normalized.image;
      }
    }

    return normalized;
  }

  return undefined;
}
