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

function parseIpv6Groups(ip: string): number[] | undefined {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized.includes(":")) return undefined;
  // Reject zone IDs or triple colons
  if (normalized.includes("%") || normalized.includes(":::")) return undefined;

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSegment = (segment: string, allowIpv4Tail: boolean): number[] | undefined => {
    if (segment === "") return [];
    const parts = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const isLast = i === parts.length - 1;
      if (allowIpv4Tail && isLast && part.includes(".")) {
        if (!isValidIpv4(part)) return undefined;
        const octets = part.split(".").map(Number) as [number, number, number, number];
        groups.push(((octets[0] << 8) | octets[1]) >>> 0);
        groups.push(((octets[2] << 8) | octets[3]) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]!, true);
    return groups && groups.length === 8 ? groups : undefined;
  }

  const left = parseSegment(doubleColonParts[0]!, false);
  const right = parseSegment(doubleColonParts[1]!, true);
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing <= 0) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isValidIpv6(ip: string): boolean {
  return parseIpv6Groups(ip) !== undefined;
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
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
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

  if (parsed.username !== "" || parsed.password !== "") {
    throw new AppError(
      "INVALID_URL",
      "URLs with embedded credentials are not allowed.",
      400,
    );
  }

  return parsed;
}

export function classifyUrl(url: URL): UrlSourceKind {
  if (url.port !== "") {
    return "web";
  }
  const host = normalizedHostname(url);
  if (YOUTUBE_HOSTS.has(host)) {
    if (/^\/redirect(?:\/|$)/i.test(url.pathname)) {
      return "web";
    }
    return "youtube";
  }
  if (INSTAGRAM_HOSTS.has(host)) {
    return "instagram";
  }
  return "web";
}

function isPrivateIpv4Octets(a: number, b: number, c: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  return isPrivateIpv4Octets(a, b, c);
}

function isPrivateEmbeddedIpv4(hi: number, lo: number): boolean {
  const a = (hi >> 8) & 0xff;
  const b = hi & 0xff;
  const c = (lo >> 8) & 0xff;
  return isPrivateIpv4Octets(a, b, c);
}

function isPrivateIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // ::/96 (unspecified ::, loopback ::1, and deprecated IPv4-compatible ::w.x.y.z)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateEmbeddedIpv4(g6, g7);
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateEmbeddedIpv4(g6, g7);
  }
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateEmbeddedIpv4(g6, g7);
    }
    if (g2 === 0x0001) {
      return true;
    }
  }
  // Discard-only 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Teredo 2001:0000::/32
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // Benchmarking 2001:2::/48
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return true;
  // ORCHID / ORCHIDv2 2001:10::/28 and 2001:20::/28
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true;
  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 6to4 2002::/16 (embeds IPv4 address in g1..g2)
  if (g0 === 0x2002) {
    return isPrivateEmbeddedIpv4(g1, g2);
  }
  // Unique local addresses fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;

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
