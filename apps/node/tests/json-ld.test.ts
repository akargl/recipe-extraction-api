import { describe, expect, it } from "vitest";
import { extractHtmlText } from "../src/extractors/html-text.js";
import { extractRecipeJsonLd } from "../src/extractors/json-ld.js";
import { extractRecipeMicrodata } from "../src/extractors/microdata.js";

describe("extractRecipeJsonLd", () => {
  it("preserves raw JSON-LD script text and accepts MIME parameters", () => {
    const html = `<script type="APPLICATION/LD+JSON; charset=utf-8">
      {"@type":"Recipe","name":"Salt &amp; Pepper","recipeIngredient":["1 < 2"]}
    </script>`;
    expect(extractRecipeJsonLd(html)).toMatchObject({
      name: "Salt &amp; Pepper",
      recipeIngredient: ["1 < 2"],
    });
  });

  it("extracts a top-level Recipe JSON-LD untouched while normalizing @context", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "http://schema.org/",
            "@type": "Recipe",
            "name": "Simple Pancakes",
            "recipeYield": "4 servings",
            "recipeIngredient": ["200 g flour", "300 ml milk", "2 eggs"],
            "recipeInstructions": [
              { "@type": "HowToStep", "text": "Whisk everything together." },
              { "@type": "HowToStep", "text": "Cook in a buttered pan." }
            ]
          }
        </script>
      </head><body></body></html>
    `;

    const recipe = extractRecipeJsonLd(html, "https://example.com/pancakes");
    expect(recipe).toBeDefined();
    expect(recipe?.["@context"]).toBe("https://schema.org");
    expect(recipe?.["@type"]).toBe("Recipe");
    expect(recipe?.name).toBe("Simple Pancakes");
    expect(recipe?.url).toBe("https://example.com/pancakes");
    expect(recipe?.recipeIngredient).toEqual(["200 g flour", "300 ml milk", "2 eggs"]);
  });

  it("extracts a Recipe nested inside @graph and resolves @id references", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "Person", "@id": "https://example.com/#author", "name": "Chef Ada" },
              {
                "@type": ["Recipe", "CreativeWork"],
                "name": "Garlic Pasta",
                "author": { "@id": "https://example.com/#author" },
                "recipeIngredient": ["200g spaghetti", "3 cloves garlic"],
                "recipeInstructions": "Boil pasta and toss with sautéed garlic."
              }
            ]
          }
        </script>
      </head></html>
    `;

    const recipe = extractRecipeJsonLd(html);
    expect(recipe).toBeDefined();
    expect(recipe?.["@context"]).toBe("https://schema.org");
    expect(recipe?.["@type"]).toBe("Recipe");
    expect(recipe?.author).toEqual({
      "@type": "Person",
      "@id": "https://example.com/#author",
      name: "Chef Ada",
    });
  });

  it("skips malformed JSON-LD blocks and extracts later valid ones", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{ invalid json </script>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Tomato Soup",
            "recipeIngredient": ["500g tomatoes"],
            "recipeInstructions": [{ "@type": "HowToStep", "text": "Simmer and blend." }]
          }
        </script>
      </head></html>
    `;

    const recipe = extractRecipeJsonLd(html);
    expect(recipe?.name).toBe("Tomato Soup");
  });

  it("returns undefined when no Recipe schema exists", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          { "@context": "https://schema.org", "@type": "Article", "headline": "Hello" }
        </script>
      </head></html>
    `;
    expect(extractRecipeJsonLd(html)).toBeUndefined();
  });
});

describe("extractRecipeMicrodata", () => {
  it("extracts schema.org/Recipe from HTML Microdata", () => {
    const html = `
      <article itemscope itemtype="https://schema.org/Recipe">
        <h1 itemprop="name">Quick Salad</h1>
        <time itemprop="prepTime" datetime="PT10M">10 min</time>
        <ul>
          <li itemprop="recipeIngredient">1 cucumber</li>
          <li itemprop="recipeIngredient">2 tomatoes</li>
        </ul>
        <p itemprop="recipeInstructions">Chop vegetables and toss with olive oil.</p>
      </article>
    `;

    const recipe = extractRecipeMicrodata(html, "https://example.com/salad");
    expect(recipe).toEqual({
      "@context": "https://schema.org",
      "@type": "Recipe",
      name: "Quick Salad",
      url: "https://example.com/salad",
      prepTime: "PT10M",
      recipeIngredient: ["1 cucumber", "2 tomatoes"],
      recipeInstructions: [
        { "@type": "HowToStep", text: "Chop vegetables and toss with olive oil." },
      ],
    });
  });
});

describe("extractHtmlText", () => {
  it("reads fragments without leaking the head or hidden content into the text", () => {
    const doc = extractHtmlText(`
      <title>Food &amp; drink</title>
      <meta name="twitter:image" content="/soup.jpg">
      <meta property="article:author" content="Ada">
      <aside><article>${"Hidden recipe ".repeat(30)}</article></aside>
      <div role="banner">Ad</div>
      <main><p>Use &frac12; cup <b>milk</b>.<br>Stir &amp; serve.</p></main>
      <div aria-hidden="true">Hidden</div>
      <p>Serve warm.</p>
    `);
    expect(doc.metadata).toEqual({ title: "Food & drink", image: "/soup.jpg", author: "Ada" });
    expect(doc.text).toBe("Use ½ cup milk.\nStir & serve.\nServe warm.");
  });

  it("handles deeply nested markup without recursion", () => {
    const html = "<main>" + "<span>".repeat(10000) + "Mix well." + "</span>".repeat(10000) + "</main>";
    expect(extractHtmlText(html).text).toBe("Mix well.");
  });

  it("strips navigation/scripts and preserves structured main content", () => {
    const html = `
      <html>
        <head>
          <title>Blog | Lentil Curry</title>
          <meta property="og:title" content="Red Lentil Curry" />
          <meta property="og:image" content="https://example.com/curry.jpg" />
          <script>window.ads = true;</script>
        </head>
        <body>
          <nav>Home | About | Contact</nav>
          <main>
            <h1>Red Lentil Curry</h1>
            <p>A comforting weeknight dinner that comes together quickly with pantry staples and warm spices for everyone.</p>
            <h2>Ingredients</h2>
            <ul>
              <li>200g red lentils</li>
              <li>400ml coconut milk</li>
            </ul>
            <h2>Instructions</h2>
            <p>Rinse the lentils and simmer with coconut milk and curry powder for 20 minutes until tender and creamy.</p>
          </main>
          <footer>Copyright 2026</footer>
        </body>
      </html>
    `;

    const doc = extractHtmlText(html, "https://example.com/curry");
    expect(doc.metadata.title).toBe("Red Lentil Curry");
    expect(doc.metadata.image).toBe("https://example.com/curry.jpg");
    expect(doc.text).toContain("- 200g red lentils");
    expect(doc.text).toContain("- 400ml coconut milk");
    expect(doc.text).not.toContain("window.ads");
    expect(doc.text).not.toContain("Copyright 2026");
  });

  it("bounds JSON-LD DAG @id expansion, deep nesting, __proto__ keys, and unsafe URLs", () => {
    const makeRefs = (target: string, count: number) =>
      Array.from({ length: count }, () => ({ "@id": target }));
    const dagHtml = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Recipe",
          name: "Safe Cake",
          url: "javascript:alert(1)",
          image: ["javascript:alert(2)", "https://example.com/cake.jpg", "/local.jpg"],
          recipeIngredient: ["200g flour"],
          about: makeRefs("#l1", 15),
        },
        { "@id": "#l1", items: makeRefs("#l2", 15) },
        { "@id": "#l2", items: makeRefs("#l3", 15) },
        { "@id": "#l3", note: "x".repeat(500) },
      ],
    })}</script>`;

    const dagRecipe = extractRecipeJsonLd(dagHtml, "https://example.com/safe-cake");
    expect(dagRecipe?.name).toBe("Safe Cake");
    expect(dagRecipe?.url).toBe("https://example.com/safe-cake");
    expect(dagRecipe?.image).toEqual(["https://example.com/cake.jpg", "/local.jpg"]);
    expect(JSON.stringify(dagRecipe).length).toBeLessThan(300_000);

    // Deeply nested JSON does not overflow call stack
    const deep = "[".repeat(120) + '{"@type":"Recipe","name":"Deep","recipeIngredient":["salt"]}' + "]".repeat(120);
    expect(() => extractRecipeJsonLd(`<script type="application/ld+json">${deep}</script>`)).not.toThrow();

    // __proto__ key does not alter object prototype
    const protoHtml = `<script type="application/ld+json">{"@type":"Recipe","name":"Proto","recipeIngredient":["salt"],"__proto__":{"polluted":true}}</script>`;
    const protoRecipe = extractRecipeJsonLd(protoHtml, "https://example.com/proto");
    expect(protoRecipe?.name).toBe("Proto");
    expect(Object.getPrototypeOf(protoRecipe)).toBe(Object.prototype);
    expect((protoRecipe as Record<string, unknown>).polluted).toBeUndefined();

    // Large inline review array BEFORE name/recipeIngredient must NOT truncate legitimate Recipe fields
    const reviews = Array.from({ length: 300 }, (_, i) => ({
      "@type": "Review",
      author: { "@type": "Person", name: `User ${i}` },
      reviewBody: `Great recipe #${i}`,
    }));
    const blogHtml = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Recipe",
      review: reviews,
      name: "Popular Brownies",
      recipeIngredient: ["200g dark chocolate", "3 eggs"],
      recipeInstructions: [{ "@type": "HowToStep", text: "Bake 25 minutes." }],
      image: [
        "/\\evil.com/steal.jpg",
        "/\t/evil.com/tab.jpg",
        "/\n/evil.com/newline.jpg",
        { "@type": "ImageObject", url: ["javascript:alert(1)"] },
        { "@type": "ImageObject", url: "https://example.com/brownies.jpg" },
      ],
    })}</script>`;
    const blogRecipe = extractRecipeJsonLd(blogHtml, "https://example.com/brownies");
    expect(blogRecipe?.name).toBe("Popular Brownies");
    expect(blogRecipe?.recipeIngredient).toEqual(["200g dark chocolate", "3 eggs"]);
    expect(blogRecipe?.image).toEqual([
      { "@type": "ImageObject", url: "https://example.com/brownies.jpg" },
    ]);
  });
});
