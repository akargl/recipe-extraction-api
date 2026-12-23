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
  1. Fetches metadata & description via the configured video provider (`yt-dlp` by default, or the [Importly](https://www.importly.io) API) and tries extracting from the caption/description first.
  2. If the description has no recipe or is incomplete (e.g. missing steps or ingredients), acquires platform-provided subtitles/captions (combining description + transcript).
  3. If no usable subtitles exist (or subtitles yield no recipe), transcribes audio via the configured provider (`yt-dlp` + local `whisper-cli` / OpenAI-compatible Whisper API, or Importly speech-to-text) and extracts from description + transcript.

## Monorepo Structure

This repository is a `pnpm` workspace maintaining both deployment targets from a single shared core:

- [`packages/core`](./packages/core) (`@recipe-extraction/core`): Web-standard domain logic (Zod schemas, LLM prompt/extractor, Importly API client, URL normalization, Web Crypto API key auth, and Hono HTTP routes) with zero `node:*` imports. Exports `@recipe-extraction/core/edge` without `hono-openapi` so Cloudflare bundles stay lean.
- [`apps/node`](./apps/node) (`@recipe-extraction/node`): Local / VPS Node.js server (`@hono/node-server`, a single `htmlparser2` parse per webpage, local `node:sqlite` cache/job queue, `yt-dlp`, `whisper-cli`, OpenAI Whisper, Ollama).
- [`apps/cloudflare`](./apps/cloudflare) (`@recipe-extraction/cloudflare`): Cloudflare Workers Free Tier deployment using **Cloudflare Workflows** (no Queues), **Cloudflare D1** (SQLite cache & job store), native streaming **`HTMLRewriter`** (Rust `lol-html`), Importly.io webhooks (with durable `step.sleep()` fallback), static `openapi.json`, and nightly Cron pruning.

## Setup (Local / VPS Node Runtime)

Prerequisites:
- Node.js 26.15.1+ (`nvm install`) & `pnpm` 12.30.1
- `yt-dlp`, `ffmpeg`, and `whisper-cli` (`whisper.cpp`) for local video/audio extraction (not required when `VIDEO_PROVIDER=importly`)
- Ollama running locally (or an OpenAI-compatible / Anthropic API key)

```bash
pnpm install
cp .env.example .env
# Download multilingual Whisper model (~574 MB, needed for local audio transcription)
pnpm whisper:download
```

## Running

```bash
# Local / VPS Node server
pnpm dev
# or build & start
pnpm build && pnpm start

# Cloudflare Workers local dev (requires apps/cloudflare/wrangler.toml and .dev.vars)
cp apps/cloudflare/wrangler.toml.example apps/cloudflare/wrangler.toml
cp apps/cloudflare/.dev.vars.example apps/cloudflare/.dev.vars
pnpm --filter @recipe-extraction/cloudflare db:migrate:local
pnpm cf:dev

# Deploy to Cloudflare Workers Free Tier
# 1. Create the D1 database once and paste the returned `database_id` into apps/cloudflare/wrangler.toml
pnpm --filter @recipe-extraction/cloudflare exec wrangler d1 create recipe-extraction-db
# 2. Configure required secrets (OPENAI_API_KEY / ANTHROPIC_API_KEY, IMPORTLY_API_KEY, API_KEYS, optional IMPORTLY_WEBHOOK_SECRET)
pnpm --filter @recipe-extraction/cloudflare exec wrangler secret put OPENAI_API_KEY
pnpm --filter @recipe-extraction/cloudflare exec wrangler secret put IMPORTLY_API_KEY
# 3. Apply D1 schema migrations and deploy
pnpm --filter @recipe-extraction/cloudflare db:migrate:remote
pnpm cf:deploy
```

### CI & Automatic Deploys

- **GitHub Actions CI ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)):** Runs `pnpm audit`, `pnpm build`, `pnpm typecheck`, `pnpm test`, and a Cloudflare Worker dry-run bundle check on every pull request and push to `main`. Branch protection on `main` requires the `Tests` check to pass before merging.
- **Cloudflare Workers Builds (native Git deploy from `main`):** Connect `recipe-extraction-api` in Cloudflare (**Workers & Pages → recipe-extraction-api → Settings → Build**) with:
  - **Production branch:** `main` (preview deploys disabled)
  - **Root directory:** `/`
  - **Build command:** `pnpm --filter @recipe-extraction/core build && pnpm --filter @recipe-extraction/cloudflare run cf:prepare`
  - **Deploy command:** `pnpm --filter @recipe-extraction/cloudflare run db:migrate:remote && pnpm --filter @recipe-extraction/cloudflare run deploy`
  - **Build watch paths (include):** `apps/cloudflare/**`, `packages/core/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`
  - **Build variables / secrets:**
    - `CLOUDFLARE_D1_DATABASE_ID` (required) — your D1 database UUID, injected into `apps/cloudflare/wrangler.toml.example` during builds so `apps/cloudflare/wrangler.toml` stays gitignored
    - `PUBLIC_BASE_URL` (optional) — your Worker's public URL for signed Importly webhooks
    - `IMPORTLY_MAX_COST_DOLLARS` (optional) — per-job Importly cost cap

### Cloudflare Free Tier Notes

- **10 ms CPU limit per invocation:** `apps/cloudflare` uses chained native Rust `HTMLRewriter` streams (zero JS DOM tree) plus Cloudflare Workflows step isolation so HTML parsing, Importly calls, and LLM schema validation each receive a fresh 10 ms CPU budget.
- **50 external subrequests limit:** Configure `PUBLIC_BASE_URL` and `IMPORTLY_WEBHOOK_SECRET` to enable signed Importly webhook callbacks (`POST /internal/webhooks/importly`) resuming `step.waitForEvent()` with zero polling subrequests; if omitted, Workflows fall back to durable `step.sleep()` polling (1 subrequest per Workflow step).
- **D1 write quota & SSE:** `D1RecipeCache` skips per-read `hit_count` updates to conserve D1's 100k writes/day free quota, and `GET /jobs/:id/events` polls D1 up to `JOBS_SSE_MAX_POLLS` (default `35`) before closing cleanly so browser `EventSource` clients auto-reconnect with `Last-Event-ID`.

## Authentication & Job Ownership

All `/jobs/*` endpoints support API key authentication (`GET /health`, `GET /openapi.json`, and `GET /docs` remain public):
- Configure `API_KEYS` as comma-separated `<keyId>:<secret>` pairs (secrets must be at least 16 characters and cannot contain `,`; surrounding whitespace is trimmed). When `API_KEYS` is set, authentication is enabled automatically (or enforce fail-closed startup with `AUTH_ENABLED=true`).
- Send the key via `Authorization: Bearer <secret>` or `X-API-Key: <secret>`.
- Optionally forward `X-User-Id: <end-user-id>` from your trusted backend to scope jobs and URL deduplication per end-user (`owner_id` = `key:<keyId>:user:<userId>`). Key holders are trusted to assert any `X-User-Id` (and when auth is disabled, `X-User-Id` is advisory only).
- `GET /jobs/:id`, `GET /jobs/:id/events`, and `DELETE /jobs/:id` enforce ownership and return `404 JOB_NOT_FOUND` for jobs belonging to another API key or `X-User-Id` (callers must forward the same `X-User-Id` used when submitting the job).
- Extracted public URL recipes stored in `recipe_cache` are shared across owners; plain-text extractions are never cached.

## Endpoints

### `GET /health`
Returns server status, active LLM / transcription providers, cache backend, and live job queue stats (configured per-lane concurrency, backpressure limits, and queued/running counts).

### `GET /openapi.json` & `GET /docs`
- `GET /openapi.json` serves the live OpenAPI 3.1.0 specification (also checked in at [`openapi.json`](./openapi.json); regenerate after API changes with `pnpm openapi:generate`).
- `GET /docs` serves interactive API documentation (Scalar API Reference) backed by `/openapi.json`.

### `POST /jobs/extract/url`
Submit a website, Instagram post/reel, or YouTube video URL for asynchronous recipe extraction:

```json
{ "url": "https://www.veganevibes.de/der-perfekte-vegane-gugelhupf/" }
```

Optional `language` hint for subtitle/audio transcription (defaults to auto-detect) and `skipCache` flag to bypass the persistent SQLite cache and force fresh processing:

```json
{ "url": "https://www.instagram.com/p/Df_ztIyOL-Y/", "language": "en", "skipCache": true }
```

Sending a `Cache-Control: no-cache` request header also bypasses the cache when `skipCache` is omitted. Successful fresh extractions update the cached entry for the URL.

Responses:
- **`200 OK` (immediate cache hit):** When caching is enabled and the URL is already cached (and not bypassed), returns immediately without queueing (`X-Cache: HIT`, `X-Extraction-Method`, `X-Source-Url`):
  ```json
  {
    "status": "completed",
    "stage": "completed",
    "sourceUrl": "https://...",
    "result": {
      "recipe": { "@context": "https://schema.org", "@type": "Recipe", "...": "..." },
      "method": "json-ld",
      "sourceUrl": "https://...",
      "cacheStatus": "hit"
    }
  }
  ```
- **`202 Accepted` (queued / deduplicated):** Returns a job snapshot with `Location: /jobs/<id>`, `statusUrl`, `eventsUrl`, and normalized `sourceUrl` (which updates to the resolved canonical source URL upon completion if redirects, `<link rel="canonical">`, or video metadata resolve differently). Concurrent submissions of equivalent URLs by the same owner (API key + optional `X-User-Id`) coalesce onto that owner's active job (`X-Job-Deduplicated: true`); different API keys or `X-User-Id` values receive isolated job IDs so one user cannot read or cancel another's job.
- **`503 Service Unavailable` (`QUEUE_FULL`):** Returned with a `Retry-After` header when global or per-lane queue backpressure limits are reached.

### `POST /jobs/extract/text`
Submit plain text for asynchronous recipe extraction:

```json
{ "text": "200g flour, 2 eggs, 250ml milk, pinch of salt. Whisk together and fry in butter." }
```

Returns `202 Accepted` with `Location: /jobs/<id>` and the queued job snapshot (or `503 QUEUE_FULL` under backpressure).

### `GET /jobs/:id`
Poll the current state of an extraction job (`queued`, `running`, `completed`, `failed`, or `cancelled`), including its current pipeline `stage`, `queuePosition` (while queued), `sourceUrl` (for URL jobs), timestamps, and terminal `result` (containing the `https://schema.org/Recipe` JSON-LD document, `method`, canonical `sourceUrl` for URL jobs, and `cacheStatus`) or structured `error`.

### `GET /jobs/:id/events`
Server-Sent Events (`text/event-stream`) stream for real-time job updates:
- Emits an initial `snapshot` event (or immediate terminal event if already finished), followed by `stage` progress events (`fetching_page`, `fetching_metadata`, `downloading_subtitles`, `downloading_audio`, `transcribing_audio`, `extracting_recipe`) and a terminal `completed`, `failed`, or `cancelled` event before closing.
- Browser `EventSource` clients should call `eventSource.close()` on terminal events; if a browser auto-reconnects with `Last-Event-ID` after completion, the endpoint responds with `204 No Content` to stop reconnection loops.
- Emits periodic `: keepalive` comments to keep reverse proxies from timing out idle streams.

### `DELETE /jobs/:id`
Cancel a `queued` or `running` job (propagating `AbortSignal` to in-flight HTTP fetches, `yt-dlp`, `whisper-cli`, and LLM calls). Returns `200 OK` with the cancelled job snapshot (idempotent if already cancelled) or `409 Conflict` (`JOB_NOT_CANCELLABLE`) if already completed or failed.

## Configuration

See [`.env.example`](./.env.example). LLM provider handling uses the [Vercel AI SDK](https://ai-sdk.dev/) (`ai-sdk-ollama`, `@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`) and supports switching:
- `LLM_PROVIDER`: `ollama` (default, e.g. `qwen3.5:latest` or `gemma4:latest`), `openai` (any OpenAI-compatible endpoint: OpenAI, OpenRouter, Groq, Gemini, etc.), or `anthropic`.
- `VIDEO_PROVIDER`: `ytdlp` (default — local `yt-dlp` + `TRANSCRIPTION_PROVIDER`) or `importly` ([Importly API](https://www.importly.io) for remote video metadata and caption/AI transcription, configured via `IMPORTLY_API_KEY`, `IMPORTLY_BASE_URL`, `IMPORTLY_TRANSCRIBE_MODE`, `IMPORTLY_WAIT_SECONDS`, `IMPORTLY_POLL_INTERVAL_MS`, `IMPORTLY_TIMEOUT_MS`, `IMPORTLY_MAX_COST_DOLLARS`). Video providers implement the `VideoSourceProvider` (`VideoMetadataProvider` + `VideoTranscriptProvider`) interfaces in `src/video/`.
- `TRANSCRIPTION_PROVIDER`: `whisper-cli` (local `whisper.cpp`, default) or `openai` (OpenAI Whisper, Groq Whisper, or local `whisper-server`). Used when `VIDEO_PROVIDER=ytdlp`.
- `CACHE_ENABLED`, `CACHE_DB_PATH`, `CACHE_TTL_MS`: persistent SQLite URL → recipe cache (`./data/recipe-cache.sqlite` by default, no expiration unless `CACHE_TTL_MS > 0`).
- `AUTH_ENABLED`, `API_KEYS`: optional API key authentication (`<keyId>:<secret>` comma-separated list) protecting `/jobs/*` with per-key and optional `X-User-Id` job isolation.
- `JOBS_DB_PATH`, `JOBS_CONCURRENCY_TEXT`, `JOBS_CONCURRENCY_WEBPAGE`, `JOBS_CONCURRENCY_VIDEO`, `JOBS_MAX_QUEUE_SIZE`, `JOBS_MAX_QUEUE_SIZE_{TEXT,WEBPAGE,VIDEO}`, `JOBS_RETENTION_MS`, `JOBS_MAX_ATTEMPTS`, `JOBS_RETRY_AFTER_SECONDS`, `JOBS_SSE_HEARTBEAT_MS`: single-process SQLite-backed persistent job queue (behind async-capable `ExtractionJobQueue` / `JobQueueStore` interfaces for swapping to external brokers like BullMQ/Redis or pg-boss) with independent per-lane concurrency and backpressure.
