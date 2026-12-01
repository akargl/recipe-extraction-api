import type { AppConfig } from "../config.js";
import { OpenAiWhisperTranscriber } from "./openai-whisper.js";
import type { Transcriber } from "./types.js";
import { WhisperCliTranscriber } from "./whisper-cli.js";

export function createTranscriber(
  transcriptionConfig: AppConfig["transcription"],
  mediaConfig: AppConfig["media"],
): Transcriber {
  switch (transcriptionConfig.provider) {
    case "whisper-cli":
      return new WhisperCliTranscriber({
        ...transcriptionConfig.whisperCli,
        ffmpegPath: mediaConfig.ffmpegPath,
      });
    case "openai":
      return new OpenAiWhisperTranscriber(transcriptionConfig.openai);
  }
}
