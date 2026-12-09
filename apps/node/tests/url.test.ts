import { describe, expect, it } from "vitest";
import {
  assertPublicUrl,
  canonicalizeSourceUrl,
  classifyUrl,
  isPrivateIp,
  normalizeUrlForCache,
  parseHttpUrl,
  tryCanonicalizeSourceUrl,
} from "@recipe-extraction/core";

describe("URL utilities", () => {
  it("classifies YouTube, Instagram, and regular websites", () => {
    expect(classifyUrl(parseHttpUrl("https://www.youtube.com/watch?v=abc123"))).toBe("youtube");
    expect(classifyUrl(parseHttpUrl("https://youtu.be/abc123"))).toBe("youtube");
    expect(classifyUrl(parseHttpUrl("https://www.instagram.com/p/Dfzz4IlRuyc/"))).toBe("instagram");
    expect(classifyUrl(parseHttpUrl("https://www.instagram.com/reel/abc/"))).toBe("instagram");
    expect(classifyUrl(parseHttpUrl("https://www.veganevibes.de/gugelhupf/"))).toBe("web");
  });

  it("rejects non-HTTP protocols", () => {
    expect(() => parseHttpUrl("file:///etc/passwd")).toThrow();
    expect(() => parseHttpUrl("ftp://example.com/recipe.txt")).toThrow();
    expect(() => parseHttpUrl("not-a-url")).toThrow();
  });

  it("identifies private and loopback IPs", () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("10.0.0.5")).toBe(true);
    expect(isPrivateIp("192.168.1.10")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("93.184.216.34")).toBe(false);
    expect(isPrivateIp("1.1.1.1")).toBe(false);
  });

  it("rejects localhost and loopback URLs in assertPublicUrl", async () => {
    await expect(assertPublicUrl(parseHttpUrl("http://localhost:11434"))).rejects.toThrow();
    await expect(assertPublicUrl(parseHttpUrl("http://localhost.:11434"))).rejects.toThrow();
    await expect(assertPublicUrl(parseHttpUrl("http://metadata.internal."))).rejects.toThrow();
    await expect(assertPublicUrl(parseHttpUrl("http://127.0.0.1:3000"))).rejects.toThrow();
    await expect(assertPublicUrl(parseHttpUrl("http://169.254.169.254/latest"))).rejects.toThrow();
  });

  it("normalizes YouTube, Instagram, and web URLs consistently for cache keys", () => {
    const ytCanonical = "https://www.youtube.com/watch?v=bG8KpOvN5V8";
    expect(normalizeUrlForCache(parseHttpUrl("https://www.youtube.com/watch?v=bG8KpOvN5V8&t=30s&si=abc"))).toBe(
      ytCanonical,
    );
    expect(normalizeUrlForCache(parseHttpUrl("https://youtu.be/bG8KpOvN5V8?si=xyz"))).toBe(ytCanonical);
    expect(normalizeUrlForCache(parseHttpUrl("https://m.youtube.com/watch?v=bG8KpOvN5V8"))).toBe(ytCanonical);
    expect(normalizeUrlForCache(parseHttpUrl("https://www.youtube.com/shorts/bG8KpOvN5V8?feature=share"))).toBe(
      ytCanonical,
    );

    const igReelCanonical = "https://www.instagram.com/reel/Df_ztIyOL-Y/";
    expect(
      normalizeUrlForCache(
        parseHttpUrl("https://instagram.com/reels/Df_ztIyOL-Y?igsh=abc123&utm_source=ig_web_copy_link"),
      ),
    ).toBe(igReelCanonical);
    expect(
      normalizeUrlForCache(parseHttpUrl("https://www.instagram.com/chefaccount/reel/Df_ztIyOL-Y/")),
    ).toBe(igReelCanonical);
    expect(
      normalizeUrlForCache(parseHttpUrl("https://www.instagram.com/p/Df_ztIyOL-Y?igsh=xyz")),
    ).toBe("https://www.instagram.com/p/Df_ztIyOL-Y/");

    expect(
      normalizeUrlForCache(
        parseHttpUrl(
          "HTTPS://WWW.Example.COM/recipes/cake/?utm_source=ig&fbclid=123&b=2&a=1#recipe-card",
        ),
      ),
    ).toBe("https://www.example.com/recipes/cake?a=1&b=2");

    expect(normalizeUrlForCache(parseHttpUrl("https://example.com/"))).toBe("https://example.com/");
    expect(normalizeUrlForCache(parseHttpUrl("https://example.com/recipe?id=1"))).not.toBe(
      normalizeUrlForCache(parseHttpUrl("https://example.com/recipe?id=2")),
    );
  });

  it("canonicalizes source URLs for responses while preserving webpage trailing slashes and Instagram share paths", () => {
    expect(
      canonicalizeSourceUrl(
        "https://www.instagram.com/reel/Dez7g_wTlum/?utm_source=ig_web_copy_link&cnvx=abc&avpt=xyz",
      ),
    ).toBe("https://www.instagram.com/reel/Dez7g_wTlum/");

    expect(canonicalizeSourceUrl("https://youtu.be/bG8KpOvN5V8?si=share123")).toBe(
      "https://www.youtube.com/watch?v=bG8KpOvN5V8",
    );

    // Does not misinterpret /share/reel/<token> as a username segment
    expect(
      canonicalizeSourceUrl("https://www.instagram.com/share/reel/BAJ123?utm_source=ig_share"),
    ).toBe("https://www.instagram.com/share/reel/BAJ123");

    // Does not treat multi-segment youtu.be paths as a video ID
    expect(canonicalizeSourceUrl("https://youtu.be/something/else?si=abc")).toBe(
      "https://youtu.be/something/else",
    );

    // Trailing-dot hostnames still classify and canonicalize
    expect(canonicalizeSourceUrl("https://www.youtube.com./watch?v=bG8KpOvN5V8&si=123")).toBe(
      "https://www.youtube.com/watch?v=bG8KpOvN5V8",
    );

    // Preserves webpage trailing slash while stripping tracking params and fragments
    expect(
      canonicalizeSourceUrl(
        "HTTPS://WWW.Example.COM/recipes/cake/?utm_source=ig&fbclid=123&b=2&a=1#recipe-card",
      ),
    ).toBe("https://www.example.com/recipes/cake/?a=1&b=2");

    // Collapses redundant trailing slashes to a single slash
    expect(canonicalizeSourceUrl("https://example.com/recipes/cake///")).toBe(
      "https://example.com/recipes/cake/",
    );

    expect(tryCanonicalizeSourceUrl("not-a-url")).toBe("not-a-url");
  });
});
