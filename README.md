# Recipe Extraction API

TypeScript REST API built with [Hono](https://hono.dev/) that extracts recipes from websites, plain text, Instagram posts/reels, and YouTube videos and returns a [`https://schema.org/Recipe`](https://schema.org/Recipe) JSON-LD document.

## Extraction Pipelines

- **Websites** (`{ "url": "https://..." }`)
  1. Checks for existing `schema.org/Recipe` JSON-LD (including nested `@graph` and `@id` references) and returns it directly.
  2. Falls back to HTML Microdata (`itemtype="https://schema.org/Recipe"`).
  3. Falls back to extracting clean main-content text and parsing it with the configured LLM.
  4. Detects anti-bot challenges (e.g. Cloudflare 403 challenge pages) and returns `FETCH_BLOCKED` instead of hallucinating.
- **Plain text** (`{ "text": "..." }`)
  - Extracts directly with the configured LLM while preserving original language, exact ingredients/quantities, and instructions.
- **Instagram & YouTube** (`{ "url": "https://www.instagram.com/..." }` / `{ "url": "https://www.youtube.com/..." }`)
  1. Fetches metadata & description via `yt-dlp` and tries extracting from the caption/description first.
  2. If the description has no recipe or is incomplete (e.g. missing steps or ingredients), tries platform-provided subtitles/captions via `yt-dlp` (combining description + transcript).
  3. If no usable subtitles exist, downloads the audio track via `yt-dlp`, transcribes via local `whisper-cli` (`whisper.cpp`) or an OpenAI-compatible Whisper API, and extracts from description + transcript.

## Setup

Prerequisites:
- Node.js 22+ & `pnpm`
- `yt-dlp`, `ffmpeg`, and `whisper-cli` (`whisper.cpp`) for video/audio sources
- Ollama running locally (or an OpenAI-compatible / Anthropic API key)

```bash
pnpm install
cp .env.example .env
# Download multilingual Whisper model (~574 MB, needed for local audio transcription)
pnpm whisper:download
```

## Running

```bash
pnpm dev
# or build & start
pnpm build && pnpm start
```

## Endpoints

### `GET /health`
Returns server status and active LLM / transcription providers.

### `POST /extract/url`
Extract a recipe from a website, Instagram post/reel, or YouTube video:

```json
{ "url": "https://www.veganevibes.de/der-perfekte-vegane-gugelhupf/" }
```

Optional `language` hint for subtitle/audio transcription (defaults to auto-detect) and `skipCache` flag to bypass the persistent SQLite cache and force fresh processing:

```json
{ "url": "https://www.instagram.com/p/Df_ztIyOL-Y/", "language": "en", "skipCache": true }
```

Sending a `Cache-Control: no-cache` request header also bypasses the cache when `skipCache` is omitted. Successful fresh extractions update the cached entry for the URL.

### `POST /extract/text`
Extract a recipe from provided plain text:

```json
{ "text": "200g flour, 2 eggs, 250ml milk, pinch of salt. Whisk together and fry in butter." }
```

Response for both endpoints:
- `200 OK` with `Content-Type: application/ld+json; charset=utf-8` containing the `https://schema.org/Recipe` JSON-LD object.
- Response header `X-Extraction-Method` indicates how it was extracted (`json-ld`, `microdata`, `webpage-llm`, `text-llm`, `video-description-llm`, `video-subtitles-llm`, `video-audio-llm`).
- `POST /extract/url` also includes `X-Source-Url` and `X-Cache` (`HIT`, `MISS`, or `BYPASS` when caching is enabled).

## Configuration

See [`.env.example`](./.env.example). LLM provider handling uses the [Vercel AI SDK](https://ai-sdk.dev/) (`ai-sdk-ollama`, `@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`) and supports switching:
- `LLM_PROVIDER`: `ollama` (default, e.g. `qwen3.5:latest` or `gemma4:latest`), `openai` (any OpenAI-compatible endpoint: OpenAI, OpenRouter, Groq, Gemini, etc.), or `anthropic`.
- `TRANSCRIPTION_PROVIDER`: `whisper-cli` (local `whisper.cpp`, default) or `openai` (OpenAI Whisper, Groq Whisper, or local `whisper-server`).
- `CACHE_ENABLED`, `CACHE_DB_PATH`, `CACHE_TTL_MS`: persistent SQLite URL → recipe cache (`./data/recipe-cache.sqlite` by default, no expiration unless `CACHE_TTL_MS > 0`).
