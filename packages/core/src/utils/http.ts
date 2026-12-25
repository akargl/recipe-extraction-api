import { AppError } from "../errors.js";
import { assertPublicUrl, parseHttpUrl, type HostnameLookup } from "./url.js";

export interface FetchHtmlOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  lookupHostname?: HostnameLookup;
  fetchImpl?: typeof fetch;
}

export interface FetchedPage {
  html: string;
  finalUrl: string;
  contentType: string;
}

export interface FetchedHtmlResponse {
  response: Response;
  finalUrl: string;
  contentType: string;
}

export const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9,de;q=0.8",
  "Cache-Control": "no-cache",
};

export function looksLikeBotChallenge(
  status: number,
  headers: Headers,
  bodyPreview: string,
): boolean {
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

function createDecoderForResponse(response: Response): TextDecoder {
  const contentType = response.headers.get("content-type") ?? "";
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  const label = match?.[1]?.trim();
  if (label && label.toLowerCase() !== "utf-8" && label.toLowerCase() !== "utf8") {
    try {
      return new TextDecoder(label, { fatal: false });
    } catch {
      // Unknown encoding label -> fall back to UTF-8.
    }
  }
  return new TextDecoder("utf-8", { fatal: false });
}

export async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(
        "FETCH_FAILED",
        `Response body exceeded maximum allowed size of ${maxBytes} bytes.`,
        502,
      );
    }
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const decoder = createDecoderForResponse(response);
  const parts: string[] = [];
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
      const decoded = decoder.decode(value, { stream: true });
      if (decoded.length > 0) {
        parts.push(decoded);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const tail = decoder.decode();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts.length === 1 ? parts[0]! : parts.join("");
}

/**
 * Fetches the final HTTP response with manual redirect handling (so every hop is SSRF-checked)
 * without eagerly buffering the body into memory (suitable for streaming parsers like HTMLRewriter).
 */
export async function fetchHtmlResponse(
  initialUrl: URL,
  options: FetchHtmlOptions,
): Promise<FetchedHtmlResponse> {
  const maxRedirects = options.maxRedirects ?? 5;
  const fetchFn = options.fetchImpl ?? ((input, init) => fetch(input, init));
  let currentUrl = initialUrl;

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    options.signal?.throwIfAborted();
    await assertPublicUrl(
      currentUrl,
      options.lookupHostname !== undefined ? { lookupHostname: options.lookupHostname } : undefined,
    );

    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const requestSignal =
      options.signal !== undefined
        ? AbortSignal.any([timeoutSignal, options.signal])
        : timeoutSignal;

    let response: Response;
    try {
      response = await fetchFn(currentUrl, {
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

    const contentType = response.headers.get("content-type") ?? "";
    return {
      response,
      finalUrl: currentUrl.href,
      contentType,
    };
  }

  throw new AppError("FETCH_FAILED", "Too many redirects while fetching URL.", 502);
}

/**
 * Validates HTTP status, bot-challenge markers, and content-type for an HTML fetch response.
 */
export function assertValidHtmlResponse(
  response: Response,
  finalUrl: string,
  bodyPreview: string,
): string {
  const host = new URL(finalUrl).hostname;
  if (looksLikeBotChallenge(response.status, response.headers, bodyPreview)) {
    throw new AppError(
      "FETCH_BLOCKED",
      `Target website "${host}" blocked automated access with an anti-bot challenge (HTTP ${response.status}). Copy the recipe text and submit it via the plain-text input instead.`,
      502,
      { details: { status: response.status, host } },
    );
  }

  if (!response.ok) {
    throw new AppError(
      "FETCH_FAILED",
      `Target website returned HTTP ${response.status} (${response.statusText || "error"}).`,
      502,
      { details: { status: response.status, host } },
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
      `Unsupported content type "${contentType}" from "${host}".`,
      422,
    );
  }

  return contentType;
}

/**
 * Fetches an HTML document safely with manual redirect handling (so every hop is SSRF-checked),
 * strict size limits, timeout enforcement, and anti-bot challenge detection.
 */
export async function fetchHtmlPage(
  initialUrl: URL,
  options: FetchHtmlOptions,
): Promise<FetchedPage> {
  const { response, finalUrl } = await fetchHtmlResponse(initialUrl, options);

  // If the response already indicates an error, only read a small preview for bot-challenge detection.
  if (!response.ok) {
    const preview = await readPreviewSafe(response, 4096);
    assertValidHtmlResponse(response, finalUrl, preview);
  }

  let contentType: string;
  try {
    contentType = assertValidHtmlResponse(response, finalUrl, "");
  } catch (err) {
    await response.body?.cancel().catch(() => {});
    throw err;
  }
  const body = await readBodyWithLimit(response, options.maxBytes);
  const preview = body.slice(0, 4096);
  assertValidHtmlResponse(response, finalUrl, preview);

  return {
    html: body,
    finalUrl,
    contentType,
  };
}

async function readPreviewSafe(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    // Ignore read errors while collecting error body preview.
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
