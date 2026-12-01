export interface StructuredCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  jsonSchema: Record<string, unknown>;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  completeJson(request: StructuredCompletionRequest): Promise<unknown>;
}

/**
 * Parses JSON returned by an LLM, tolerating optional Markdown fences or surrounding prose.
 */
export function parseLlmJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new SyntaxError("No valid JSON object found in LLM output.");
  }
}
