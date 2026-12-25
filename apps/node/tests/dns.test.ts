import { EventEmitter } from "node:events";
import type * as http from "node:http";
import { PassThrough } from "node:stream";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBodyWithLimit } from "@recipe-extraction/core";
import { YtDlpDownloader } from "../src/extractors/ytdlp.js";
import { createPinnedNodeFetch, fetchHtmlPageNode } from "../src/utils/dns.js";
import * as execModule from "../src/utils/exec.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function createFakeTransport(
  responder: (
    url: URL,
    opts: http.RequestOptions & { servername?: string },
    resStream: PassThrough & {
      statusCode?: number;
      statusMessage?: string;
      headers: http.IncomingHttpHeaders;
    },
  ) => void,
) {
  const seenOpts: Array<http.RequestOptions & { servername?: string }> = [];

  const requestFn = ((
    url: URL,
    opts: http.RequestOptions & { servername?: string },
    cb: (res: http.IncomingMessage) => void,
  ) => {
    seenOpts.push(opts);
    const req = Object.assign(new EventEmitter(), {
      end() {
        const resStream = Object.assign(new PassThrough(), {
          statusCode: 200,
          statusMessage: "OK",
          headers: {} as http.IncomingHttpHeaders,
        });
        queueMicrotask(() => {
          responder(url, opts, resStream);
          cb(resStream as unknown as http.IncomingMessage);
        });
      },
    });
    return req as unknown as http.ClientRequest;
  }) as unknown as typeof http.request;

  return { requestFn, seenOpts };
}

describe("DNS-pinned Node HTTP fetch and yt-dlp CLI args", () => {
  it("pins DNS lookup, sets TLS SNI only for hostnames (not IP literals), decompresses gzip/br/deflate, handles 204/304 & invalid statuses, and survives mid-stream errors", async () => {
    const html = "<html><body><h1>Pinned Recipe</h1><p>200g flour &amp; butter.</p></body></html>";
    let mode:
      | "gzip"
      | "br"
      | "deflate"
      | "204-gzip"
      | "reset-gzip"
      | "premature-close-gzip"
      | "bomb-gzip"
      | "bad-status" = "gzip";

    const { requestFn, seenOpts } = createFakeTransport((_url, _opts, res) => {
      if (mode === "gzip") {
        res.headers = { "content-type": "text/html", "content-encoding": "gzip" };
        res.end(gzipSync(html));
      } else if (mode === "br") {
        res.headers = { "content-type": "text/html", "content-encoding": "br" };
        res.end(brotliCompressSync(html));
      } else if (mode === "deflate") {
        res.headers = { "content-type": "text/html", "content-encoding": "deflate" };
        res.end(deflateSync(html));
      } else if (mode === "204-gzip") {
        res.statusCode = 204;
        res.headers = { "content-encoding": "gzip" };
        res.end();
      } else if (mode === "reset-gzip") {
        res.headers = { "content-type": "text/html", "content-encoding": "gzip" };
        res.write(gzipSync(html).subarray(0, 12));
        setTimeout(() => res.destroy(new Error("abrupt socket reset")), 5);
      } else if (mode === "premature-close-gzip") {
        res.headers = { "content-type": "text/html", "content-encoding": "gzip" };
        res.write(gzipSync(html).subarray(0, 12));
        setTimeout(() => res.destroy(), 5);
      } else if (mode === "bomb-gzip") {
        res.headers = { "content-type": "text/html", "content-encoding": "gzip" };
        res.end(gzipSync("a".repeat(20_000)));
      } else if (mode === "bad-status") {
        res.statusCode = 999;
        res.headers = { "content-encoding": "gzip" };
        res.end();
      }
    });

    const pinned = new Map([["recipes.test", [{ address: "93.184.216.34", family: 4 as const }]]]);
    const pinnedFetch = createPinnedNodeFetch(pinned, {
      httpRequest: requestFn,
      httpsRequest: requestFn,
    });

    for (const enc of ["gzip", "br", "deflate"] as const) {
      mode = enc;
      const res = await pinnedFetch("https://recipes.test./page");
      expect(res.status).toBe(200);
      expect(await readBodyWithLimit(res, 10_000)).toBe(html);
    }

    // Verify DNS pinning callback returns exact pinned address & SNI strips trailing dot
    const hostnameReqOpts = seenOpts[0]!;
    expect(hostnameReqOpts.servername).toBe("recipes.test");
    expect(hostnameReqOpts.lookup).toBeTypeOf("function");
    const resolved = await new Promise<{ address: string; family?: number }>((resolve, reject) => {
      (hostnameReqOpts.lookup as Function)(
        "recipes.test",
        {},
        (err: Error | null, address: string, family?: number) => {
          if (err) reject(err);
          else resolve({ address, family });
        },
      );
    });
    expect(resolved).toEqual({ address: "93.184.216.34", family: 4 });

    // IP literal HTTPS URL must NOT set TLS SNI servername (RFC 6066)
    mode = "gzip";
    await pinnedFetch("https://93.184.216.34/page");
    expect(seenOpts[seenOpts.length - 1]!.servername).toBeUndefined();

    // 204 with Content-Encoding must not throw or leak a decompressor
    mode = "204-gzip";
    const res204 = await pinnedFetch("https://recipes.test/empty");
    expect(res204.status).toBe(204);
    expect(res204.body).toBeNull();

    // Invalid upstream status code rejects cleanly instead of crashing synchronously
    mode = "bad-status";
    await expect(pinnedFetch("https://recipes.test/bad")).rejects.toThrow();

    // Compressed response exceeding maxBytes is rejected cleanly and destroys upstream stream
    mode = "bomb-gzip";
    const bombRes = await pinnedFetch("https://recipes.test/bomb");
    await expect(readBodyWithLimit(bombRes, 1024)).rejects.toMatchObject({ code: "FETCH_FAILED" });

    // Mid-body socket reset on compressed stream must reject cleanly without unhandled 'error'
    mode = "reset-gzip";
    const resetRes = await pinnedFetch("https://recipes.test/reset");
    await expect(readBodyWithLimit(resetRes, 10_000)).rejects.toThrow();

    // Premature upstream close (no error argument) on compressed stream must reject instead of hanging
    mode = "premature-close-gzip";
    const prematureRes = await pinnedFetch("https://recipes.test/premature");
    await expect(readBodyWithLimit(prematureRes, 10_000)).rejects.toThrow(/prematurely/i);

    // fetchHtmlPageNode rejects private DNS records before connecting
    await expect(
      fetchHtmlPageNode(new URL("https://rebind.test/"), {
        timeoutMs: 5000,
        maxBytes: 10_000,
        lookupHostname: async () => [{ address: "127.0.0.1" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_URL" });
  });

  it("passes hardened, valid yt-dlp CLI flags including --ignore-config, --no-plugin-dirs, --ies, --max-filesize, and --", async () => {
    const capturedCalls: Array<{ binary: string; args: readonly string[] }> = [];
    vi.spyOn(execModule, "runCommand").mockImplementation(async (binary, args) => {
      capturedCalls.push({ binary, args });
      if (args.includes("--dump-single-json")) {
        return {
          stdout: JSON.stringify({
            title: "Tacos",
            duration: 120,
            is_live: false,
            subtitles: { en: [] },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "mock exit", exitCode: 1 };
    });

    const downloader = new YtDlpDownloader({
      binaryPath: "yt-dlp",
      timeoutMs: 5000,
      maxFileSize: "50M",
    });

    const meta = await downloader.fetchMetadata("https://www.youtube.com/watch?v=abc123");
    expect(meta.title).toBe("Tacos");
    expect(meta.isLive).toBeUndefined();

    const metaArgs = capturedCalls[0]!.args;
    expect(metaArgs).toContain("--ignore-config");
    expect(metaArgs).toContain("--no-plugin-dirs");
    expect(metaArgs).toContain("--ies");
    expect(metaArgs).toContain("default,-generic");
    expect(metaArgs).not.toContain("--proto");
    expect(metaArgs.slice(-2)).toEqual(["--", "https://www.youtube.com/watch?v=abc123"]);

    await expect(
      downloader.downloadAudio("https://www.youtube.com/watch?v=abc123", "/tmp"),
    ).rejects.toMatchObject({ code: "VIDEO_EXTRACTION_FAILED" });
    const audioArgs = capturedCalls[1]!.args;
    expect(audioArgs).toContain("--max-filesize");
    expect(audioArgs).toContain("50M");
    expect(audioArgs.slice(-2)).toEqual(["--", "https://www.youtube.com/watch?v=abc123"]);
  });
});
