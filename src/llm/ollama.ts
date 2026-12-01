import { AppError } from "../errors.js";
import { parseLlmJson, type LlmProvider, type StructuredCompletionRequest } from "./types.js";

export interface OllamaProviderConfig {
  baseUrl: string;
  model: string;
  think: boolean;
  timeoutMs: number;
}

interface OllamaChatResponse {
  message?: {
    content?: string;
    thinking?: string;
  };
  error?: string;
}

export class OllamaLlmProvider implements LlmProvider {
  readonly name = "ollama";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly think: boolean;
  private readonly timeoutMs: number;
  private supportsStructuredOutput = true;

  constructor(config: OllamaProviderConfig) {
    this.baseUrl = config.baseUrl;
    this.model = config.model;
    this.think = config.think;
    this.timeoutMs = config.timeoutMs;
  }

  async completeJson(request: StructuredCompletionRequest): Promise<unknown> {
    if (this.supportsStructuredOutput) {
      const attempt = await this.sendChat(request, true);
      if (
        attempt.status === 501 ||
        (attempt.status === 400 && /structured output/i.test(attempt.bodyText))
      ) {
        // Newer Ollama backends (e.g. MLX / NVFP4) may not support grammar-constrained format yet.
        this.supportsStructuredOutput = false;
      } else {
        return this.parseResponse(attempt.ok, attempt.status, attempt.bodyText);
      }
    }

    const fallback = await this.sendChat(request, false);
    return this.parseResponse(fallback.ok, fallback.status, fallback.bodyText);
  }

  private async sendChat(
    request: StructuredCompletionRequest,
    useFormatSchema: boolean,
  ): Promise<{ ok: boolean; status: number; bodyText: string }> {
    const endpoint = `${this.baseUrl}/api/chat`;

    const systemContent = useFormatSchema
      ? request.systemPrompt
      : `${request.systemPrompt}\n\nRespond with ONLY a single valid raw JSON object (no markdown fences, no commentary) conforming strictly to this JSON Schema:\n${JSON.stringify(request.jsonSchema)}`;

    const payload: Record<string, unknown> = {
      model: this.model,
      stream: false,
      think: this.think,
      options: {
        temperature: 0,
      },
      messages: [
        { role: "system", content: systemContent },
        { role: "user", content: request.userPrompt },
      ],
    };

    if (useFormatSchema) {
      payload.format = request.jsonSchema;
    }

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new AppError(
        "LLM_ERROR",
        `Failed to reach Ollama at "${this.baseUrl}". Ensure Ollama is running and accessible.`,
        502,
        { cause: err },
      );
    }

    const bodyText = await response.text();
    return { ok: response.ok, status: response.status, bodyText };
  }

  private parseResponse(ok: boolean, status: number, bodyText: string): unknown {
    if (!ok) {
      throw new AppError(
        "LLM_ERROR",
        `Ollama returned HTTP ${status}: ${bodyText.slice(0, 400)}`,
        502,
      );
    }

    let parsedResponse: OllamaChatResponse;
    try {
      parsedResponse = JSON.parse(bodyText) as OllamaChatResponse;
    } catch (err) {
      throw new AppError("LLM_ERROR", "Ollama returned invalid JSON envelope.", 502, {
        cause: err,
      });
    }

    if (parsedResponse.error) {
      throw new AppError("LLM_ERROR", `Ollama error: ${parsedResponse.error}`, 502);
    }

    const content = parsedResponse.message?.content;
    if (!content) {
      throw new AppError("LLM_ERROR", "Ollama returned an empty message content.", 502);
    }

    try {
      return parseLlmJson(content);
    } catch (err) {
      throw new AppError(
        "LLM_ERROR",
        `Ollama model "${this.model}" returned invalid JSON output.`,
        502,
        { cause: err },
      );
    }
  }
}
