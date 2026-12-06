import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import type { RecipeSourceMetadata, SchemaOrgRecipe } from "../schema/recipe.js";
import type { Transcriber } from "../transcription/types.js";
import {
  assertPublicHostnameOrIp,
  canonicalizeSourceUrl,
  classifyUrl,
  parseHttpUrl,
} from "../utils/url.js";
import type { ExtractionResult, StageCallback } from "./types.js";
import type { MediaDownloader, VideoMetadata } from "./ytdlp.js";

export interface VideoExtractOptions {
  language?: string;
  onStage?: StageCallback;
  signal?: AbortSignal;
}

const MIN_USEFUL_TEXT_CHARS = 20;

function resolveCanonicalVideoUrl(url: URL, video: VideoMetadata): string {
  if (video.webpageUrl !== undefined) {
    try {
      const parsedCandidate = parseHttpUrl(video.webpageUrl);
      assertPublicHostnameOrIp(parsedCandidate);
      if (
        !parsedCandidate.username &&
        !parsedCandidate.password &&
        classifyUrl(parsedCandidate) === classifyUrl(url)
      ) {
        return canonicalizeSourceUrl(parsedCandidate);
      }
    } catch {
      // Ignore malformed, non-HTTP, or non-public metadata URLs and fall back to submitted URL.
    }
  }
  return canonicalizeSourceUrl(url);
}

function toSourceMetadata(sourceUrl: string, video: VideoMetadata): RecipeSourceMetadata {
  const meta: RecipeSourceMetadata = {
    url: sourceUrl,
  };
  if (video.title !== undefined) meta.title = video.title;
  if (video.thumbnail !== undefined) meta.image = video.thumbnail;
  const author = video.channel ?? video.uploader;
  if (author !== undefined) meta.author = author;
  return meta;
}

function buildCombinedTranscriptInput(
  description: string | undefined,
  transcript: string,
): string {
  const parts: string[] = [];
  if (description && description.trim().length > 0) {
    parts.push(`Video caption / description:\n${description.trim()}`);
  }
  parts.push(`Video audio transcript:\n${transcript.trim()}`);
  return parts.join("\n\n---\n\n");
}

export class VideoRecipeExtractor {
  constructor(
    private readonly downloader: MediaDownloader,
    private readonly transcriber: Transcriber,
    private readonly llmExtractor: LlmRecipeExtractor,
  ) {}

  async extract(url: URL, options?: VideoExtractOptions): Promise<ExtractionResult> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    options?.onStage?.("fetching_metadata", "Fetching video metadata");
    const metadata = await this.downloader.fetchMetadata(url.href, signal);
    const sourceUrl = resolveCanonicalVideoUrl(url, metadata);
    const sourceMeta = toSourceMetadata(sourceUrl, metadata);

    let partialDescriptionRecipe: SchemaOrgRecipe | undefined;

    // Step 1: Try extracting directly from the caption / description text.
    if (metadata.description && metadata.description.trim().length >= MIN_USEFUL_TEXT_CHARS) {
      signal?.throwIfAborted();
      options?.onStage?.("extracting_recipe", "Extracting recipe from video description");
      const descriptionAssessment = await this.llmExtractor.extract({
        content: metadata.description,
        inputKind: "video-description",
        metadata: sourceMeta,
        ...(signal !== undefined ? { signal } : {}),
      });

      if (descriptionAssessment.hasRecipe && descriptionAssessment.recipe) {
        if (descriptionAssessment.isComplete) {
          return {
            recipe: descriptionAssessment.recipe,
            method: "video-description-llm",
            sourceUrl,
          };
        }
        // Keep partial recipe (e.g. ingredients only) as fallback if transcription adds nothing.
        partialDescriptionRecipe = descriptionAssessment.recipe;
      }
    }

    // Step 2: Try platform-provided subtitles / captions before downloading audio.
    const hasPlatformSubs =
      metadata.subtitles.length > 0 || metadata.automaticCaptions.length > 0;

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
        if (subtitleText && subtitleText.length >= MIN_USEFUL_TEXT_CHARS) {
          signal?.throwIfAborted();
          options?.onStage?.("extracting_recipe", "Extracting recipe from video subtitles");
          const combined = buildCombinedTranscriptInput(metadata.description, subtitleText);
          const subAssessment = await this.llmExtractor.extract({
            content: combined,
            inputKind: "video-transcript",
            metadata: sourceMeta,
            ...(signal !== undefined ? { signal } : {}),
          });
          if (subAssessment.hasRecipe && subAssessment.recipe) {
            return {
              recipe: subAssessment.recipe,
              method: "video-subtitles-llm",
              sourceUrl,
            };
          }
        }
      } finally {
        await rm(subDir, { recursive: true, force: true });
      }
    }

    // Step 3: Download audio track and transcribe with Whisper, then extract via LLM.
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

      if (transcript.length >= MIN_USEFUL_TEXT_CHARS) {
        signal?.throwIfAborted();
        options?.onStage?.("extracting_recipe", "Extracting recipe from audio transcript");
        const combined = buildCombinedTranscriptInput(metadata.description, transcript);
        const audioAssessment = await this.llmExtractor.extract({
          content: combined,
          inputKind: "video-transcript",
          metadata: sourceMeta,
          ...(signal !== undefined ? { signal } : {}),
        });
        if (audioAssessment.hasRecipe && audioAssessment.recipe) {
          return {
            recipe: audioAssessment.recipe,
            method: "video-audio-llm",
            sourceUrl,
          };
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      // If we already recovered a partial recipe from the description, return it instead of failing.
      if (partialDescriptionRecipe) {
        return {
          recipe: partialDescriptionRecipe,
          method: "video-description-llm",
          sourceUrl,
        };
      }
      throw err;
    } finally {
      await rm(audioDir, { recursive: true, force: true });
    }

    if (partialDescriptionRecipe) {
      return {
        recipe: partialDescriptionRecipe,
        method: "video-description-llm",
        sourceUrl,
      };
    }

    throw new AppError(
      "NO_RECIPE_FOUND",
      "Could not extract a recipe from the video description or audio transcript.",
      422,
    );
  }
}
