import type { Document } from "domhandler";
import { DomUtils, parseDocument } from "htmlparser2";

// Standalone helpers accept raw HTML. The pipeline passes the same DOM to each stage.
export function asDocument(html: string | Document): Document {
  return typeof html === "string" ? parseDocument(html) : html;
}

export function fallbackTitle(doc: Document): string | undefined {
  for (const tag of ["h1", "title"]) {
    const element = DomUtils.findOne((el) => el.name === tag, doc);
    if (!element) continue;
    const value = DomUtils.textContent(element).replace(/\s+/g, " ").trim();
    if (value) return value;
  }
  return undefined;
}
