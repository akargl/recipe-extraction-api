import { describe, expect, it } from "vitest";
import {
  parseJson3Subtitles,
  parseSubtitleContent,
  parseVttOrSrtSubtitles,
} from "../src/extractors/subtitles.js";

describe("subtitle parsers", () => {
  it("deduplicates rolling VTT auto-captions and strips tags/timestamps", () => {
    const vtt = `WEBVTT
Kind: captions
Language: en

00:00:00.000 --> 00:00:02.000
Today we&#39;re making

00:00:02.000 --> 00:00:04.000
Today we&#39;re making
<c>garlic</c> <00:00:02.500><c>noodles</c>

00:00:04.000 --> 00:00:06.000
garlic noodles
Add two cloves of garlic
`;

    const parsed = parseVttOrSrtSubtitles(vtt);
    expect(parsed).toBe("Today we're making\ngarlic noodles\nAdd two cloves of garlic");
  });

  it("parses JSON3 subtitles cleanly", () => {
    const json3 = JSON.stringify({
      events: [
        { segs: [{ utf8: "First heat " }, { utf8: "two tablespoons of oil" }] },
        { segs: [{ utf8: "\n" }] },
        { segs: [{ utf8: "Then fry the garlic &amp; ginger" }] },
      ],
    });

    expect(parseJson3Subtitles(json3)).toBe(
      "First heat two tablespoons of oil\nThen fry the garlic & ginger",
    );
  });

  it("dispatches by filename extension", () => {
    const srt = `1
00:00:01,000 --> 00:00:03,000
Boil the water.

2
00:00:03,500 --> 00:00:06,000
Add a pinch of salt.
`;
    expect(parseSubtitleContent("sub.en.srt", srt)).toBe("Boil the water.\nAdd a pinch of salt.");
  });

  it("handles out-of-range numeric HTML entities safely without double-decoding", () => {
    const vtt = `WEBVTT

00:00:00.000 --> 00:00:02.000
Mix &amp;lt;salt&amp;gt; &#99999999; &#xFFFFFF; &#39;ok&#39;
`;
    const parsed = parseVttOrSrtSubtitles(vtt);
    expect(parsed).toContain("&lt;salt&gt;");
    expect(parsed).toContain("'ok'");
  });
});
