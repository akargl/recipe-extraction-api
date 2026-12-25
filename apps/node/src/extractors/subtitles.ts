const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function safeFromCodePoint(codePoint: number): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi,
    (match, named?: string, dec?: string, hex?: string) => {
      if (named) return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
      if (dec) return safeFromCodePoint(Number.parseInt(dec, 10));
      if (hex) return safeFromCodePoint(Number.parseInt(hex, 16));
      return match;
    },
  );
}

function deduplicateRollingLines(lines: string[]): string {
  const result: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) continue;

    const prev = result[result.length - 1];
    if (!prev) {
      result.push(line);
      continue;
    }

    if (line === prev) continue;
    // Rolling captions frequently emit prefix line followed by expanded line.
    if (line.startsWith(prev)) {
      result[result.length - 1] = line;
      continue;
    }
    if (prev.endsWith(line)) continue;

    result.push(line);
  }

  return result.join("\n").trim();
}

interface Json3Subtitle {
  events?: Array<{
    segs?: Array<{ utf8?: string }>;
  }>;
}

export function parseJson3Subtitles(content: string): string {
  let parsed: Json3Subtitle;
  try {
    parsed = JSON.parse(content) as Json3Subtitle;
  } catch {
    return "";
  }

  const lines: string[] = [];
  for (const event of parsed.events ?? []) {
    if (!event.segs) continue;
    const text = event.segs
      .map((seg) => seg.utf8 ?? "")
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (text && text !== "\n") {
      lines.push(decodeHtmlEntities(text));
    }
  }

  return deduplicateRollingLines(lines);
}

export function parseVttOrSrtSubtitles(content: string): string {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const textLines: string[] = [];

  let inHeaderBlock = false;
  for (const raw of rawLines) {
    const trimmed = raw.trim();

    if (trimmed === "") {
      inHeaderBlock = false;
      continue;
    }
    if (
      trimmed.startsWith("WEBVTT") ||
      trimmed.startsWith("Kind:") ||
      trimmed.startsWith("Language:") ||
      trimmed.startsWith("NOTE") ||
      trimmed.startsWith("STYLE")
    ) {
      inHeaderBlock = trimmed.startsWith("NOTE") || trimmed.startsWith("STYLE");
      continue;
    }
    if (inHeaderBlock) continue;

    // Skip SRT sequence numbers and VTT/SRT timestamp lines.
    if (/^\d+$/.test(trimmed)) continue;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*/.test(trimmed)) continue;

    // Strip VTT inline timestamps (<00:01:02.000>) and markup tags (<c>, <i>, <b>, etc.).
    const cleaned = decodeHtmlEntities(trimmed.replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();

    if (cleaned) {
      textLines.push(cleaned);
    }
  }

  return deduplicateRollingLines(textLines);
}

export function parseSubtitleContent(filename: string, content: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".json3")) {
    return parseJson3Subtitles(content);
  }
  return parseVttOrSrtSubtitles(content);
}
