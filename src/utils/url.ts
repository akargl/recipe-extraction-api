import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AppError } from "../errors.js";

export type UrlSourceKind = "youtube" | "instagram" | "web";

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

const INSTAGRAM_HOSTS = new Set([
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
  "instagr.am",
  "www.instagr.am",
]);

const TRACKING_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igsh",
  "igshid",
  "ig_rid",
  "si",
  "ref_src",
  "ref_url",
  "spm",
  "ttclid",
  "twclid",
  "yclid",
  "_ga",
  "_gl",
]);

function normalizedHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function extractYouTubeVideoId(url: URL): string | undefined {
  const host = normalizedHostname(url);
  if (host === "youtu.be" || host === "www.youtu.be") {
    const match = /^\/([^/]+)\/?$/.exec(url.pathname);
    return match?.[1]?.trim() || undefined;
  }

  if (url.pathname === "/watch" || url.pathname === "/watch/") {
    const videoId = url.searchParams.get("v")?.trim();
    return videoId || undefined;
  }

  const pathMatch = /^\/(?:shorts|embed|live|v)\/([^/]+)\/?$/.exec(url.pathname);
  return pathMatch?.[1]?.trim() || undefined;
}

function normalizeUrlCore(url: URL, options: { stripTrailingSlash: boolean }): string {
  const kind = classifyUrl(url);

  if (kind === "youtube") {
    const videoId = extractYouTubeVideoId(url);
    if (videoId) {
      const canonical = new URL("https://www.youtube.com/watch");
      canonical.searchParams.set("v", videoId);
      return canonical.href;
    }
  }

  if (kind === "instagram" && !/^\/share\//i.test(url.pathname)) {
    const match = /^\/(?:[^/]+\/)?(p|reel|reels|tv)\/([^/]+)\/?$/i.exec(url.pathname);
    if (match?.[1] && match[2]) {
      const rawKind = match[1].toLowerCase();
      const normalizedKind = rawKind === "reels" ? "reel" : rawKind;
      return `https://www.instagram.com/${normalizedKind}/${match[2]}/`;
    }
  }

  const normalized = new URL(url.href);
  normalized.hash = "";

  const keptParams: Array<[string, string]> = [];
  for (const [key, value] of normalized.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lowerKey)) {
      continue;
    }
    keptParams.push([key, value]);
  }

  keptParams.sort((a, b) => {
    const keyCmp = a[0].localeCompare(b[0]);
    return keyCmp !== 0 ? keyCmp : a[1].localeCompare(b[1]);
  });

  normalized.search = "";
  for (const [key, value] of keptParams) {
    normalized.searchParams.append(key, value);
  }

  if (normalized.pathname.length > 1) {
    normalized.pathname = options.stripTrailingSlash
      ? normalized.pathname.replace(/\/+$/, "") || "/"
      : normalized.pathname.replace(/\/{2,}$/, "/");
  }

  return normalized.href;
}

/**
 * Produces a clean, canonical source URL string suitable for API responses and recipe provenance.
 * Strips fragments and tracking parameters, sorts remaining query parameters, and normalizes
 * common YouTube and Instagram URL variants while preserving a webpage's trailing slash.
 */
export function canonicalizeSourceUrl(url: URL | string): string {
  const parsed = typeof url === "string" ? parseHttpUrl(url) : url;
  return normalizeUrlCore(parsed, { stripTrailingSlash: false });
}

/**
 * Best-effort wrapper around canonicalizeSourceUrl that returns the original value
 * if it is not a valid HTTP(S) URL.
 */
export function tryCanonicalizeSourceUrl(raw: string): string {
  try {
    return canonicalizeSourceUrl(raw);
  } catch {
    return raw;
  }
}

/**
 * Produces a canonical URL string suitable for persistent cache keys and job deduplication.
 * Applies canonical source URL normalization and strips trailing slashes on non-root web paths.
 */
export function normalizeUrlForCache(url: URL): string {
  return normalizeUrlCore(url, { stripTrailingSlash: true });
}

export function parseHttpUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AppError("INVALID_URL", `Invalid URL: "${raw}"`, 400);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError(
      "INVALID_URL",
      `Unsupported URL protocol "${parsed.protocol}". Only http and https are allowed.`,
      400,
    );
  }

  return parsed;
}

export function classifyUrl(url: URL): UrlSourceKind {
  const host = normalizedHostname(url);
  if (YOUTUBE_HOSTS.has(host)) {
    return "youtube";
  }
  if (INSTAGRAM_HOSTS.has(host)) {
    return "instagram";
  }
  return "web";
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::" || normalized === "::1") return true;
  // IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (isIP(mapped) === 4) {
      return isPrivateIpv4(mapped);
    }
  }
  // Unique local addresses fc00::/7 (fc.. / fd..)
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  // Link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab]/i.test(normalized)) return true;
  return false;
}

export function isPrivateIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

/**
 * Synchronous SSRF pre-check rejecting local hostnames and non-public literal IP addresses.
 */
export function assertPublicHostnameOrIp(url: URL): void {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new AppError("INVALID_URL", "Private or local network URLs are not allowed.", 400);
  }

  if (isIP(hostname) !== 0 && isPrivateIp(hostname)) {
    throw new AppError("INVALID_URL", "Private or local network IP addresses are not allowed.", 400);
  }
}

/**
 * Ensures the target URL does not resolve to loopback, link-local, or private network addresses.
 */
export async function assertPublicUrl(url: URL): Promise<void> {
  assertPublicHostnameOrIp(url);

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(hostname) !== 0) {
    return;
  }

  let records: Array<{ address: string }>;
  try {
    records = await lookup(hostname, { all: true });
  } catch (err) {
    throw new AppError("FETCH_FAILED", `Could not resolve hostname "${hostname}".`, 502, {
      cause: err,
    });
  }

  if (records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new AppError("INVALID_URL", "Target hostname resolves to a non-public IP address.", 400);
  }
}
