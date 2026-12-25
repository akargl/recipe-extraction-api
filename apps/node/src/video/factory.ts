import {
  AppError,
  ImportlyVideoSourceProvider,
  type VideoSourceProvider,
} from "@recipe-extraction/core";
import type { AppConfig } from "../config.js";
import { YtDlpDownloader } from "../extractors/ytdlp.js";
import { createTranscriber } from "../transcription/factory.js";
import { YtDlpVideoSourceProvider } from "./ytdlp-provider.js";

export interface ConfiguredVideoSource {
  readonly providerName: AppConfig["video"]["provider"];
  readonly transcriptionProviderName: string;
  readonly provider: VideoSourceProvider;
}

export function createVideoSourceProvider(config: AppConfig): ConfiguredVideoSource {
  switch (config.video.provider) {
    case "ytdlp": {
      const transcriber = createTranscriber(config.transcription, config.media);
      const downloader = new YtDlpDownloader({
        binaryPath: config.media.ytdlpPath,
        timeoutMs: config.media.ytdlpTimeoutMs,
        maxFileSize: config.media.ytdlpMaxFileSize,
        ...(config.media.cookiesFile !== undefined ? { cookiesFile: config.media.cookiesFile } : {}),
        ...(config.media.cookiesFromBrowser !== undefined
          ? { cookiesFromBrowser: config.media.cookiesFromBrowser }
          : {}),
      });
      return {
        providerName: "ytdlp",
        transcriptionProviderName: transcriber.name,
        provider: new YtDlpVideoSourceProvider(downloader, transcriber, {
          maxDurationSeconds: config.media.ytdlpMaxDurationSeconds,
        }),
      };
    }

    case "importly": {
      const importly = config.video.importly;
      if (!importly.apiKey) {
        throw new AppError(
          "CONFIGURATION_ERROR",
          "IMPORTLY_API_KEY must be set when VIDEO_PROVIDER=importly.",
          500,
        );
      }
      return {
        providerName: "importly",
        transcriptionProviderName: "importly",
        provider: new ImportlyVideoSourceProvider({
          baseUrl: importly.baseUrl,
          apiKey: importly.apiKey,
          timeoutMs: importly.timeoutMs,
          pollIntervalMs: importly.pollIntervalMs,
          waitSeconds: importly.waitSeconds,
          transcribeMode: importly.transcribeMode,
          ...(importly.maxCostDollars !== undefined
            ? { maxCostDollars: importly.maxCostDollars }
            : {}),
        }),
      };
    }
  }
}
