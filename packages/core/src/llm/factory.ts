import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { AppError } from "../errors.js";

export interface CloudLlmConfig {
  provider: "openai" | "anthropic";
  openai: {
    baseUrl: string;
    apiKey?: string;
    model: string;
    timeoutMs: number;
  };
  anthropic: {
    baseUrl: string;
    apiKey?: string;
    model: string;
    timeoutMs: number;
  };
}

export interface ConfiguredCloudLlmModel {
  readonly providerName: CloudLlmConfig["provider"];
  readonly modelId: string;
  readonly model: LanguageModel;
  readonly timeoutMs: number;
}

export function createCloudLlmModel(config: CloudLlmConfig): ConfiguredCloudLlmModel {
  switch (config.provider) {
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
