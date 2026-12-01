import { AppError } from "../errors.js";
import type { LlmProvider, StructuredCompletionRequest } from "./types.js";

export interface AnthropicProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

interface AnthropicMessageResponse {
  content?: Array<{
    type: string;
    name?: string;
    input?: unknown;
  }>;
  error?: {
    message?: string;
  };
}

export class AnthropicLlmProvider implements LlmProvider {
  readonly name = "anthropic";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(config: AnthropicProviderConfig) {
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs;
  }

  async completeJson(request: StructuredCompletionRequest): Promise<unknown> {
    const endpoint = `${this.baseUrl}/v1/messages`;
    let response: Response;

    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 4096,
          temperature: 0,
          system: request.systemPrompt,
          messages: [{ role: "user", content: request.userPrompt }],
          tools: [
            {
              name: request.schemaName,
              description: "Submit the structured recipe extraction result.",
              input_schema: request.jsonSchema,
            },
          ],
          tool_choice: {
            type: "tool",
            name: request.schemaName,
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new AppError(
        "LLM_ERROR",
        `Failed to reach Anthropic API at "${this.baseUrl}".`,
        502,
        { cause: err },
      );
    }

    const bodyText = await response.text();
    if (!response.ok) {
      throw new AppError(
        "LLM_ERROR",
        `Anthropic API returned HTTP ${response.status}: ${bodyText.slice(0, 400)}`,
        502,
      );
    }

    let parsed: AnthropicMessageResponse;
    try {
      parsed = JSON.parse(bodyText) as AnthropicMessageResponse;
    } catch (err) {
      throw new AppError("LLM_ERROR", "Anthropic API returned invalid JSON envelope.", 502, {
        cause: err,
      });
    }

    const toolBlock = parsed.content?.find(
      (block) => block.type === "tool_use" && block.name === request.schemaName,
    );
    if (!toolBlock || toolBlock.input === undefined) {
      throw new AppError(
        "LLM_ERROR",
        "Anthropic API response did not include the expected structured tool output.",
        502,
      );
    }

    return toolBlock.input;
  }
}
