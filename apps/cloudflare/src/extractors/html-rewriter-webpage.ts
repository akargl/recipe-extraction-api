import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import {
  AppError,
  assertValidHtmlResponse,
  buildMicrodataRecipe,
  extractRecipeFromJsonLdBlocks,
  fetchHtmlResponse,
  MAX_INPUT_CHARS,
  readBodyWithLimit,
  selectCanonicalWebUrl,
  type ExtractionResult,
  type FetchHtmlOptions,
  type RecipeSourceMetadata,
  type SchemaOrgRecipe,
} from "@recipe-extraction/core/edge";

export type ParsedWebpageResult =
  | {
      kind: "structured";
      result: ExtractionResult;
    }
  | {
      kind: "needs_llm";
      sourceUrl: string;
      text: string;
      metadata: RecipeSourceMetadata;
    };

export interface HtmlRewriterExtractorOptions {
  fetchOptions: FetchHtmlOptions;
  /** Optional factory override for unit testing outside workerd. */
  createRewriter?: () => HTMLRewriter;
}

const NOISE_REMOVE_SELECTOR = [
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

const BLOCK_TEXT_SELECTOR =
  "p, div, section, article, main, h1, h2, h3, h4, h5, h6, li, ul, ol, tr, blockquote, pre, hr, br, dt, dd";

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const TEXT_BUFFER_HARD_CAP = MAX_INPUT_CHARS + 2048;

interface ActiveItemProp {
  names: string[];
  tag: string;
  attrValue: string | undefined;
  nestedDepth: number;
  text: string;
}

// HTML names have at most 31 characters. Numeric references can have leading zeros.
const INCOMPLETE_REFERENCE = /&(?:[a-zA-Z0-9]{0,31}|#(?:[0-9]*|[xX][0-9a-fA-F]*))$/;

// Only the numeric value and radix matter for the next chunk. Keep consuming
// digits after overflow so the decoder emits exactly one replacement character.
function compactReference(reference: string): string {
  if (reference.length <= 10 || !reference.startsWith("&#")) return reference;
  const hex = reference[2] === "x" || reference[2] === "X";
  const radix = hex ? 16 : 10;
  const value = Number.parseInt(reference.slice(hex ? 3 : 2), radix);
  return (hex ? "&#x" : "&#") + Math.min(value, 0x110000).toString(radix);
}

// HTMLRewriter can split a reference across chunks. Carry only a possible
// unfinished reference, and always flush it before crossing a node boundary.
function decodeTextNodes(
  active: () => boolean,
  consume: (text: string) => void,
): (chunk: Text) => void {
  let pending = "";
  return (chunk) => {
    if (!active()) {
      pending = "";
      return;
    }
    const raw = pending + chunk.text;
    pending = chunk.lastInTextNode ? "" : (INCOMPLETE_REFERENCE.exec(raw)?.[0] ?? "");
    const complete = pending ? raw.slice(0, -pending.length) : raw;
    pending = compactReference(pending);
    if (complete) consume(decodeHTML(complete));
  };
}

function getDecodedAttribute(el: Element, name: string): string | null {
  const raw = el.getAttribute(name);
  return raw === null ? null : decodeHTMLAttribute(raw);
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanStructuredLines(raw: string): string {
  const lines = raw
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+/g, " ").trim())
    .filter((line) => line.length > 0);
  return lines.join("\n").slice(0, MAX_INPUT_CHARS).trim();
}

function createByteLimitedResponse(response: Response, maxBytes: number): Response {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new AppError(
        "FETCH_FAILED",
        `Response body exceeded maximum allowed size of ${maxBytes} bytes.`,
        502,
      );
    }
  }

  if (!response.body) {
    return response;
  }

  let total = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(
          new AppError(
            "FETCH_FAILED",
            `Response body exceeded maximum allowed size of ${maxBytes} bytes.`,
            502,
          ),
        );
        return;
      }
      controller.enqueue(chunk);
    },
  });

  const limitedStream = response.body.pipeThrough(limiter);
  return new Response(limitedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function readPreviewBytes(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    // Ignore preview read errors.
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(combined);
}

/**
 * Streaming HTML parser powered by Cloudflare Workers' native Rust `HTMLRewriter`.
 * Chains two streaming rewriters (zero full-document string buffering):
 * 1. Stage 1 extracts canonical links, metadata, JSON-LD, and Microdata while deleting scripts/noise in Rust.
 * 2. Stage 2 reads clean text from the noise-stripped stream (avoiding lol-html ancestor text leakage & FFI churn).
 */
export async function parseHtmlResponseWithRewriter(
  response: Response,
  finalUrl: string,
  options: { maxBytes: number; createRewriter?: () => HTMLRewriter },
): Promise<ParsedWebpageResult> {
  const limitedResponse = createByteLimitedResponse(response, options.maxBytes);
  const makeRewriter = options.createRewriter ?? (() => new HTMLRewriter());

  let baseHref: string | undefined;
  const canonicalCandidates: string[] = [];

  let ogTitle: string | undefined;
  let ogImage: string | undefined;
  let twitterImage: string | undefined;
  let metaAuthor: string | undefined;
  let articleAuthor: string | undefined;
  let titleText = "";
  let inTitle = false;
  let firstH1Text = "";
  let sawH1 = false;
  let inFirstH1 = false;

  let inJsonLdScript = false;
  let currentJsonLd = "";
  let earlyJsonLdRecipe: SchemaOrgRecipe | undefined;
  let headClosed = false;

  let foundRecipeMicrodata = false;
  let inRecipeMicrodata = false;
  let nestedMicrodataScopeDepth = 0;
  const activeProps: ActiveItemProp[] = [];
  const microdataProps = new Map<string, string[]>();

  let sawFirstMain = false;
  let inFirstMain = false;
  let stage2ScriptDepth = 0;
  const mainParts: string[] = [];
  let mainLen = 0;
  const bodyParts: string[] = [];
  let bodyLen = 0;

  const appendMain = (chunk: string) => {
    if (inFirstMain && mainLen < TEXT_BUFFER_HARD_CAP) {
      mainParts.push(chunk);
      mainLen += chunk.length;
    }
  };

  const appendBody = (chunk: string) => {
    if (bodyLen < TEXT_BUFFER_HARD_CAP) {
      bodyParts.push(chunk);
      bodyLen += chunk.length;
    }
  };

  const appendBodyMarker = (marker: string) => {
    if (earlyJsonLdRecipe !== undefined) return;
    appendMain(marker);
    appendBody(marker);
  };

  const recordMicrodataProp = (propName: string, value: string, nestedDepth: number) => {
    const cleaned = normalizeWhitespace(value);
    if (!cleaned) return;
    // Prevent nested itemscope (e.g. Person author's `name`) from overwriting top-level Recipe `name`.
    if (propName === "name" && nestedDepth > 0) {
      return;
    }
    let list = microdataProps.get(propName);
    if (!list) {
      list = [];
      microdataProps.set(propName, list);
    }
    list.push(cleaned);
  };

  // Stage 1: Extract structured data & strip all noise/scripts natively in Rust.
  const stage1 = makeRewriter()
    .on("head", {
      element(el) {
        el.onEndTag(() => {
          headClosed = true;
        });
      },
    })
    .on("body", {
      element() {
        headClosed = true;
      },
    })
    .on("head base[href]", {
      element(el) {
        if (baseHref === undefined) {
          const href = getDecodedAttribute(el, "href")?.trim();
          if (href) baseHref = href;
        }
      },
    })
    .on("head link[rel][href]", {
      element(el) {
        const rel = getDecodedAttribute(el, "rel") ?? "";
        const tokens = rel
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        if (!tokens.includes("canonical")) return;
        const href = getDecodedAttribute(el, "href")?.trim();
        if (href) canonicalCandidates.push(href);
      },
    })
    .on("meta", {
      element(el) {
        const property = getDecodedAttribute(el, "property")?.trim().toLowerCase();
        const name = getDecodedAttribute(el, "name")?.trim().toLowerCase();
        const content = getDecodedAttribute(el, "content")?.trim().slice(0, 2048);
        if (!content) return;
        if (property === "og:title" && ogTitle === undefined) ogTitle = content;
        else if (property === "og:image" && ogImage === undefined) ogImage = content;
        else if (name === "twitter:image" && twitterImage === undefined) twitterImage = content;
        else if (name === "author" && metaAuthor === undefined) metaAuthor = content;
        else if (property === "article:author" && articleAuthor === undefined) articleAuthor = content;
      },
    })
    .on("head title", {
      element(el) {
        inTitle = true;
        el.onEndTag(() => {
          inTitle = false;
        });
      },
      text: decodeTextNodes(
        () => inTitle && titleText.length < 512,
        (text) => { titleText += text; },
      ),
    })
    .on("h1", {
      element(el) {
        if (!sawH1) {
          sawH1 = true;
          inFirstH1 = true;
          el.onEndTag(() => {
            inFirstH1 = false;
          });
        }
      },
      text: decodeTextNodes(
        () => inFirstH1 && firstH1Text.length < 512,
        (text) => { firstH1Text += text; },
      ),
    })
    .on("script", {
      element(el) {
        const type = (getDecodedAttribute(el, "type") ?? "").toLowerCase();
        if (type.includes("ld+json")) {
          if (earlyJsonLdRecipe !== undefined) {
            el.remove();
            return;
          }
          inJsonLdScript = true;
          currentJsonLd = "";
          el.onEndTag(() => {
            const block = currentJsonLd;
            currentJsonLd = "";
            inJsonLdScript = false;
            if (earlyJsonLdRecipe === undefined) {
              earlyJsonLdRecipe = extractRecipeFromJsonLdBlocks([block]);
            }
          });
        } else {
          // Remove all non-JSON-LD <script> tags natively in Rust so Stage 2 never sees them.
          el.remove();
        }
      },
      text(chunk) {
        if (inJsonLdScript && currentJsonLd.length < 262_144) {
          // Script text is raw JSON, not HTML text: preserve entity-like strings.
          currentJsonLd += chunk.text;
        }
      },
    })
    .on('[itemscope][itemtype*="schema.org/Recipe"], [itemscope][itemtype*="schema.org/recipe"]', {
      element(el) {
        if (earlyJsonLdRecipe !== undefined) return;
        const tag = el.tagName.toLowerCase();
        if (!foundRecipeMicrodata && !VOID_HTML_TAGS.has(tag)) {
          foundRecipeMicrodata = true;
          inRecipeMicrodata = true;
          el.onEndTag(() => {
            inRecipeMicrodata = false;
          });
        }
      },
      text: decodeTextNodes(
        () =>
          earlyJsonLdRecipe === undefined &&
          inRecipeMicrodata &&
          activeProps.some((prop) => prop.text.length < 4096),
        (text) => {
          for (const prop of activeProps) {
            if (prop.text.length < 4096) {
              prop.text += text;
            }
          }
        },
      ),
    })
    .on("[itemscope]", {
      element(el) {
        if (earlyJsonLdRecipe !== undefined || !inRecipeMicrodata) return;
        const tag = el.tagName.toLowerCase();
        if (VOID_HTML_TAGS.has(tag)) return;
        const itemType = (getDecodedAttribute(el, "itemtype") ?? "").toLowerCase();
        if (itemType.includes("schema.org/recipe")) return;
        nestedMicrodataScopeDepth += 1;
        el.onEndTag(() => {
          nestedMicrodataScopeDepth = Math.max(0, nestedMicrodataScopeDepth - 1);
        });
      },
    })
    .on("[itemprop]", {
      element(el) {
        if (earlyJsonLdRecipe !== undefined || !inRecipeMicrodata) return;
        const rawProp = getDecodedAttribute(el, "itemprop") ?? "";
        const names = rawProp
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (names.length === 0) return;

        const tag = el.tagName.toLowerCase();
        let attrValue: string | undefined;
        if (tag === "meta") attrValue = getDecodedAttribute(el, "content") ?? "";
        else if (tag === "time") attrValue = getDecodedAttribute(el, "datetime") ?? undefined;
        else if (tag === "img") attrValue = getDecodedAttribute(el, "src") ?? "";
        else if (tag === "a" || tag === "link") attrValue = getDecodedAttribute(el, "href") ?? undefined;
        else if (tag === "data") attrValue = getDecodedAttribute(el, "value") ?? undefined;

        const entry: ActiveItemProp = {
          names,
          tag,
          attrValue,
          nestedDepth: nestedMicrodataScopeDepth,
          text: "",
        };

        if (VOID_HTML_TAGS.has(tag)) {
          for (const propName of names) {
            recordMicrodataProp(propName, attrValue ?? "", entry.nestedDepth);
          }
          return;
        }

        activeProps.push(entry);
        el.onEndTag(() => {
          const idx = activeProps.lastIndexOf(entry);
          if (idx !== -1) activeProps.splice(idx, 1);
          const resolved =
            entry.attrValue !== undefined && entry.attrValue.trim().length > 0
              ? entry.attrValue
              : entry.text;
          for (const propName of entry.names) {
            recordMicrodataProp(propName, resolved, entry.nestedDepth);
          }
        });
      },
    })
    .on(NOISE_REMOVE_SELECTOR, {
      element(el) {
        el.remove();
      },
    });

  // Stage 2: Extract readable body text from the already-cleaned stream (noise & non-JSON-LD scripts already gone).
  // Short-circuits completely once a valid JSON-LD recipe has already been parsed in Stage 1.
  const stage2 = makeRewriter()
    .on("script", {
      element(el) {
        if (earlyJsonLdRecipe !== undefined) return;
        stage2ScriptDepth += 1;
        el.onEndTag(() => {
          stage2ScriptDepth = Math.max(0, stage2ScriptDepth - 1);
        });
      },
    })
    .on("main, article", {
      element(el) {
        if (earlyJsonLdRecipe !== undefined || sawFirstMain) return;
        const tag = el.tagName.toLowerCase();
        if (VOID_HTML_TAGS.has(tag)) return;
        sawFirstMain = true;
        inFirstMain = true;
        el.onEndTag(() => {
          inFirstMain = false;
        });
      },
    })
    .on(BLOCK_TEXT_SELECTOR, {
      element(el) {
        if (earlyJsonLdRecipe !== undefined || stage2ScriptDepth > 0) return;
        const tag = el.tagName.toLowerCase();
        appendBodyMarker(tag === "li" ? "\n- " : "\n");
        if (!VOID_HTML_TAGS.has(tag)) {
          el.onEndTag(() => {
            appendBodyMarker("\n");
          });
        }
      },
    })
    .on("body", {
      text: decodeTextNodes(
        () =>
          earlyJsonLdRecipe === undefined &&
          stage2ScriptDepth === 0 &&
          (bodyLen < TEXT_BUFFER_HARD_CAP || (inFirstMain && mainLen < TEXT_BUFFER_HARD_CAP)),
        (text) => {
          appendMain(text);
          appendBody(text);
        },
      ),
    });

  // Stream Stage 1 -> Stage 2 and drain output without holding full HTML in memory.
  // Once <head> has closed (so <base> and <link rel="canonical"> have been seen) and a valid
  // JSON-LD Recipe has been extracted, cancel the stream immediately to skip parsing/downloading
  // the rest of the page body.
  const cleanedStream = stage1.transform(limitedResponse);
  const transformed = stage2.transform(cleanedStream);
  if (transformed.body) {
    const reader = transformed.body.getReader();
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
        if (headClosed && earlyJsonLdRecipe !== undefined) {
          await reader.cancel();
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    await transformed.arrayBuffer();
  }

  const sourceUrl = selectCanonicalWebUrl(finalUrl, baseHref, canonicalCandidates);

  // 1. JSON-LD takes highest precedence (zero LLM call!).
  if (earlyJsonLdRecipe !== undefined) {
    const jsonLdRecipe =
      earlyJsonLdRecipe.url !== undefined
        ? earlyJsonLdRecipe
        : { ...earlyJsonLdRecipe, url: sourceUrl };
    return {
      kind: "structured",
      result: {
        recipe: jsonLdRecipe,
        method: "json-ld",
        sourceUrl,
      },
    };
  }

  const cleanH1 = normalizeWhitespace(firstH1Text) || undefined;
  const cleanTitle = normalizeWhitespace(titleText) || undefined;

  // 2. HTML Microdata fallback (zero LLM call!).
  if (foundRecipeMicrodata) {
    const microdataRecipe = buildMicrodataRecipe(
      microdataProps,
      cleanH1 ?? cleanTitle,
      sourceUrl,
    );
    if (microdataRecipe) {
      return {
        kind: "structured",
        result: {
          recipe: microdataRecipe,
          method: "microdata",
          sourceUrl,
        },
      };
    }
  }

  // 3. Readable text fallback for LLM extraction in the next Workflow step.
  const cleanedMain = cleanStructuredLines(mainParts.join(""));
  const text = cleanedMain.length >= 200 ? cleanedMain : cleanStructuredLines(bodyParts.join(""));

  if (text.length < 30) {
    throw new AppError(
      "NO_RECIPE_FOUND",
      "No readable text or recipe schema was found on the target webpage.",
      422,
    );
  }

  const title = ogTitle || cleanH1 || cleanTitle;
  const image = ogImage || twitterImage;
  const author = metaAuthor || articleAuthor;

  const metadata: RecipeSourceMetadata = { url: sourceUrl };
  if (title !== undefined) metadata.title = title;
  if (image !== undefined) metadata.image = image;
  if (author !== undefined) metadata.author = author;

  return {
    kind: "needs_llm",
    sourceUrl,
    text,
    metadata,
  };
}

/**
 * Fetches a webpage and extracts structured Schema.org recipe data or cleaned readable text
 * using Cloudflare Workers' streaming `HTMLRewriter`.
 */
export async function fetchAndParseWebpageEdge(
  url: URL,
  options: HtmlRewriterExtractorOptions & { signal?: AbortSignal },
): Promise<ParsedWebpageResult> {
  const fetchOpts: FetchHtmlOptions = {
    ...options.fetchOptions,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  const { response, finalUrl } = await fetchHtmlResponse(url, fetchOpts);

  if (!response.ok) {
    const preview = await readPreviewBytes(response, 4096);
    assertValidHtmlResponse(response, finalUrl, preview);
  }

  let contentType: string;
  try {
    contentType = assertValidHtmlResponse(response, finalUrl, "");
  } catch (err) {
    await response.body?.cancel().catch(() => {});
    throw err;
  }

  if (contentType.includes("text/plain")) {
    const rawText = (await readBodyWithLimit(response, fetchOpts.maxBytes)).trim();
    const sourceUrl = selectCanonicalWebUrl(finalUrl, undefined, []);
    if (rawText.length < 30) {
      throw new AppError(
        "NO_RECIPE_FOUND",
        "No readable text or recipe schema was found on the target webpage.",
        422,
      );
    }
    return {
      kind: "needs_llm",
      sourceUrl,
      text: rawText.slice(0, MAX_INPUT_CHARS),
      metadata: { url: sourceUrl },
    };
  }

  return parseHtmlResponseWithRewriter(response, finalUrl, {
    maxBytes: fetchOpts.maxBytes,
    ...(options.createRewriter !== undefined ? { createRewriter: options.createRewriter } : {}),
  });
}
