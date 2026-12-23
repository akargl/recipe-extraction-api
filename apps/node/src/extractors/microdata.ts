import { isTag, type Document, type Element } from "domhandler";
import { DomUtils } from "htmlparser2";
import { buildMicrodataRecipe, type SchemaOrgRecipe } from "@recipe-extraction/core";
import { asDocument, fallbackTitle } from "./html-document.js";

function readPropValue(el: Element): string {
  const { name, attribs } = el;
  if (name === "meta") return attribs.content ?? "";
  if (name === "time") return attribs.datetime ?? DomUtils.textContent(el);
  if (name === "img") return attribs.src ?? "";
  if (name === "a" || name === "link") return attribs.href ?? DomUtils.textContent(el);
  if (name === "data") return attribs.value ?? DomUtils.textContent(el);
  return DomUtils.textContent(el).replace(/\s+/g, " ");
}

function inNestedScope(el: Element, root: Element): boolean {
  for (let parent = el.parent; parent && parent !== root; parent = parent.parent) {
    if (isTag(parent) && parent.attribs.itemscope !== undefined) return true;
  }
  return false;
}

/** Fallback for older recipe sites that expose schema.org/Recipe via HTML Microdata. */
export function extractRecipeMicrodata(
  html: string | Document,
  sourceUrl?: string,
): SchemaOrgRecipe | undefined {
  const doc = asDocument(html);
  const root = DomUtils.findOne(
    (el) => el.attribs.itemscope !== undefined && !!el.attribs.itemtype?.includes("schema.org/Recipe"),
    doc,
  );
  if (!root) return undefined;

  const props = new Map<string, string[]>();
  const elements = DomUtils.findAll((el) => !!el.attribs.itemprop, root.children);
  for (const el of elements) {
    const value = readPropValue(el).trim();
    if (!value) continue;
    for (const key of el.attribs.itemprop!.split(/\s+/)) {
      // A nested Person's name belongs to the author, not the recipe.
      if (!key || (key === "name" && inNestedScope(el, root))) continue;
      const values = props.get(key);
      if (values) values.push(value);
      else props.set(key, [value]);
    }
  }

  return buildMicrodataRecipe(props, fallbackTitle(doc), sourceUrl);
}
