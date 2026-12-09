import { createCloudLlmModel } from "@recipe-extraction/core";
import type { LanguageModel } from "ai";
import { createOllama } from "ai-sdk-ollama";
import type { AppConfig } from "../config.js";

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
  if (config.provider === "ollama") {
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

  return createCloudLlmModel({
    provider: config.provider,
    openai: config.openai,
    anthropic: config.anthropic,
  });
}
