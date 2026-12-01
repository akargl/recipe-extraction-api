export interface TranscribeOptions {
  language?: string;
}

export interface Transcriber {
  readonly name: string;
  transcribe(audioFilePath: string, options?: TranscribeOptions): Promise<string>;
}
