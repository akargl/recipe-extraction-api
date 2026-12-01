import { AppError } from "../errors.js";
import { parseLlmJson, type LlmProvider, type StructuredCompletionRequest } from "./types.js";

export interface OpenAiProviderConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

export class OpenAiCompatibleLlmProvider implements LlmProvider {
  readonly name = "openai";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(config: OpenAiProviderConfig) {
    this.baseUrl = config.baseUrl;
    if (config.apiKey !== undefined) {
      this.apiKey = config.apiKey;
    }
    this.model = config.model;
    this.timeoutMs = config.timeoutMs;
  }

  async completeJson(request: StructuredCompletionRequest): Promise<unknown> {
    const endpoint = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const buildBody = (useJsonSchema: boolean) =>
      JSON.stringify({
        model: this.model,
        temperature: 0,
        messages: [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt },
        ],
        response_format: useJsonSchema
          ? {
              type: "json_schema",
              json_schema: {
                name: request.schemaName,
                strict: false,
                schema: request.jsonSchema,
              },
            }
          : { type: "json_object" },
      });

    let response = await this.post(endpoint, headers, buildBody(true));
    let bodyText = await response.text();

    // Some OpenAI-compatible gateways only support json_object rather than json_schema.
    if (response.status === 400 && /response_format|json_schema/i.test(bodyText)) {
      response = await this.post(endpoint, headers, buildBody(false));
      bodyText = await response.text();
    }

    if (!response.ok) {
      throw new AppError(
        "LLM_ERROR",
        `OpenAI-compatible LLM returned HTTP ${response.status}: ${bodyText.slice(0, 400)}`,
        502,
      );
    }

    let parsed: OpenAiChatResponse;
    try {
      parsed = JSON.parse(bodyText) as OpenAiChatResponse;
    } catch (err) {
      throw new AppError("LLM_ERROR", "OpenAI-compatible LLM returned invalid JSON envelope.", 502, {
        cause: err,
      });
    }

    const content = parsed.choices?.[0]?.message?.content;
    if (!content) {
      throw new AppError("LLM_ERROR", "OpenAI-compatible LLM returned empty content.", 502);
    }

    try {
      return parseLlmJson(content);
    } catch (err) {
      throw new AppError(
        "LLM_ERROR",
        `Model "${this.model}" returned invalid JSON output.`,
        502,
        { cause: err },
      );
    }
  }

  private async post(
    endpoint: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<Response> {
    try {
      return await fetch(endpoint, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new AppError(
        "LLM_ERROR",
        `Failed to reach OpenAI-compatible endpoint "${this.baseUrl}".`,
        502,
        { cause: err },
      );
    }
  }
}
