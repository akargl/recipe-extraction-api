import { describe, expect, it } from "vitest";
import { assertPublicUrl, classifyUrl, isPrivateIp, parseHttpUrl } from "../src/utils/url.js";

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
    await expect(assertPublicUrl(parseHttpUrl("http://127.0.0.1:3000"))).rejects.toThrow();
    await expect(assertPublicUrl(parseHttpUrl("http://169.254.169.254/latest"))).rejects.toThrow();
  });
});
