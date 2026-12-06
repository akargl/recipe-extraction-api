import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../errors.js";
import { runCommand } from "../utils/exec.js";
import { parseSubtitleContent } from "./subtitles.js";

export interface VideoMetadata {
  title?: string;
  description?: string;
  uploader?: string;
  channel?: string;
  thumbnail?: string;
  webpageUrl?: string;
  language?: string;
  duration?: number;
  subtitles: string[];
  automaticCaptions: string[];
}

export interface MediaDownloader {
  fetchMetadata(url: string, signal?: AbortSignal): Promise<VideoMetadata>;
  downloadSubtitles(
    url: string,
    metadata: VideoMetadata,
    workDir: string,
    preferredLanguage?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  downloadAudio(url: string, workDir: string, signal?: AbortSignal): Promise<string>;
}

export interface YtDlpConfig {
  binaryPath: string;
  timeoutMs: number;
  cookiesFile?: string;
  cookiesFromBrowser?: string;
}

interface RawYtDlpJson {
  title?: unknown;
  description?: unknown;
  uploader?: unknown;
  channel?: unknown;
  thumbnail?: unknown;
  webpage_url?: unknown;
  language?: unknown;
  duration?: unknown;
  subtitles?: Record<string, unknown>;
  automatic_captions?: Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function selectSubtitleTrack(
  available: string[],
  preferredLanguage?: string,
  videoLanguage?: string,
): string | undefined {
  const usable = available.filter((lang) => lang !== "live_chat");
  if (usable.length === 0) return undefined;

  const findMatch = (target: string | undefined): string | undefined => {
    if (!target) return undefined;
    const lower = target.toLowerCase();
    // Prefer exact original track (e.g. en-orig), then exact match, then base language prefix.
    return (
      usable.find((l) => l.toLowerCase() === `${lower}-orig`) ??
      usable.find((l) => l.toLowerCase() === lower) ??
      usable.find((l) => l.toLowerCase().startsWith(`${lower}-`))
    );
  };

  return (
    findMatch(preferredLanguage) ??
    findMatch(videoLanguage) ??
    usable.find((l) => l.toLowerCase().endsWith("-orig")) ??
    findMatch("en") ??
    usable[0]
  );
}

export class YtDlpDownloader implements MediaDownloader {
  constructor(private readonly config: YtDlpConfig) {}

  private baseArgs(): string[] {
    const args = ["--no-warnings", "--no-playlist"];
    if (this.config.cookiesFile) {
      args.push("--cookies", this.config.cookiesFile);
    } else if (this.config.cookiesFromBrowser) {
      args.push("--cookies-from-browser", this.config.cookiesFromBrowser);
    }
    return args;
  }

  async fetchMetadata(url: string, signal?: AbortSignal): Promise<VideoMetadata> {
    const result = await runCommand(
      this.config.binaryPath,
      [...this.baseArgs(), "--dump-single-json", "--skip-download", url],
      {
        timeoutMs: this.config.timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      },
    );

    if (result.exitCode !== 0) {
      throw new AppError(
        "VIDEO_EXTRACTION_FAILED",
        `yt-dlp failed to fetch metadata: ${result.stderr.trim().slice(0, 400)}`,
        502,
      );
    }

    let raw: RawYtDlpJson;
    try {
      raw = JSON.parse(result.stdout) as RawYtDlpJson;
    } catch (err) {
      throw new AppError("VIDEO_EXTRACTION_FAILED", "yt-dlp returned invalid JSON metadata.", 502, {
        cause: err,
      });
    }

    const title = asNonEmptyString(raw.title);
    const description = asNonEmptyString(raw.description);
    const uploader = asNonEmptyString(raw.uploader);
    const channel = asNonEmptyString(raw.channel);
    const thumbnail = asNonEmptyString(raw.thumbnail);
    const webpageUrl = asNonEmptyString(raw.webpage_url);
    const language = asNonEmptyString(raw.language);

    const metadata: VideoMetadata = {
      subtitles: raw.subtitles ? Object.keys(raw.subtitles) : [],
      automaticCaptions: raw.automatic_captions ? Object.keys(raw.automatic_captions) : [],
    };
    if (title !== undefined) metadata.title = title;
    if (description !== undefined) metadata.description = description;
    if (uploader !== undefined) metadata.uploader = uploader;
    if (channel !== undefined) metadata.channel = channel;
    if (thumbnail !== undefined) metadata.thumbnail = thumbnail;
    if (webpageUrl !== undefined) metadata.webpageUrl = webpageUrl;
    if (language !== undefined) metadata.language = language;
    if (typeof raw.duration === "number") metadata.duration = raw.duration;

    return metadata;
  }

  async downloadSubtitles(
    url: string,
    metadata: VideoMetadata,
    workDir: string,
    preferredLanguage?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const manualLang = selectSubtitleTrack(
      metadata.subtitles,
      preferredLanguage,
      metadata.language,
    );
    const autoLang = manualLang
      ? undefined
      : selectSubtitleTrack(metadata.automaticCaptions, preferredLanguage, metadata.language);

    const chosenLang = manualLang ?? autoLang;
    if (!chosenLang) return undefined;

    const subFlag = manualLang ? "--write-subs" : "--write-auto-subs";
    const result = await runCommand(
      this.config.binaryPath,
      [
        ...this.baseArgs(),
        "--skip-download",
        subFlag,
        "--sub-langs",
        chosenLang,
        "--sub-format",
        "json3/vtt/srt/best",
        "-o",
        join(workDir, "sub.%(ext)s"),
        url,
      ],
      {
        timeoutMs: this.config.timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      },
    );

    if (result.exitCode !== 0) {
      return undefined;
    }

    const files = await readdir(workDir);
    const subFile =
      files.find((f) => f.endsWith(".json3")) ??
      files.find((f) => f.endsWith(".vtt")) ??
      files.find((f) => f.endsWith(".srt"));

    if (!subFile) return undefined;

    const content = await readFile(join(workDir, subFile), "utf8");
    const parsed = parseSubtitleContent(subFile, content);
    return parsed.length > 0 ? parsed : undefined;
  }

  async downloadAudio(url: string, workDir: string, signal?: AbortSignal): Promise<string> {
    const result = await runCommand(
      this.config.binaryPath,
      [
        ...this.baseArgs(),
        "-f",
        "bestaudio/best",
        "-o",
        join(workDir, "media.%(ext)s"),
        url,
      ],
      {
        timeoutMs: this.config.timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      },
    );

    if (result.exitCode !== 0) {
      throw new AppError(
        "VIDEO_EXTRACTION_FAILED",
        `yt-dlp failed to download audio: ${result.stderr.trim().slice(0, 400)}`,
        502,
      );
    }

    const files = await readdir(workDir);
    const mediaFile = files.find((f) => f.startsWith("media.") && !f.endsWith(".part"));
    if (!mediaFile) {
      throw new AppError("VIDEO_EXTRACTION_FAILED", "yt-dlp produced no audio file.", 502);
    }

    return join(workDir, mediaFile);
  }
}
