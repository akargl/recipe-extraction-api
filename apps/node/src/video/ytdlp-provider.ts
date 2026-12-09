import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  VideoMetadata,
  VideoMetadataFetchOptions,
  VideoSourceProvider,
  VideoTranscript,
  VideoTranscriptFetchOptions,
} from "@recipe-extraction/core";
import type { MediaDownloader } from "../extractors/ytdlp.js";
import type { Transcriber } from "../transcription/types.js";

export class YtDlpVideoSourceProvider implements VideoSourceProvider {
  readonly name = "ytdlp";

  constructor(
    private readonly downloader: MediaDownloader,
    private readonly transcriber: Transcriber,
  ) {}

  async fetchMetadata(url: URL, options?: VideoMetadataFetchOptions): Promise<VideoMetadata> {
    options?.signal?.throwIfAborted();
    return this.downloader.fetchMetadata(url.href, options?.signal);
  }

  async fetchTranscript(
    url: URL,
    options?: VideoTranscriptFetchOptions,
  ): Promise<VideoTranscript | undefined> {
    const signal = options?.signal;
    const mode = options?.mode ?? "auto";
    signal?.throwIfAborted();

    if (mode === "auto" || mode === "subtitles") {
      const providedMetadata = options?.metadata;
      const metadata =
        providedMetadata !== undefined &&
        (providedMetadata.subtitles !== undefined ||
          providedMetadata.automaticCaptions !== undefined)
          ? providedMetadata
          : await this.downloader.fetchMetadata(url.href, signal);
      const hasPlatformSubs =
        (metadata.subtitles?.length ?? 0) > 0 || (metadata.automaticCaptions?.length ?? 0) > 0;

      if (hasPlatformSubs) {
        signal?.throwIfAborted();
        options?.onStage?.("downloading_subtitles", "Downloading platform subtitles");
        const subDir = await mkdtemp(join(tmpdir(), "recipe-subs-"));
        try {
          const subtitleText = await this.downloader.downloadSubtitles(
            url.href,
            metadata,
            subDir,
            options?.language,
            signal,
          );
          const trimmed = subtitleText?.trim();
          if (trimmed && trimmed.length > 0) {
            return {
              text: trimmed,
              source: "subtitles",
            };
          }
        } finally {
          await rm(subDir, { recursive: true, force: true });
        }
      }

      if (mode === "subtitles") {
        return undefined;
      }
    }

    signal?.throwIfAborted();
    options?.onStage?.("downloading_audio", "Downloading video audio track");
    const audioDir = await mkdtemp(join(tmpdir(), "recipe-audio-"));
    try {
      const audioPath = await this.downloader.downloadAudio(url.href, audioDir, signal);
      signal?.throwIfAborted();
      options?.onStage?.("transcribing_audio", "Transcribing audio track");
      const transcribeOpts =
        options?.language !== undefined || signal !== undefined
          ? {
              ...(options?.language !== undefined ? { language: options.language } : {}),
              ...(signal !== undefined ? { signal } : {}),
            }
          : undefined;
      const transcript = await this.transcriber.transcribe(audioPath, transcribeOpts);
      const trimmed = transcript.trim();
      if (trimmed.length === 0) {
        return undefined;
      }
      return {
        text: trimmed,
        source: "audio",
      };
    } finally {
      await rm(audioDir, { recursive: true, force: true });
    }
  }
}
