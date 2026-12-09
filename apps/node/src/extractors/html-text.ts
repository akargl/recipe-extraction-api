import * as cheerio from "cheerio";
import type { RecipeSourceMetadata } from "@recipe-extraction/core";

export interface ExtractedHtmlDocument {
  text: string;
  metadata: RecipeSourceMetadata;
}

const NOISE_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "nav",
  "footer",
  "aside",
  "form",
  "button",
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[aria-hidden="true"]',
].join(", ");

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "ul",
  "ol",
  "tr",
  "blockquote",
  "pre",
  "hr",
  "br",
  "dt",
  "dd",
]);

function extractReadableText($: cheerio.CheerioAPI, root: cheerio.Cheerio<any>): string {
  const lines: string[] = [];
  let buffer = "";

  const flush = () => {
    const cleaned = buffer.replace(/\s+/g, " ").trim();
    if (cleaned.length > 0) {
      lines.push(cleaned);
    }
    buffer = "";
  };

  const walk = (nodes: cheerio.Cheerio<any>) => {
    nodes.each((_, node) => {
      if (node.type === "text") {
        buffer += node.data;
        return;
      }
      if (node.type !== "tag") return;

      const tag = node.tagName.toLowerCase();
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) flush();
      if (tag === "li") {
        buffer = "- ";
      }
      walk($(node).contents());
      if (isBlock) flush();
    });
  };

  walk(root.contents());
  flush();

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Extracts clean, line-structured text and page metadata from arbitrary HTML for LLM extraction.
 */
export function extractHtmlText(html: string, url?: string): ExtractedHtmlDocument {
  const $ = cheerio.load(html);

  const title =
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("h1").first().text().replace(/\s+/g, " ").trim() ||
    $("title").first().text().replace(/\s+/g, " ").trim() ||
    undefined;

  const image =
    $('meta[property="og:image"]').attr("content")?.trim() ||
    $('meta[name="twitter:image"]').attr("content")?.trim() ||
    undefined;

  const author =
    $('meta[name="author"]').attr("content")?.trim() ||
    $('meta[property="article:author"]').attr("content")?.trim() ||
    undefined;

  $(NOISE_SELECTORS).remove();

  const mainCandidate = $("main, article").first();
  let text = mainCandidate.length > 0 ? extractReadableText($, mainCandidate) : "";

  if (text.length < 200) {
    const body = $("body");
    text = body.length > 0 ? extractReadableText($, body) : extractReadableText($, $.root());
  }

  const metadata: RecipeSourceMetadata = {};
  if (url !== undefined) metadata.url = url;
  if (title !== undefined) metadata.title = title;
  if (image !== undefined) metadata.image = image;
  if (author !== undefined) metadata.author = author;

  return { text, metadata };
}
