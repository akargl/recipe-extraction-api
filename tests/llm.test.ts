import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { AppError } from "../src/errors.js";
import { createLlmModel } from "../src/llm/factory.js";
import { LlmRecipeExtractor, parseLlmJson } from "../src/llm/recipe-extractor.js";
import { buildSchemaOrgRecipe, extractedRecipePayloadSchema } from "../src/schema/recipe.js";

describe("parseLlmJson", () => {
  it("parses raw JSON, fenced JSON, and JSON wrapped in prose", () => {
    expect(parseLlmJson('{"hasRecipe":false}')).toEqual({ hasRecipe: false });
    expect(parseLlmJson('```json\n{"hasRecipe":true}\n```')).toEqual({ hasRecipe: true });
    expect(parseLlmJson('Here is the result:\n{"hasRecipe":true}\nHope this helps!')).toEqual({
      hasRecipe: true,
    });
  });
});

describe("createLlmModel & LlmRecipeExtractor", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("throws CONFIGURATION_ERROR when LLM_PROVIDER=anthropic without ANTHROPIC_API_KEY", () => {
    const config = loadConfig({ LLM_PROVIDER: "anthropic" });
    expect(() => createLlmModel(config.llm)).toThrow(AppError);
    expect(() => createLlmModel(config.llm)).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("sends think=false & format schema to Ollama and falls back on HTTP 501 structured output unavailable", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "structured output is unavailable" }), {
          status: 501,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "qwen3.5:latest",
            message: {
              role: "assistant",
              content: '{"hasRecipe":false,"isComplete":false,"reason":"No recipe"}',
            },
            done: true,
            done_reason: "stop",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);

    const config = loadConfig({
      LLM_PROVIDER: "ollama",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen3.5:latest",
      OLLAMA_THINK: "false",
      OLLAMA_TIMEOUT_MS: "10000",
    });
    const llm = createLlmModel(config.llm);
    const extractor = new LlmRecipeExtractor(llm.model, { timeoutMs: llm.timeoutMs });

    const assessment = await extractor.extract({
      content: "Hello world",
      inputKind: "plain-text",
    });

    expect(assessment).toEqual({
      hasRecipe: false,
      isComplete: false,
      reason: "No recipe",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(firstBody.think).toBe(false);
    expect(firstBody.format).toMatchObject({ type: "object" });
    expect(secondBody.think).toBe(false);
    expect(secondBody.format).toBeUndefined();
    expect(secondBody.messages[0].content).toContain("JSON Schema");
  });

  it("falls back automatically when an OpenAI-compatible gateway rejects json_schema with HTTP 400", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "response_format json_schema is not supported" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    hasRecipe: true,
                    isComplete: true,
                    recipe: {
                      name: "Simple Tea",
                      recipeIngredient: ["1 tea bag", "250ml boiling water"],
                      instructionSections: [
                        { sectionName: null, steps: ["Steep tea bag for 3 minutes."] },
                      ],
                    },
                  }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);

    const config = loadConfig({
      LLM_PROVIDER: "openai",
      OPENAI_BASE_URL: "https://api.example.com/v1",
      OPENAI_API_KEY: "test-key",
      OPENAI_MODEL: "gpt-4o-mini",
    });
    const llm = createLlmModel(config.llm);
    const extractor = new LlmRecipeExtractor(llm.model, { timeoutMs: llm.timeoutMs });

    const assessment = await extractor.extract({
      content: "1 tea bag, 250ml boiling water. Steep for 3 minutes.",
      inputKind: "plain-text",
    });

    expect(assessment.hasRecipe).toBe(true);
    expect(assessment.isComplete).toBe(true);
    expect(assessment.recipe?.name).toBe("Simple Tea");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(firstBody.response_format?.type).toBe("json_schema");
    expect(secondBody.response_format).toBeUndefined();
  });

  it("normalizes Anthropic baseUrl to /v1 and extracts structured recipes", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-20250514",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "json",
              input: {
                hasRecipe: true,
                isComplete: true,
                reason: null,
                recipe: {
                  name: "Salted Butter Toast",
                  description: null,
                  prepTime: "PT2M",
                  cookTime: "PT3M",
                  totalTime: "PT5M",
                  recipeYield: "1 serving",
                  recipeCategory: null,
                  recipeCuisine: null,
                  keywords: null,
                  author: null,
                  ingredientSections: [
                    { sectionName: null, ingredients: ["1 slice sourdough", "1 tsp salted butter"] },
                  ],
                  instructionSections: [
                    { sectionName: null, steps: ["Toast bread and spread butter."] },
                  ],
                  nutrition: null,
                },
              },
            },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 20, output_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    const config = loadConfig({
      LLM_PROVIDER: "anthropic",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: "sk-ant-test",
      ANTHROPIC_MODEL: "claude-sonnet-4-20250514",
    });
    const llm = createLlmModel(config.llm);
    const extractor = new LlmRecipeExtractor(llm.model, { timeoutMs: llm.timeoutMs });

    const assessment = await extractor.extract({
      content: "1 slice sourdough, 1 tsp salted butter. Toast bread and spread butter.",
      inputKind: "plain-text",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://api.anthropic.com/v1/messages");
    expect(assessment.hasRecipe).toBe(true);
    expect(assessment.recipe?.name).toBe("Salted Butter Toast");
    expect(assessment.recipe?.totalTime).toBe("PT5M");
    expect(assessment.recipe?.recipeIngredient).toEqual([
      "1 slice sourdough",
      "1 tsp salted butter",
    ]);
  });

  it("recovers valid JSON even when a model omits nullable fields or wraps output in markdown fences", async () => {
    const model = new MockLanguageModelV4({
      provider: "mock",
      modelId: "mock-model",
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: '```json\n{"hasRecipe":true,"isComplete":true,"recipe":{"name":"Quick Oats","recipeIngredient":["50g oats","200ml milk"],"instructionSections":[{"steps":["Simmer 5 minutes."]}]}}\n```',
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 5, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }),
    });

    const extractor = new LlmRecipeExtractor(model);
    const assessment = await extractor.extract({
      content: "50g oats, 200ml milk. Simmer 5 minutes.",
      inputKind: "plain-text",
    });

    expect(assessment.hasRecipe).toBe(true);
    expect(assessment.isComplete).toBe(true);
    expect(assessment.recipe?.name).toBe("Quick Oats");
    expect(assessment.recipe?.recipeIngredient).toEqual(["50g oats", "200ml milk"]);
  });

  it("formats grouped ingredientSections with # prefix headings and strips generic headings", () => {
    const groupedPayload = extractedRecipePayloadSchema.parse({
      name: "Lahmacun",
      ingredientSections: [
        {
          sectionName: "TOFU FILLING:",
          ingredients: ["TOFU FILLING:", "¼ white onion", "¼ tsp salt"],
        },
        {
          sectionName: null,
          ingredients: ["2 white tortillas/thin flatbreads"],
        },
        {
          sectionName: "# ONION SALAD",
          ingredients: ["1/2 large red onions, thinly sliced", "1 tsp sumac"],
        },
        {
          sectionName: "TAHINI YOGHURT #",
          ingredients: ["65g soy yoghurt", "Salt"],
        },
      ],
      instructionSections: [
        {
          sectionName: "Instructions",
          steps: ["Preheat your oven to 230 degrees fan.", "Bake for 5-7 minutes."],
        },
      ],
    });

    const groupedRecipe = buildSchemaOrgRecipe(groupedPayload);
    expect(groupedRecipe.recipeIngredient).toEqual([
      "# TOFU FILLING",
      "¼ white onion",
      "¼ tsp salt",
      "2 white tortillas/thin flatbreads",
      "# ONION SALAD",
      "1/2 large red onions, thinly sliced",
      "1 tsp sumac",
      "# TAHINI YOGHURT",
      "65g soy yoghurt",
      "Salt",
    ]);
    expect(groupedRecipe.prepTime).toBeUndefined();
    expect(groupedRecipe.cookTime).toBeUndefined();
    expect(groupedRecipe.totalTime).toBeUndefined();
    expect(groupedRecipe.recipeInstructions).toEqual([
      { "@type": "HowToStep", text: "Preheat your oven to 230 degrees fan." },
      { "@type": "HowToStep", text: "Bake for 5-7 minutes." },
    ]);

    const mixedPayload = extractedRecipePayloadSchema.parse({
      name: "Vegane asiatische Hack-Noodles",
      ingredientSections: [
        {
          sectionName: "Zutaten:",
          ingredients: ["130 g vegane asiatische Nudeln", "200 g veganes Hack"],
        },
        {
          sectionName: "Für die Soße:",
          ingredients: ["2 EL Sojasoße", "1 EL Hoisinsoße"],
        },
      ],
      instructionSections: [
        {
          sectionName: "Zubereitung:",
          steps: ["Nudeln nach Packungsanleitung garen."],
        },
      ],
    });

    const mixedRecipe = buildSchemaOrgRecipe(mixedPayload);
    expect(mixedRecipe.recipeIngredient).toEqual([
      "130 g vegane asiatische Nudeln",
      "200 g veganes Hack",
      "# Für die Soße",
      "2 EL Sojasoße",
      "1 EL Hoisinsoße",
    ]);
    expect(mixedRecipe.recipeInstructions).toEqual([
      { "@type": "HowToStep", text: "Nudeln nach Packungsanleitung garen." },
    ]);
  });

  it("preserves explicit multi-part instructionSections as HowToSection entries", () => {
    const payload = extractedRecipePayloadSchema.parse({
      name: "Lemon Tart",
      ingredientSections: [{ sectionName: null, ingredients: ["200g flour", "3 lemons"] }],
      instructionSections: [
        { sectionName: "For the crust:", steps: ["Press dough into pan.", "Bake 15 min."] },
        { sectionName: "For the filling:", steps: ["Whisk lemon curd and pour into crust."] },
      ],
    });

    const recipe = buildSchemaOrgRecipe(payload);
    expect(recipe.recipeInstructions).toEqual([
      {
        "@type": "HowToSection",
        name: "For the crust",
        itemListElement: [
          { "@type": "HowToStep", text: "Press dough into pan." },
          { "@type": "HowToStep", text: "Bake 15 min." },
        ],
      },
      {
        "@type": "HowToSection",
        name: "For the filling",
        itemListElement: [
          { "@type": "HowToStep", text: "Whisk lemon curd and pour into crust." },
        ],
      },
    ]);
  });
});
