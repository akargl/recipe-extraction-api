import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
  assertPublicUrl,
  detectIpVersion,
  fetchHtmlPage,
  type FetchedPage,
  type FetchHtmlOptions,
  type HostnameLookup,
} from "@recipe-extraction/core";

export const nodeDnsLookup: HostnameLookup = (hostname) => lookup(hostname, { all: true });

export function assertPublicUrlNode(url: URL): Promise<void> {
  return assertPublicUrl(url, { lookupHostname: nodeDnsLookup });
}

interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

function normalizeHostKey(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

export interface PinnedFetchTransports {
  httpRequest?: typeof http.request;
  httpsRequest?: typeof https.request;
}

export function createPinnedNodeFetch(
  pinnedByHost: Map<string, PinnedAddress[]>,
  transports?: PinnedFetchTransports,
): typeof fetch {
  const httpRequest = transports?.httpRequest ?? http.request;
  const httpsRequest = transports?.httpsRequest ?? https.request;

  return (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url =
      input instanceof URL
        ? input
        : new URL(typeof input === "string" ? input : input.url);
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    }

    const hostKey = normalizeHostKey(url.hostname);
    const pinned = pinnedByHost.get(hostKey);
    const isHttps = url.protocol === "https:";
    const requestFn = isHttps ? httpsRequest : httpRequest;

    const headersObj: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headersObj[key] = value;
      });
    }
    if (!("accept-encoding" in headersObj)) {
      headersObj["accept-encoding"] = "gzip, deflate, br";
    }

    const customLookup: http.RequestOptions["lookup"] =
      pinned && pinned.length > 0
        ? ((_hostname: string, opts: unknown, cb?: unknown) => {
            const callback = (typeof opts === "function" ? opts : cb) as (
              err: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number,
            ) => void;
            const wantsAll =
              typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
            if (wantsAll) {
              callback(null, pinned);
            } else {
              callback(null, pinned[0]!.address, pinned[0]!.family);
            }
          }) as http.RequestOptions["lookup"]
        : undefined;

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const isIpLiteral = detectIpVersion(hostKey) !== 0;
      const req = requestFn(
        url,
        {
          method: init?.method ?? "GET",
          headers: headersObj,
          ...(customLookup !== undefined ? { lookup: customLookup } : {}),
          ...(isHttps && !isIpLiteral ? { servername: hostKey } : {}),
          ...(signal !== undefined ? { signal } : {}),
        },
        (res) => {
          if (settled) {
            res.destroy();
            return;
          }

          let decompressor:
            | ReturnType<typeof createGunzip>
            | ReturnType<typeof createBrotliDecompress>
            | ReturnType<typeof createInflate>
            | undefined;

          try {
            const status = res.statusCode ?? 502;
            if (status < 200 || status > 599) {
              throw new RangeError(`Invalid HTTP response status code: ${status}`);
            }

            const responseHeaders = new Headers();
            for (const [key, val] of Object.entries(res.headers)) {
              if (val === undefined) continue;
              if (Array.isArray(val)) {
                for (const item of val) responseHeaders.append(key, item);
              } else {
                responseHeaders.set(key, val);
              }
            }

            // Node 204/205/304 responses cannot have a body in the Web Response constructor.
            const hasNullBodyStatus = status === 204 || status === 205 || status === 304;
            let webBody: ReadableStream<Uint8Array> | null = null;

            if (hasNullBodyStatus) {
              res.destroy();
            } else {
              const encoding = (res.headers["content-encoding"] ?? "").toLowerCase().trim();
              let bodyNodeStream: Readable = res;

              if (encoding === "gzip" || encoding === "x-gzip") {
                decompressor = createGunzip();
              } else if (encoding === "br") {
                decompressor = createBrotliDecompress();
              } else if (encoding === "deflate") {
                decompressor = createInflate();
              }

              if (decompressor) {
                const activeDecompressor = decompressor;
                // Propagate upstream socket/stream errors and premature closes to the decompressor
                // so Node never throws an unhandled 'error' event or hangs readBodyWithLimit(),
                // and destroy the upstream response whenever the decompressor closes/cancels early.
                res.on("error", (err) => {
                  if (!activeDecompressor.destroyed) {
                    activeDecompressor.destroy(err);
                  }
                });
                res.on("close", () => {
                  if (!res.readableEnded && !activeDecompressor.destroyed) {
                    activeDecompressor.destroy(new Error("Upstream response closed prematurely."));
                  }
                });
                activeDecompressor.on("close", () => {
                  if (!res.destroyed) {
                    res.destroy();
                  }
                });
                res.pipe(activeDecompressor);
                bodyNodeStream = activeDecompressor;
                responseHeaders.delete("content-length");
                responseHeaders.delete("content-encoding");
              }

              webBody = Readable.toWeb(bodyNodeStream) as ReadableStream<Uint8Array>;
            }

            const response = new Response(webBody, {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            });
            settled = true;
            resolve(response);
          } catch (err) {
            decompressor?.destroy();
            res.destroy();
            fail(err);
          }
        },
      );

      req.on("error", (err) => {
        if (signal?.aborted) {
          fail(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("The operation was aborted.", "AbortError"),
          );
          return;
        }
        fail(err);
      });

      req.end();
    });
  };
}

/**
 * Fetches an HTML page with DNS-pinned SSRF protection: each redirect hop is resolved once,
 * verified against private/reserved IP ranges, and the validated IP is pinned on the actual
 * TCP/TLS socket to prevent TOCTOU DNS rebinding attacks.
 */
export function fetchHtmlPageNode(url: URL, options: FetchHtmlOptions): Promise<FetchedPage> {
  if (options.fetchImpl !== undefined) {
    return fetchHtmlPage(url, {
      ...options,
      lookupHostname: options.lookupHostname ?? nodeDnsLookup,
    });
  }

  const baseLookup = options.lookupHostname ?? nodeDnsLookup;
  const pinnedByHost = new Map<string, PinnedAddress[]>();

  const pinningLookup: HostnameLookup = async (hostname) => {
    const records = await baseLookup(hostname);
    const pinned: PinnedAddress[] = [];
    for (const rec of records) {
      const family = detectIpVersion(rec.address);
      if (family === 4 || family === 6) {
        pinned.push({ address: rec.address, family });
      }
    }
    if (pinned.length > 0) {
      pinnedByHost.set(normalizeHostKey(hostname), pinned);
    }
    return records;
  };

  return fetchHtmlPage(url, {
    ...options,
    lookupHostname: pinningLookup,
    fetchImpl: createPinnedNodeFetch(pinnedByHost),
  });
}
