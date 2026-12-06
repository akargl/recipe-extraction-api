import { AppError } from "../errors.js";
import { assertPublicUrl, parseHttpUrl } from "./url.js";

export interface FetchHtmlOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface FetchedPage {
  html: string;
  finalUrl: string;
  contentType: string;
}

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9,de;q=0.8",
  "Cache-Control": "no-cache",
};

function looksLikeBotChallenge(status: number, headers: Headers, bodyPreview: string): boolean {
  const cfMitigated = headers.get("cf-mitigated")?.toLowerCase();
  if (cfMitigated === "challenge") return true;

  if (status === 403 || status === 429 || status === 503) {
    const lower = bodyPreview.toLowerCase();
    if (
      lower.includes("challenges.cloudflare.com") ||
      lower.includes("cf-browser-verification") ||
      lower.includes("<title>just a moment...</title>") ||
      lower.includes("attention required! | cloudflare") ||
      lower.includes("verify you are human") ||
      lower.includes("captcha") ||
      lower.includes("datadome") ||
      lower.includes("perimeterx")
    ) {
      return true;
    }
  }

  return false;
}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AppError(
          "FETCH_FAILED",
          `Response body exceeded maximum allowed size of ${maxBytes} bytes.`,
          502,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

/**
 * Fetches an HTML document safely with manual redirect handling (so every hop is SSRF-checked),
 * strict size limits, timeout enforcement, and anti-bot challenge detection.
 */
export async function fetchHtmlPage(
  initialUrl: URL,
  options: FetchHtmlOptions,
): Promise<FetchedPage> {
  const maxRedirects = options.maxRedirects ?? 5;
  let currentUrl = initialUrl;

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    options.signal?.throwIfAborted();
    await assertPublicUrl(currentUrl);

    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const requestSignal =
      options.signal !== undefined
        ? AbortSignal.any([timeoutSignal, options.signal])
        : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        headers: BROWSER_HEADERS,
        redirect: "manual",
        signal: requestSignal,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      const message =
        err instanceof Error && err.name === "TimeoutError"
          ? `Fetching "${currentUrl.href}" timed out after ${options.timeoutMs}ms.`
          : `Failed to fetch "${currentUrl.href}".`;
      throw new AppError("FETCH_FAILED", message, 502, { cause: err });
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) {
        throw new AppError("FETCH_FAILED", "Received redirect without Location header.", 502);
      }
      if (redirects === maxRedirects) {
        throw new AppError("FETCH_FAILED", "Too many redirects while fetching URL.", 502);
      }
      currentUrl = parseHttpUrl(new URL(location, currentUrl).href);
      continue;
    }

    const body = await readBodyWithLimit(response, options.maxBytes);
    const preview = body.slice(0, 4096);

    if (looksLikeBotChallenge(response.status, response.headers, preview)) {
      throw new AppError(
        "FETCH_BLOCKED",
        `Target website "${currentUrl.hostname}" blocked automated access with an anti-bot challenge (HTTP ${response.status}). Copy the recipe text and submit it via the plain-text input instead.`,
        502,
        { details: { status: response.status, host: currentUrl.hostname } },
      );
    }

    if (!response.ok) {
      throw new AppError(
        "FETCH_FAILED",
        `Target website returned HTTP ${response.status} (${response.statusText || "error"}).`,
        502,
        { details: { status: response.status, host: currentUrl.hostname } },
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (
      contentType.length > 0 &&
      !contentType.includes("text/html") &&
      !contentType.includes("application/xhtml+xml") &&
      !contentType.includes("text/plain")
    ) {
      throw new AppError(
        "FETCH_FAILED",
        `Unsupported content type "${contentType}" from "${currentUrl.hostname}".`,
        422,
      );
    }

    return {
      html: body,
      finalUrl: currentUrl.href,
      contentType,
    };
  }

  throw new AppError("FETCH_FAILED", "Too many redirects while fetching URL.", 502);
}
