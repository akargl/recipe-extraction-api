import type { StageCallback } from "../extractors/types.js";

export interface VideoMetadata {
  title?: string;
  description?: string;
  uploader?: string;
  channel?: string;
  thumbnail?: string;
  webpageUrl?: string;
  language?: string;
  duration?: number;
  /** True when the video is an active or upcoming livestream. */
  isLive?: boolean;
  /** Uploader-provided subtitle track codes, if reported by the metadata provider. */
  subtitles?: string[];
  /** Auto-generated caption track codes, if reported by the metadata provider. */
  automaticCaptions?: string[];
}

export type VideoTranscriptSource = "subtitles" | "audio";

export type VideoTranscriptMode = "auto" | VideoTranscriptSource;

export interface VideoTranscript {
  text: string;
  source: VideoTranscriptSource;
  language?: string;
}

export interface VideoMetadataFetchOptions {
  onStage?: StageCallback;
  signal?: AbortSignal;
}

export interface VideoTranscriptFetchOptions {
  /** Metadata previously fetched for this video, if available. */
  metadata?: VideoMetadata;
  /** Optional BCP-47 / ISO language hint (or "auto"). */
  language?: string;
  /**
   * Desired transcript acquisition mode:
   * - "auto" (default): provider chooses best strategy (typically captions first, then audio STT).
   * - "subtitles": platform subtitles/captions only; returns undefined if unavailable.
   * - "audio": speech-to-text audio transcription.
   */
  mode?: VideoTranscriptMode;
  onStage?: StageCallback;
  signal?: AbortSignal;
}

/**
 * Abstraction for fetching structured metadata for a video URL.
 */
export interface VideoMetadataProvider {
  readonly name: string;
  fetchMetadata(url: URL, options?: VideoMetadataFetchOptions): Promise<VideoMetadata>;
}

/**
 * Abstraction for acquiring a text transcript (captions or speech-to-text) for a video URL.
 */
export interface VideoTranscriptProvider {
  readonly name: string;
  fetchTranscript(
    url: URL,
    options?: VideoTranscriptFetchOptions,
  ): Promise<VideoTranscript | undefined>;
}

/**
 * Unified video provider capable of both metadata extraction and transcription.
 */
export interface VideoSourceProvider extends VideoMetadataProvider, VideoTranscriptProvider {}

/**
 * Composes separate metadata and transcript providers into a single VideoSourceProvider.
 */
export class CompositeVideoSourceProvider implements VideoSourceProvider {
  readonly name: string;

  constructor(
    private readonly metadataProvider: VideoMetadataProvider,
    private readonly transcriptProvider: VideoTranscriptProvider,
  ) {
    this.name =
      metadataProvider.name === transcriptProvider.name
        ? metadataProvider.name
        : `${metadataProvider.name}+${transcriptProvider.name}`;
  }

  fetchMetadata(url: URL, options?: VideoMetadataFetchOptions): Promise<VideoMetadata> {
    return this.metadataProvider.fetchMetadata(url, options);
  }

  fetchTranscript(
    url: URL,
    options?: VideoTranscriptFetchOptions,
  ): Promise<VideoTranscript | undefined> {
    return this.transcriptProvider.fetchTranscript(url, options);
  }
}
