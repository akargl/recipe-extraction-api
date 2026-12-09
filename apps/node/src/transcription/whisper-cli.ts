import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "@recipe-extraction/core";
import { runCommand } from "../utils/exec.js";
import type { TranscribeOptions, Transcriber } from "./types.js";

export interface WhisperCliConfig {
  binaryPath: string;
  ffmpegPath: string;
  modelPath: string;
  language: string;
  threads: number;
  timeoutMs: number;
}

export class WhisperCliTranscriber implements Transcriber {
  readonly name = "whisper-cli";

  constructor(private readonly config: WhisperCliConfig) {}

  async transcribe(audioFilePath: string, options?: TranscribeOptions): Promise<string> {
    if (!existsSync(this.config.modelPath)) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        `Whisper model not found at "${this.config.modelPath}". Download one with "pnpm whisper:download" or set WHISPER_MODEL_PATH / TRANSCRIPTION_PROVIDER=openai.`,
        500,
      );
    }

    const workDir = await mkdtemp(join(tmpdir(), "recipe-whisper-"));
    try {
      const wavPath = join(workDir, "audio-16k.wav");
      const outPrefix = join(workDir, "transcript");

      // whisper.cpp performs best on 16kHz mono 16-bit PCM WAV.
      options?.signal?.throwIfAborted();
      const ffResult = await runCommand(
        this.config.ffmpegPath,
        [
          "-y",
          "-loglevel",
          "error",
          "-i",
          audioFilePath,
          "-vn",
          "-ar",
          "16000",
          "-ac",
          "1",
          "-c:a",
          "pcm_s16le",
          wavPath,
        ],
        {
          timeoutMs: Math.min(this.config.timeoutMs, 120_000),
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        },
      );

      if (ffResult.exitCode !== 0) {
        throw new AppError(
          "TRANSCRIPTION_FAILED",
          `ffmpeg failed to convert audio for transcription: ${ffResult.stderr.trim().slice(0, 400)}`,
          502,
        );
      }

      const language = options?.language?.trim() || this.config.language;
      const whisperArgs = [
        "-m",
        this.config.modelPath,
        "-f",
        wavPath,
        "-l",
        language,
        "-t",
        String(this.config.threads),
        "-nt",
        "-np",
        "-otxt",
        "-of",
        outPrefix,
      ];

      options?.signal?.throwIfAborted();
      const whisperResult = await runCommand(this.config.binaryPath, whisperArgs, {
        timeoutMs: this.config.timeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });

      if (whisperResult.exitCode !== 0) {
        throw new AppError(
          "TRANSCRIPTION_FAILED",
          `whisper-cli exited with code ${whisperResult.exitCode}: ${whisperResult.stderr.trim().slice(0, 400)}`,
          502,
        );
      }

      const txtPath = `${outPrefix}.txt`;
      const rawText = existsSync(txtPath)
        ? await readFile(txtPath, "utf8")
        : whisperResult.stdout;

      return rawText
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      if (err instanceof AppError) throw err;
      throw new AppError(
        "TRANSCRIPTION_FAILED",
        `Local Whisper transcription failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
        { cause: err },
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
}
