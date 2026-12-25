import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppError,
  type VideoMetadata,
  type VideoMetadataFetchOptions,
  type VideoSourceProvider,
  type VideoTranscript,
  type VideoTranscriptFetchOptions,
} from "@recipe-extraction/core";
import type { MediaDownloader } from "../extractors/ytdlp.js";
import type { Transcriber } from "../transcription/types.js";

export interface YtDlpVideoSourceProviderOptions {
  /** Maximum video duration (seconds) allowed for audio download & transcription. 0 disables the cap. */
  maxDurationSeconds?: number;
}

const DEFAULT_MAX_DURATION_SECONDS = 1_800;

export class YtDlpVideoSourceProvider implements VideoSourceProvider {
  readonly name = "ytdlp";
  private readonly maxDurationSeconds: number;

  constructor(
    private readonly downloader: MediaDownloader,
    private readonly transcriber: Transcriber,
    options?: YtDlpVideoSourceProviderOptions,
  ) {
    this.maxDurationSeconds = options?.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS;
  }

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

    let metadata = options?.metadata;

    if (mode === "auto" || mode === "subtitles") {
      if (
        metadata === undefined ||
        (metadata.subtitles === undefined && metadata.automaticCaptions === undefined)
      ) {
        metadata = await this.downloader.fetchMetadata(url.href, signal);
      }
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
    if (metadata === undefined) {
      metadata = await this.downloader.fetchMetadata(url.href, signal);
    }
    if (metadata.isLive === true) {
      throw new AppError(
        "VIDEO_EXTRACTION_FAILED",
        "Live streams cannot be downloaded for audio transcription.",
        422,
      );
    }
    if (
      this.maxDurationSeconds > 0 &&
      metadata.duration !== undefined &&
      metadata.duration > this.maxDurationSeconds
    ) {
      throw new AppError(
        "VIDEO_EXTRACTION_FAILED",
        `Video duration (${Math.round(metadata.duration)}s) exceeds the maximum allowed ${this.maxDurationSeconds}s for audio transcription.`,
        422,
      );
    }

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
