export const pageUrl = "https://example.com/print";

export const microdataHtml = `<html><head>
  <link rel="canonical" href="/soup?a=1&amp;b=2">
</head><body><article itemscope itemtype="https://schema.org/Recipe">
  <h1 itemprop="name">Pea &amp; mint soup</h1>
  <p itemprop="recipeIngredient">&frac12; cup peas</p>
  <meta itemprop="recipeIngredient" content="&#188; cup oil">
  <p itemprop="recipeIngredient">&#x2153; cup rice</p>
  <meta itemprop="recipeIngredient" content="Salt &notit; pepper">
  <p itemprop="recipeIngredient">Sugar &amp;amp; spice</p>
  <p itemprop="recipeIngredient">Literal &fr<span>ac12;</span> text</p>
  <p itemprop="recipeInstructions">Mix &lt; gently &gt; and serve.</p>
</article></body></html>`;

export const microdataExpected = {
  "@context": "https://schema.org",
  "@type": "Recipe",
  name: "Pea & mint soup",
  url: "https://example.com/soup?a=1&b=2",
  recipeIngredient: ["½ cup peas", "¼ cup oil", "⅓ cup rice", "Salt &notit; pepper", "Sugar &amp; spice", "Literal &frac12; text"],
  recipeInstructions: [{ "@type": "HowToStep", text: "Mix < gently > and serve." }],
};

export const jsonLdHtml = `<html><head><script type="application/ld+json">
{"@context":"https://schema.org","@type":"Recipe","name":"Pea &amp; mint soup","recipeIngredient":["&frac12; cup peas"]}
</script></head><body></body></html>`;

export const jsonLdExpected = {
  "@context": "https://schema.org",
  "@type": "Recipe",
  name: "Pea &amp; mint soup",
  url: pageUrl,
  recipeIngredient: ["&frac12; cup peas"],
};
