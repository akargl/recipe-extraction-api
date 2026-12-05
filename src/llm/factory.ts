import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { createOllama } from "ai-sdk-ollama";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";

export interface ConfiguredLlmModel {
  readonly providerName: AppConfig["llm"]["provider"];
  readonly modelId: string;
  readonly model: LanguageModel;
  readonly timeoutMs: number;
}

function createTimeoutFetch(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return fetch(input, { ...init, signal });
  };
}

export function createLlmModel(config: AppConfig["llm"]): ConfiguredLlmModel {
  switch (config.provider) {
    case "ollama": {
      const ollama = createOllama({
        baseURL: config.ollama.baseUrl,
        fetch: createTimeoutFetch(config.ollama.timeoutMs),
      });
      return {
        providerName: "ollama",
        modelId: config.ollama.model,
        model: ollama(config.ollama.model, {
          think: config.ollama.think,
          structuredOutputs: true,
          reliableObjectGeneration: false,
        }),
        timeoutMs: config.ollama.timeoutMs,
      };
    }

    case "openai": {
      const openai = createOpenAICompatible({
        name: "openai",
        baseURL: config.openai.baseUrl,
        ...(config.openai.apiKey !== undefined ? { apiKey: config.openai.apiKey } : {}),
        supportsStructuredOutputs: true,
      });
      return {
        providerName: "openai",
        modelId: config.openai.model,
        model: openai.chatModel(config.openai.model),
        timeoutMs: config.openai.timeoutMs,
      };
    }

    case "anthropic": {
      if (!config.anthropic.apiKey) {
        throw new AppError(
          "CONFIGURATION_ERROR",
          "ANTHROPIC_API_KEY must be set when LLM_PROVIDER=anthropic.",
          500,
        );
      }
      const baseURL = config.anthropic.baseUrl.endsWith("/v1")
        ? config.anthropic.baseUrl
        : `${config.anthropic.baseUrl}/v1`;
      const anthropic = createAnthropic({
        baseURL,
        apiKey: config.anthropic.apiKey,
      });
      return {
        providerName: "anthropic",
        modelId: config.anthropic.model,
        model: anthropic(config.anthropic.model),
        timeoutMs: config.anthropic.timeoutMs,
      };
    }
  }
}
