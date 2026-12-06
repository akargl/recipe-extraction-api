export interface TranscribeOptions {
  language?: string;
  signal?: AbortSignal;
}

export interface Transcriber {
  readonly name: string;
  transcribe(audioFilePath: string, options?: TranscribeOptions): Promise<string>;
}
