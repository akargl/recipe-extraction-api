import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import type { RecipeSourceMetadata, SchemaOrgRecipe } from "../schema/recipe.js";
import type { Transcriber } from "../transcription/types.js";
import type { ExtractionResult } from "./types.js";
import type { MediaDownloader, VideoMetadata } from "./ytdlp.js";

export interface VideoExtractOptions {
  language?: string;
}

const MIN_USEFUL_TEXT_CHARS = 20;

function toSourceMetadata(url: URL, video: VideoMetadata): RecipeSourceMetadata {
  const meta: RecipeSourceMetadata = {
    url: video.webpageUrl ?? url.href,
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
    const metadata = await this.downloader.fetchMetadata(url.href);
    const sourceMeta = toSourceMetadata(url, metadata);
    const sourceUrl = sourceMeta.url ?? url.href;

    let partialDescriptionRecipe: SchemaOrgRecipe | undefined;

    // Step 1: Try extracting directly from the caption / description text.
    if (metadata.description && metadata.description.trim().length >= MIN_USEFUL_TEXT_CHARS) {
      const descriptionAssessment = await this.llmExtractor.extract({
        content: metadata.description,
        inputKind: "video-description",
        metadata: sourceMeta,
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
      const subDir = await mkdtemp(join(tmpdir(), "recipe-subs-"));
      try {
        const subtitleText = await this.downloader.downloadSubtitles(
          url.href,
          metadata,
          subDir,
          options?.language,
        );
        if (subtitleText && subtitleText.length >= MIN_USEFUL_TEXT_CHARS) {
          const combined = buildCombinedTranscriptInput(metadata.description, subtitleText);
          const subAssessment = await this.llmExtractor.extract({
            content: combined,
            inputKind: "video-transcript",
            metadata: sourceMeta,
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
    const audioDir = await mkdtemp(join(tmpdir(), "recipe-audio-"));
    try {
      const audioPath = await this.downloader.downloadAudio(url.href, audioDir);
      const transcribeOpts = options?.language ? { language: options.language } : undefined;
      const transcript = await this.transcriber.transcribe(audioPath, transcribeOpts);

      if (transcript.length >= MIN_USEFUL_TEXT_CHARS) {
        const combined = buildCombinedTranscriptInput(metadata.description, transcript);
        const audioAssessment = await this.llmExtractor.extract({
          content: combined,
          inputKind: "video-transcript",
          metadata: sourceMeta,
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
