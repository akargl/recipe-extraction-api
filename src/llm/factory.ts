import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import { AnthropicLlmProvider } from "./anthropic.js";
import { OllamaLlmProvider } from "./ollama.js";
import { OpenAiCompatibleLlmProvider } from "./openai.js";
import type { LlmProvider } from "./types.js";

export function createLlmProvider(config: AppConfig["llm"]): LlmProvider {
  switch (config.provider) {
    case "ollama":
      return new OllamaLlmProvider(config.ollama);
    case "openai":
      return new OpenAiCompatibleLlmProvider(config.openai);
    case "anthropic": {
      if (!config.anthropic.apiKey) {
        throw new AppError(
          "CONFIGURATION_ERROR",
          "ANTHROPIC_API_KEY must be set when LLM_PROVIDER=anthropic.",
          500,
        );
      }
      return new AnthropicLlmProvider({
        ...config.anthropic,
        apiKey: config.anthropic.apiKey,
      });
    }
  }
}
