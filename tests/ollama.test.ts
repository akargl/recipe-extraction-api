import { afterEach, describe, expect, it, vi } from "vitest";
import { OllamaLlmProvider } from "../src/llm/ollama.js";
import { parseLlmJson } from "../src/llm/types.js";

describe("parseLlmJson", () => {
  it("parses raw JSON, fenced JSON, and JSON wrapped in prose", () => {
    expect(parseLlmJson('{"hasRecipe":false}')).toEqual({ hasRecipe: false });
    expect(parseLlmJson('```json\n{"hasRecipe":true}\n```')).toEqual({ hasRecipe: true });
    expect(parseLlmJson('Here is the result:\n{"hasRecipe":true}\nHope this helps!')).toEqual({
      hasRecipe: true,
    });
  });
});

describe("OllamaLlmProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back automatically when Ollama returns 501 structured output unavailable", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "structured output is unavailable" }), { status: 501 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: { content: '{"hasRecipe":false,"isComplete":false}' } }), {
          status: 200,
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    const provider = new OllamaLlmProvider({
      baseUrl: "http://127.0.0.1:11434",
      model: "qwen3.5:latest",
      think: false,
      timeoutMs: 10_000,
    });

    const result = await provider.completeJson({
      systemPrompt: "Extract recipe.",
      userPrompt: "Hello world",
      schemaName: "recipe_extraction",
      jsonSchema: { type: "object" },
    });

    expect(result).toEqual({ hasRecipe: false, isComplete: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(firstBody.format).toEqual({ type: "object" });
    expect(secondBody.format).toBeUndefined();
    expect(secondBody.messages[0].content).toContain("JSON Schema");
  });
});
