import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { AppError, readBodyWithLimit } from "@recipe-extraction/core";
import type { TranscribeOptions, Transcriber } from "./types.js";

export interface OpenAiWhisperConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  /** Maximum audio file size in bytes loaded for API upload (defaults to 25 MiB). */
  maxFileBytes?: number;
}

const DEFAULT_MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_TRANSCRIPTION_RESPONSE_BYTES = 5 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
};

export class OpenAiWhisperTranscriber implements Transcriber {
  readonly name = "openai-whisper";

  constructor(private readonly config: OpenAiWhisperConfig) {}

  async transcribe(audioFilePath: string, options?: TranscribeOptions): Promise<string> {
    const maxFileBytes = this.config.maxFileBytes ?? DEFAULT_MAX_AUDIO_UPLOAD_BYTES;
    const fileInfo = await stat(audioFilePath);
    if (fileInfo.size > maxFileBytes) {
      throw new AppError(
        "TRANSCRIPTION_FAILED",
        `Audio file size (${fileInfo.size} bytes) exceeds maximum allowed upload size of ${maxFileBytes} bytes.`,
        422,
      );
    }

    const fileBuffer = await readFile(audioFilePath);
    const filename = basename(audioFilePath);
    const mimeType = MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream";

    const form = new FormData();
    form.append("file", new Blob([fileBuffer], { type: mimeType }), filename);
    form.append("model", this.config.model);
    form.append("response_format", "json");
    if (options?.language && options.language !== "auto") {
      form.append("language", options.language);
    }

    const headers: Record<string, string> = {};
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }

    options?.signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const requestSignal =
      options?.signal !== undefined
        ? AbortSignal.any([timeoutSignal, options.signal])
        : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(`${this.config.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers,
        body: form,
        signal: requestSignal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        throw err;
      }
      throw new AppError(
        "TRANSCRIPTION_FAILED",
        `Failed to reach transcription API at "${this.config.baseUrl}".`,
        502,
        { cause: err },
      );
    }

    let bodyText: string;
    try {
      bodyText = await readBodyWithLimit(response, MAX_TRANSCRIPTION_RESPONSE_BYTES);
    } catch (err) {
      if (options?.signal?.aborted) {
        throw err;
      }
      throw new AppError(
        "TRANSCRIPTION_FAILED",
        err instanceof AppError
          ? `Transcription API response error: ${err.message}`
          : "Failed to read transcription API response.",
        502,
        { cause: err },
      );
    }
    if (!response.ok) {
      throw new AppError(
        "TRANSCRIPTION_FAILED",
        `Transcription API returned HTTP ${response.status}: ${bodyText.slice(0, 400)}`,
        502,
      );
    }

    try {
      const parsed = JSON.parse(bodyText) as { text?: string };
      return (parsed.text ?? "").trim();
    } catch {
      return bodyText.trim();
    }
  }
}
