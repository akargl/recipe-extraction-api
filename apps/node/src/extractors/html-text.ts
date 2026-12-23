import { isTag, isText, type ChildNode, type Document, type Element, type ParentNode } from "domhandler";
import { DomUtils } from "htmlparser2";
import type { RecipeSourceMetadata } from "@recipe-extraction/core";
import { asDocument, fallbackTitle } from "./html-document.js";

export interface ExtractedHtmlDocument {
  text: string;
  metadata: RecipeSourceMetadata;
}

const NOISE_TAGS = new Set([
  "title", "script", "style", "noscript", "template", "svg", "canvas", "iframe",
  "nav", "footer", "aside", "form", "button",
]);
const NOISE_ROLES = new Set(["navigation", "banner", "contentinfo"]);
const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "main", "h1", "h2", "h3", "h4", "h5", "h6",
  "li", "ul", "ol", "tr", "blockquote", "pre", "hr", "br", "dt", "dd",
]);

function isNoise(el: Element): boolean {
  return (
    NOISE_TAGS.has(el.name) ||
    NOISE_ROLES.has(el.attribs.role ?? "") ||
    el.attribs["aria-hidden"] === "true"
  );
}

function isVisibleMain(el: Element): boolean {
  if (el.name !== "main" && el.name !== "article") return false;
  for (let node: ParentNode | null = el; node; node = node.parent) {
    if (isTag(node) && isNoise(node)) return false;
  }
  return true;
}

function extractReadableText(root: Document | Element): string {
  const lines: string[] = [];
  let buffer = "";
  const flush = () => {
    const cleaned = buffer.replace(/\s+/g, " ").trim();
    if (cleaned) lines.push(cleaned);
    buffer = "";
  };

  // A null marker ends a block. Use a stack so deeply nested pages don't exhaust the call stack.
  const pending: (ChildNode | null)[] = root.children.toReversed();
  while (pending.length) {
    const node = pending.pop();
    if (!node) {
      flush();
    } else if (isText(node)) {
      buffer += node.data;
    } else if (isTag(node) && !isNoise(node)) {
      if (BLOCK_TAGS.has(node.name)) {
        flush();
        pending.push(null);
        if (node.name === "li") buffer = "- ";
      }
      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push(node.children[i]!);
      }
    }
  }
  flush();
  return lines.join("\n").trim();
}

/** Extract clean, line-structured text and page metadata for LLM extraction. */
export function extractHtmlText(html: string | Document, url?: string): ExtractedHtmlDocument {
  const doc = asDocument(html);
  const metas = DomUtils.findAll((el) => el.name === "meta", doc);
  const content = (key: "property" | "name", value: string) =>
    metas.find((el) => el.attribs[key] === value)?.attribs.content?.trim();

  const title = content("property", "og:title") || fallbackTitle(doc);
  const image = content("property", "og:image") || content("name", "twitter:image");
  const author = content("name", "author") || content("property", "article:author");

  const main = DomUtils.findOne(isVisibleMain, doc);
  let text = main ? extractReadableText(main) : "";
  if (text.length < 200) {
    const body = DomUtils.findOne((el) => el.name === "body", doc);
    text = extractReadableText(body ?? doc);
  }

  const metadata: RecipeSourceMetadata = {};
  if (url !== undefined) metadata.url = url;
  if (title) metadata.title = title;
  if (image) metadata.image = image;
  if (author) metadata.author = author;

  return { text, metadata };
}
