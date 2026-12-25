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

  it("identifies private and loopback IPs accurately across IPv4 and 128-bit IPv6 ranges", () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("10.0.0.5")).toBe(true);
    expect(isPrivateIp("192.168.1.10")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("192.0.0.1")).toBe(true);
    expect(isPrivateIp("192.0.2.1")).toBe(true);
    expect(isPrivateIp("198.18.0.1")).toBe(true);
    expect(isPrivateIp("198.51.100.1")).toBe(true);
    expect(isPrivateIp("203.0.113.1")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateIp("::127.0.0.1")).toBe(true);
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("::ffff:0:127.0.0.1")).toBe(true);
    expect(isPrivateIp("64:ff9b::127.0.0.1")).toBe(true);
    expect(isPrivateIp("64:ff9b:1::1")).toBe(true);
    expect(isPrivateIp("2002:7f00:0001::1")).toBe(true);
    expect(isPrivateIp("2001:0000::1")).toBe(true);
    expect(isPrivateIp("2001:db8::1")).toBe(true);
    expect(isPrivateIp("fd12::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    expect(isPrivateIp("ff02::1")).toBe(true);

    // Public IPv4 and IPv6 (including addresses previously false-positived by prefix checks)
    expect(isPrivateIp("93.184.216.34")).toBe(false);
    expect(isPrivateIp("1.1.1.1")).toBe(false);
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateIp("fc::1")).toBe(false);
    expect(isPrivateIp("fe8::1")).toBe(false);
    expect(isPrivateIp("ff::1")).toBe(false);
    expect(isPrivateIp("64:ff9b::1.1.1.1")).toBe(false);
    expect(isPrivateIp("2002:0101:0101::1")).toBe(false);
  });

  it("rejects embedded URL credentials and scopes video classification to default ports and non-redirect paths", () => {
    expect(() => parseHttpUrl("https://user:pass@example.com/recipe")).toThrow(/credentials/i);
    expect(() => parseHttpUrl("https://token@example.com/recipe")).toThrow(/credentials/i);

    expect(classifyUrl(parseHttpUrl("https://www.youtube.com:8443/watch?v=abc123"))).toBe("web");
    expect(
      classifyUrl(parseHttpUrl("https://www.youtube.com/redirect?q=https://example.com")),
    ).toBe("web");
    expect(classifyUrl(parseHttpUrl("https://www.instagram.com:8443/reel/abc/"))).toBe("web");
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
