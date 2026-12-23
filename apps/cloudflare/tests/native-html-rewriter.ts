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
  },
};

export const readableText = {
  async test() {
    const html = '<html><head><title>Pea &amp; mint soup</title></head><body><main>' +
      '<p>Add &frac12; cup peas &amp; stir gently with the mint until soft.</p></main></body></html>';
    const parsed = await parseHtmlResponseWithRewriter(htmlResponse([html]), pageUrl, { maxBytes: 100_000 });
    if (parsed.kind !== "needs_llm" ||
        parsed.metadata.title !== "Pea & mint soup" ||
        !parsed.text.includes("Add ½ cup peas & stir gently")) {
      throw new Error(`Unexpected fallback: ${JSON.stringify(parsed)}`);
    }
  },
};
