import { AppError } from "../errors.js";
import type { LlmRecipeExtractor } from "../llm/recipe-extractor.js";
import type { RecipeSourceMetadata, SchemaOrgRecipe } from "../schema/recipe.js";
import {
  assertPublicHostnameOrIp,
  canonicalizeSourceUrl,
  classifyUrl,
  parseHttpUrl,
} from "../utils/url.js";
import type { VideoMetadata, VideoSourceProvider, VideoTranscript } from "../video/types.js";
import type { ExtractionResult, StageCallback } from "./types.js";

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
    private readonly videoProvider: VideoSourceProvider,
    private readonly llmExtractor: LlmRecipeExtractor,
  ) {}

  async extract(url: URL, options?: VideoExtractOptions): Promise<ExtractionResult> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    options?.onStage?.("fetching_metadata", "Fetching video metadata");
    const metadata = await this.videoProvider.fetchMetadata(url, {
      ...(options?.onStage !== undefined ? { onStage: options.onStage } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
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

    // Step 2: Acquire transcript via the configured video provider (captions first, then audio STT).
    try {
      signal?.throwIfAborted();
      const firstTranscript = await this.videoProvider.fetchTranscript(url, {
        metadata,
        mode: "auto",
        ...(options?.language !== undefined ? { language: options.language } : {}),
        ...(options?.onStage !== undefined ? { onStage: options.onStage } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });

      if (firstTranscript) {
        const extracted = await this.tryExtractFromTranscript(
          metadata.description,
          firstTranscript,
          sourceMeta,
          sourceUrl,
          options,
        );
        if (extracted) {
          return extracted;
        }

        // If platform subtitles/captions were too short or yielded no recipe, fall back to audio STT.
        if (firstTranscript.source === "subtitles") {
          signal?.throwIfAborted();
          const audioTranscript = await this.videoProvider.fetchTranscript(url, {
            metadata,
            mode: "audio",
            ...(options?.language !== undefined ? { language: options.language } : {}),
            ...(options?.onStage !== undefined ? { onStage: options.onStage } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });

          if (audioTranscript) {
            const audioExtracted = await this.tryExtractFromTranscript(
              metadata.description,
              audioTranscript,
              sourceMeta,
              sourceUrl,
              options,
            );
            if (audioExtracted) {
              return audioExtracted;
            }
          }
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

  private async tryExtractFromTranscript(
    description: string | undefined,
    transcript: VideoTranscript,
    sourceMeta: RecipeSourceMetadata,
    sourceUrl: string,
    options?: VideoExtractOptions,
  ): Promise<ExtractionResult | undefined> {
    const trimmed = transcript.text.trim();
    if (trimmed.length < MIN_USEFUL_TEXT_CHARS) {
      return undefined;
    }

    const signal = options?.signal;
    signal?.throwIfAborted();
    const isSubtitles = transcript.source === "subtitles";
    options?.onStage?.(
      "extracting_recipe",
      isSubtitles
        ? "Extracting recipe from video subtitles"
        : "Extracting recipe from audio transcript",
    );

    const combined = buildCombinedTranscriptInput(description, trimmed);
    const assessment = await this.llmExtractor.extract({
      content: combined,
      inputKind: "video-transcript",
      metadata: sourceMeta,
      ...(signal !== undefined ? { signal } : {}),
    });

    if (assessment.hasRecipe && assessment.recipe) {
      return {
        recipe: assessment.recipe,
        method: isSubtitles ? "video-subtitles-llm" : "video-audio-llm",
        sourceUrl,
      };
    }

    return undefined;
  }
}
