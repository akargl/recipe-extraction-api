import { AppError, MAX_INPUT_CHARS } from "@recipe-extraction/core/edge";
import { describe, expect, it } from "vitest";
import {
  fetchAndParseWebpageEdge,
  parseHtmlResponseWithRewriter,
} from "../src/extractors/html-rewriter-webpage.js";
import { createFakeHTMLRewriter } from "./helpers/fake-html-rewriter.js";

function htmlResponse(html: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...headers,
    },
  });
}

describe("Cloudflare HTMLRewriter streaming webpage extractor", () => {
  it("extracts JSON-LD recipe and resolves same-site canonical URL without needing LLM", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <base href="https://recipes.example.com/posts/" />
          <link rel="canonical" href="best-banana-bread/?utm_source=ig" />
          <script>window.__HUGE_TRACKER__ = { noise: true };</script>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@graph": [
                { "@type": "Person", "@id": "#chef", "name": "Chef Ada" },
                {
                  "@type": "Recipe",
                  "name": "Banana Bread",
                  "author": { "@id": "#chef" },
                  "recipeIngredient": ["3 ripe bananas", "200g flour"],
                  "recipeInstructions": [{ "@type": "HowToStep", "text": "Mash and bake." }]
                }
              ]
            }
          </script>
        </head>
        <body><nav>Navigation noise</nav><main><p>Blog story</p></main></body>
      </html>`;

    const parsed = await parseHtmlResponseWithRewriter(
      htmlResponse(html),
      "https://recipes.example.com/posts/best-banana-bread?fbclid=xyz",
      { maxBytes: 1_000_000, createRewriter: createFakeHTMLRewriter },
    );

    expect(parsed.kind).toBe("structured");
    if (parsed.kind !== "structured") throw new Error("expected structured");
    expect(parsed.result.method).toBe("json-ld");
    expect(parsed.result.sourceUrl).toBe("https://recipes.example.com/posts/best-banana-bread/");
    expect(parsed.result.recipe.name).toBe("Banana Bread");
    expect(parsed.result.recipe.author).toEqual({
      "@type": "Person",
      "@id": "#chef",
      name: "Chef Ada",
    });
  });

  it("extracts HTML Microdata while preserving top-level Recipe name over nested author itemscope", async () => {
    const html = `<html>
      <body>
        <article itemscope itemtype="https://schema.org/Recipe">
          <h1 itemprop="name">Garlic Pasta</h1>
          <div itemprop="author" itemscope itemtype="https://schema.org/Person">
            <span itemprop="name">Chef Marco</span>
          </div>
          <meta itemprop="prepTime" content="PT10M" />
          <img itemprop="image" src="https://example.com/pasta.jpg" />
          <ul>
            <li itemprop="recipeIngredient">250g spaghetti</li>
            <li itemprop="recipeIngredient">4 cloves garlic</li>
          </ul>
          <p itemprop="recipeInstructions">Boil pasta and toss with garlic olive oil.</p>
        </article>
      </body>
    </html>`;

    const parsed = await parseHtmlResponseWithRewriter(
      htmlResponse(html),
      "https://example.com/garlic-pasta",
      { maxBytes: 1_000_000, createRewriter: createFakeHTMLRewriter },
    );

    expect(parsed.kind).toBe("structured");
    if (parsed.kind !== "structured") throw new Error("expected structured");
    expect(parsed.result.method).toBe("microdata");
    expect(parsed.result.recipe.name).toBe("Garlic Pasta");
    expect(parsed.result.recipe.author).toEqual({ "@type": "Person", name: "Chef Marco" });
    expect(parsed.result.recipe.prepTime).toBe("PT10M");
    expect(parsed.result.recipe.image).toBe("https://example.com/pasta.jpg");
    expect(parsed.result.recipe.recipeIngredient).toEqual(["250g spaghetti", "4 cloves garlic"]);
  });

  it("falls back to noise-stripped readable text and page metadata when no structured schema exists", async () => {
    const html = `<html>
      <head>
        <title>Fallback Title</title>
        <meta property="og:title" content="Cozy Tomato Soup" />
        <meta property="og:image" content="https://example.com/soup.jpg" />
        <meta name="author" content="Nora" />
        <style>.banner { color: red; }</style>
      </head>
      <body>
        <nav>Home Recipes About</nav>
        <main>
          <h1>Cozy Tomato Soup</h1>
          <p>A comforting weeknight tomato soup with roasted garlic and basil leaves for everyone to enjoy.</p>
          <ul>
            <li>1kg ripe plum tomatoes, halved</li>
            <li>1 onion, diced</li>
            <li>4 cloves garlic</li>
            <li>500ml vegetable broth</li>
          </ul>
          <p>Roast the tomatoes and garlic at 200C for 30 minutes, then blend smoothly with hot broth and fresh basil.</p>
        </main>
        <aside>Subscribe to newsletter!</aside>
        <footer>Copyright 2026</footer>
        <script>console.log("should not appear in text");</script>
      </body>
    </html>`;

    const parsed = await parseHtmlResponseWithRewriter(
      htmlResponse(html),
      "https://example.com/tomato-soup",
      { maxBytes: 1_000_000, createRewriter: createFakeHTMLRewriter },
    );

    expect(parsed.kind).toBe("needs_llm");
    if (parsed.kind !== "needs_llm") throw new Error("expected needs_llm");
    expect(parsed.metadata).toEqual({
      url: "https://example.com/tomato-soup",
      title: "Cozy Tomato Soup",
      image: "https://example.com/soup.jpg",
      author: "Nora",
    });
    expect(parsed.text).toContain("1kg ripe plum tomatoes");
    expect(parsed.text).toContain("Roast the tomatoes");
    expect(parsed.text).not.toContain("Home Recipes About");
    expect(parsed.text).not.toContain("Subscribe to newsletter");
    expect(parsed.text).not.toContain("Copyright 2026");
    expect(parsed.text).not.toContain("should not appear");
  });

  it("caps extracted readable text at MAX_INPUT_CHARS and enforces streaming maxBytes limit", async () => {
    const hugeParagraph = "Stir the sauce gently until thickened. ".repeat(3000);
    const hugeHtml = `<html><body><main><p>${hugeParagraph}</p></main></body></html>`;

    const parsed = await parseHtmlResponseWithRewriter(
      htmlResponse(hugeHtml),
      "https://example.com/huge",
      { maxBytes: 500_000, createRewriter: createFakeHTMLRewriter },
    );
    expect(parsed.kind).toBe("needs_llm");
    if (parsed.kind === "needs_llm") {
      expect(parsed.text.length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    }

    await expect(
      parseHtmlResponseWithRewriter(htmlResponse(hugeHtml), "https://example.com/huge", {
        maxBytes: 1024,
        createRewriter: createFakeHTMLRewriter,
      }),
    ).rejects.toMatchObject({ code: "FETCH_FAILED" });
  });

  it("detects Cloudflare bot challenges without running HTMLRewriter and supports text/plain", async () => {
    await expect(
      fetchAndParseWebpageEdge(new URL("https://blocked.example.com/recipe"), {
        fetchOptions: {
          timeoutMs: 5000,
          maxBytes: 100_000,
          fetchImpl: async () =>
            new Response("<html><title>Just a moment...</title></html>", {
              status: 403,
              headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
            }),
        },
        createRewriter: createFakeHTMLRewriter,
      }),
    ).rejects.toMatchObject({ code: "FETCH_BLOCKED" });

    const plain = await fetchAndParseWebpageEdge(new URL("https://plain.example.com/recipe.txt"), {
      fetchOptions: {
        timeoutMs: 5000,
        maxBytes: 100_000,
        fetchImpl: async () =>
          new Response("200g flour, 2 eggs, 250ml milk. Whisk and fry in butter.", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
      },
      createRewriter: createFakeHTMLRewriter,
    });
    expect(plain.kind).toBe("needs_llm");
    if (plain.kind === "needs_llm") {
      expect(plain.text).toContain("200g flour");
    }

    await expect(
      fetchAndParseWebpageEdge(new URL("https://empty.example.com/blank"), {
        fetchOptions: {
          timeoutMs: 5000,
          maxBytes: 100_000,
          fetchImpl: async () => htmlResponse("<html><body><nav>Menu</nav></body></html>"),
        },
        createRewriter: createFakeHTMLRewriter,
      }),
    ).rejects.toBeInstanceOf(AppError);
  });
});
