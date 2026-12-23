import { assertPublicHostnameOrIp, canonicalizeSourceUrl, parseHttpUrl } from "../utils/url.js";

function normalizeComparableHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .replace(/^(?:www|m|mobile|amp)\./, "");
}

function isSameSiteCanonical(pageUrl: URL, candidate: URL): boolean {
  if (candidate.username || candidate.password) {
    return false;
  }
  if (pageUrl.protocol === "https:" && candidate.protocol !== "https:") {
    return false;
  }
  if (candidate.port !== pageUrl.port) {
    return false;
  }
  const pageHost = pageUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const candidateHost = candidate.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (pageHost === candidateHost) {
    return true;
  }
  return normalizeComparableHost(pageHost) === normalizeComparableHost(candidateHost);
}

/**
 * Selects the canonical URL for a fetched HTML page from extracted `<base href>` and
 * `<link rel="canonical" href>` values (runtime-agnostic: shared by Node/htmlparser2 and Workers/HTMLRewriter).
 */
export function selectCanonicalWebUrl(
  finalUrl: string,
  baseHref: string | undefined,
  canonicalCandidates: readonly string[],
): string {
  const parsedFinalUrl = parseHttpUrl(finalUrl);

  let baseUrl = parsedFinalUrl;
  const trimmedBase = baseHref?.trim();
  if (trimmedBase) {
    try {
      baseUrl = parseHttpUrl(new URL(trimmedBase, parsedFinalUrl).href);
    } catch {
      baseUrl = parsedFinalUrl;
    }
  }

  const normalizedFinalPath = parsedFinalUrl.pathname.replace(/\/{2,}$/, "/");

  for (const canonicalHref of canonicalCandidates) {
    try {
      const resolved = new URL(canonicalHref, baseUrl);
      const parsedCandidate = parseHttpUrl(resolved.href);
      assertPublicHostnameOrIp(parsedCandidate);

      if (!isSameSiteCanonical(parsedFinalUrl, parsedCandidate)) {
        continue;
      }

      const canonicalString = canonicalizeSourceUrl(parsedCandidate);
      const normalizedCandidate = new URL(canonicalString);
      const collapsesToRoot =
        normalizedFinalPath !== "/" &&
        normalizedCandidate.pathname === "/" &&
        normalizedCandidate.search === "";

      if (!collapsesToRoot) {
        return canonicalString;
      }
    } catch {
      // Ignore malformed, non-HTTP, or non-public canonical link tags and try the next candidate.
    }
  }

  return canonicalizeSourceUrl(parsedFinalUrl);
}
