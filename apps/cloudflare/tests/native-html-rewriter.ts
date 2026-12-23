import {
  jsonLdExpected,
  jsonLdHtml,
  microdataExpected,
  microdataHtml,
  pageUrl,
} from "../../../tests/fixtures/html-entities.js";
import { parseHtmlResponseWithRewriter } from "../src/extractors/html-rewriter-webpage.js";

function htmlResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i === chunks.length) controller.close();
      else controller.enqueue(encoder.encode(chunks[i++]!));
    },
  }), { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function assertRecipe(chunks: string[], method: string, expected: object & { url: string }) {
  const parsed = await parseHtmlResponseWithRewriter(htmlResponse(chunks), pageUrl, { maxBytes: 100_000 });
  if (parsed.kind !== "structured" || parsed.result.method !== method ||
      parsed.result.sourceUrl !== expected.url) {
    throw new Error(`Unexpected extraction result: ${JSON.stringify(parsed)}`);
  }
  // Compare keys independent of property insertion order.
  for (const [key, value] of Object.entries(expected)) {
    if (JSON.stringify(Reflect.get(parsed.result.recipe, key)) !== JSON.stringify(value)) {
      throw new Error(`Expected ${key}: ${JSON.stringify(value)}, got ${JSON.stringify(Reflect.get(parsed.result.recipe, key))}`);
    }
  }
}

export const microdata = {
  async test() {
    await assertRecipe([microdataHtml], "microdata", microdataExpected);
    // Exercise every split point in named, numeric and double-escaped references.
    await assertRecipe([...microdataHtml], "microdata", microdataExpected);
  },
};

export const rawJsonLd = {
  async test() {
    await assertRecipe([jsonLdHtml], "json-ld", jsonLdExpected);
    await assertRecipe([...jsonLdHtml], "json-ld", jsonLdExpected);
  },
};

export const readableText = {
  async test() {
    const html = '<html><head><title>Pea &amp; mint soup</title></head><body><main>' +
      '<p>Add &frac12; cup peas &amp; stir gently with the mint until soft.</p></main></body></html>';
    const parsed = await parseHtmlResponseWithRewriter(htmlResponse([...html]), pageUrl, { maxBytes: 100_000 });
    if (parsed.kind !== "needs_llm" ||
        parsed.metadata.title !== "Pea & mint soup" ||
        !parsed.text.includes("Add ½ cup peas & stir gently")) {
      throw new Error(`Unexpected fallback: ${JSON.stringify(parsed)}`);
    }
  },
};

export const longReferences = {
  async test() {
    const zeros = Array<string>(100).fill("0".repeat(100));
    const overflow = Array<string>(100).fill("9".repeat(100));
    const chunks = [
      '<html><head><base href="/soup&amp;mint/"><link rel="canonical" href="recipe">',
      '<meta name="author" content="Pea &amp; Co"><meta property="og:image" content="a&amp;b">',
      '</head><body><h1>Pea &am', 'p; mint</h1><p>Add &#', ...zeros, '189; cup peas and &#X',
      ...zeros, 'B', 'C; cup mint. Ignore &#', ...overflow, '; and &#x', ...overflow, 'a;.</p></body></html>',
    ];
    const parsed = await parseHtmlResponseWithRewriter(htmlResponse(chunks), pageUrl, { maxBytes: 100_000 });
    if (parsed.kind !== "needs_llm" ||
        parsed.sourceUrl !== "https://example.com/soup&mint/recipe" ||
        parsed.metadata.title !== "Pea & mint" ||
        parsed.metadata.author !== "Pea & Co" ||
        parsed.metadata.image !== "a&b" ||
        !parsed.text.includes("Add ½ cup peas and ¼ cup mint. Ignore � and �.")) {
      throw new Error(`Unexpected long reference result: ${JSON.stringify(parsed)}`);
    }
  },
};
