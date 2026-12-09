import { AppError } from "../errors.js";

export type UrlSourceKind = "youtube" | "instagram" | "web";

export type HostnameLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export interface AssertPublicUrlOptions {
  lookupHostname?: HostnameLookup;
}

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

function isValidIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const num = Number(part);
    if (num < 0 || num > 255) return false;
  }
  return true;
}

function isValidIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized.includes(":")) return false;
  // Reject zone IDs or triple colons
  if (normalized.includes("%") || normalized.includes(":::")) return false;

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return false;

  const parseGroups = (segment: string, allowIpv4Tail: boolean): number => {
    if (segment === "") return 0;
    const groups = segment.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      const isLast = i === groups.length - 1;
      if (allowIpv4Tail && isLast && group.includes(".")) {
        if (!isValidIpv4(group)) return -1;
        count += 2;
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return -1;
        count += 1;
      }
    }
    return count;
  };

  if (doubleColonParts.length === 1) {
    return parseGroups(doubleColonParts[0]!, true) === 8;
  }

  const leftCount = parseGroups(doubleColonParts[0]!, false);
  const rightCount = parseGroups(doubleColonParts[1]!, true);
  if (leftCount < 0 || rightCount < 0) return false;
  return leftCount + rightCount < 8;
}

/**
 * Pure-JS replacement for `node:net`'s `isIP()` so URL validation works on both Node and Edge runtimes.
 */
export function detectIpVersion(address: string): 0 | 4 | 6 {
  if (isValidIpv4(address)) return 4;
  if (isValidIpv6(address)) return 6;
  return 0;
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
  // IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (detectIpVersion(mapped) === 4) {
      return isPrivateIpv4(mapped);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch?.[1] && hexMatch[2]) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const lo = Number.parseInt(hexMatch[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(dotted);
    }
  }
  // Unique local addresses fc00::/7 (fc.. / fd..)
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  // Link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab]/i.test(normalized)) return true;
  // Multicast ff00::/8
  if (normalized.startsWith("ff")) return true;
  return false;
}

export function isPrivateIp(address: string): boolean {
  const family = detectIpVersion(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

/**
 * Synchronous SSRF pre-check rejecting local hostnames and non-public literal IP addresses.
 */
export function assertPublicHostnameOrIp(url: URL): void {
  const hostname = normalizedHostname(url);
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new AppError("INVALID_URL", "Private or local network URLs are not allowed.", 400);
  }

  if (detectIpVersion(hostname) !== 0 && isPrivateIp(hostname)) {
    throw new AppError("INVALID_URL", "Private or local network IP addresses are not allowed.", 400);
  }
}

/**
 * Ensures the target URL does not target loopback, link-local, or private network addresses.
 * When `options.lookupHostname` is supplied (e.g. Node DNS), also verifies resolved IP addresses.
 */
export async function assertPublicUrl(
  url: URL,
  options?: AssertPublicUrlOptions,
): Promise<void> {
  assertPublicHostnameOrIp(url);

  const hostname = normalizedHostname(url);
  if (detectIpVersion(hostname) !== 0) {
    return;
  }

  if (!options?.lookupHostname) {
    return;
  }

  let records: Array<{ address: string }>;
  try {
    records = await options.lookupHostname(hostname);
  } catch (err) {
    throw new AppError("FETCH_FAILED", `Could not resolve hostname "${hostname}".`, 502, {
      cause: err,
    });
  }

  if (records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new AppError("INVALID_URL", "Target hostname resolves to a non-public IP address.", 400);
  }
}
