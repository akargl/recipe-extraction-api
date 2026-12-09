/**
 * Lightweight streaming HTMLRewriter test double for running Cloudflare Worker HTMLRewriter tests in Vitest.
 * Supports tag selectors, descendant chains (`head link[rel][href]`), attribute presence/exact/substring
 * (`[attr]`, `[attr="val"]`, `[attr*="val"]`), `element.remove()`, `element.onEndTag()`, and `text()` chunks.
 */

interface AttrCondition {
  name: string;
  op?: "=" | "*=";
  value?: string;
}

interface SimpleSelector {
  tag?: string;
  attrs: AttrCondition[];
}

interface ParsedSelector {
  chain: SimpleSelector[];
}

interface RegisteredHandler {
  selectors: ParsedSelector[];
  handlers: {
    element?: (el: FakeElement) => void;
    text?: (chunk: { text: string; lastInTextNode: boolean }) => void;
  };
}

interface FakeElement {
  tagName: string;
  getAttribute(name: string): string | null;
  remove(): void;
  onEndTag(handler: () => void): void;
}

interface StackNode {
  tag: string;
  attrs: Map<string, string>;
  removed: boolean;
  endHandlers: Array<() => void>;
  textHandlers: Array<(chunk: { text: string; lastInTextNode: boolean }) => void>;
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function parseSimpleSelector(raw: string): SimpleSelector {
  let rest = raw.trim();
  const attrs: AttrCondition[] = [];

  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:(\*=|=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  rest = rest.replace(attrRegex, (_m, name: string, op?: string, dq?: string, sq?: string, bare?: string) => {
    const val = dq ?? sq ?? bare;
    if (op === "=" || op === "*=") {
      attrs.push({ name: name.toLowerCase(), op, value: val ?? "" });
    } else {
      attrs.push({ name: name.toLowerCase() });
    }
    return "";
  });

  const tag = rest.trim().toLowerCase() || undefined;
  return tag !== undefined ? { tag, attrs } : { attrs };
}

function parseSelectorList(selector: string): ParsedSelector[] {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => ({
      chain: part.split(/\s+/).map(parseSimpleSelector),
    }));
}

function matchesSimple(node: { tag: string; attrs: Map<string, string> }, sel: SimpleSelector): boolean {
  if (sel.tag && node.tag !== sel.tag) return false;
  for (const attr of sel.attrs) {
    const val = node.attrs.get(attr.name);
    if (val === undefined) return false;
    if (attr.op === "=" && val.toLowerCase() !== (attr.value ?? "").toLowerCase()) return false;
    if (attr.op === "*=" && !val.toLowerCase().includes((attr.value ?? "").toLowerCase())) {
      return false;
    }
  }
  return true;
}

function matchesChain(ancestors: StackNode[], current: StackNode, chain: SimpleSelector[]): boolean {
  if (chain.length === 0) return false;
  if (!matchesSimple(current, chain[chain.length - 1]!)) return false;

  let ancIdx = ancestors.length - 1;
  for (let i = chain.length - 2; i >= 0; i--) {
    let found = false;
    while (ancIdx >= 0) {
      if (matchesSimple(ancestors[ancIdx]!, chain[i]!)) {
        found = true;
        ancIdx -= 1;
        break;
      }
      ancIdx -= 1;
    }
    if (!found) return false;
  }
  return true;
}

function parseAttributes(attrString: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const regex = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(attrString)) !== null) {
    const name = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(name, val);
  }
  return attrs;
}

export class FakeHTMLRewriter {
  private readonly handlers: RegisteredHandler[] = [];

  on(
    selector: string,
    handlers: {
      element?: (el: FakeElement) => void;
      text?: (chunk: { text: string; lastInTextNode: boolean }) => void;
    },
  ): this {
    this.handlers.push({
      selectors: parseSelectorList(selector),
      handlers,
    });
    return this;
  }

  transform(response: Response): Response {
    const handlers = this.handlers;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          const html = await response.text();
          const out = processHtml(html, handlers);
          controller.enqueue(new TextEncoder().encode(out));
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}

function processHtml(html: string, registered: RegisteredHandler[]): string {
  const stack: StackNode[] = [];
  let output = "";
  let pos = 0;

  const isSuppressed = () => stack.some((n) => n.removed);

  while (pos < html.length) {
    const top = stack[stack.length - 1];
    // Raw text mode for <script> and <style>
    if (top && (top.tag === "script" || top.tag === "style")) {
      const closeRe = new RegExp(`</${top.tag}\\s*>`, "gi");
      closeRe.lastIndex = pos;
      const closeMatch = closeRe.exec(html);
      const rawEnd = closeMatch ? closeMatch.index : html.length;
      const rawText = html.slice(pos, rawEnd);

      if (rawText.length > 0) {
        if (!isSuppressed()) {
          output += rawText;
        }
        for (const node of stack) {
          for (const th of node.textHandlers) {
            th({ text: rawText, lastInTextNode: true });
          }
        }
      }

      if (closeMatch) {
        const closed = stack.pop()!;
        for (const fn of closed.endHandlers) fn();
        if (!closed.removed && !isSuppressed()) {
          output += closeMatch[0];
        }
        pos = closeMatch.index + closeMatch[0].length;
      } else {
        pos = html.length;
      }
      continue;
    }

    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      const text = html.slice(pos);
      if (text.length > 0) {
        if (!isSuppressed()) output += text;
        for (const node of stack) {
          for (const th of node.textHandlers) {
            th({ text, lastInTextNode: true });
          }
        }
      }
      break;
    }

    if (lt > pos) {
      const text = html.slice(pos, lt);
      if (!isSuppressed()) output += text;
      for (const node of stack) {
        for (const th of node.textHandlers) {
          th({ text, lastInTextNode: true });
        }
      }
    }

    // HTML comment
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      const nextPos = endComment === -1 ? html.length : endComment + 3;
      if (!isSuppressed()) output += html.slice(lt, nextPos);
      pos = nextPos;
      continue;
    }

    // DOCTYPE / declaration
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const gt = html.indexOf(">", lt + 2);
      const nextPos = gt === -1 ? html.length : gt + 1;
      if (!isSuppressed()) output += html.slice(lt, nextPos);
      pos = nextPos;
      continue;
    }

    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      if (!isSuppressed()) output += html.slice(lt);
      break;
    }

    const rawTag = html.slice(lt, gt + 1);
    const inner = html.slice(lt + 1, gt).trim();

    // Closing tag
    if (inner.startsWith("/")) {
      const closeTag = inner.slice(1).trim().toLowerCase();
      let foundIdx = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.tag === closeTag) {
          foundIdx = i;
          break;
        }
      }
      if (foundIdx !== -1) {
        while (stack.length > foundIdx) {
          const popped = stack.pop()!;
          for (const fn of popped.endHandlers) fn();
          if (!popped.removed && !isSuppressed() && popped.tag === closeTag) {
            output += rawTag;
          }
        }
      }
      pos = gt + 1;
      continue;
    }

    // Opening tag
    const selfClosing = inner.endsWith("/");
    const cleanInner = selfClosing ? inner.slice(0, -1).trim() : inner;
    const spaceIdx = cleanInner.search(/\s/);
    const tag = (spaceIdx === -1 ? cleanInner : cleanInner.slice(0, spaceIdx)).toLowerCase();
    const attrPart = spaceIdx === -1 ? "" : cleanInner.slice(spaceIdx + 1);
    const attrs = parseAttributes(attrPart);

    const node: StackNode = {
      tag,
      attrs,
      removed: false,
      endHandlers: [],
      textHandlers: [],
    };

    const fakeEl: FakeElement = {
      tagName: tag,
      getAttribute(name: string) {
        return attrs.get(name.toLowerCase()) ?? null;
      },
      remove() {
        node.removed = true;
      },
      onEndTag(fn: () => void) {
        node.endHandlers.push(fn);
      },
    };

    const parentSuppressed = isSuppressed();
    for (const reg of registered) {
      const matched = reg.selectors.some((sel) => matchesChain(stack, node, sel.chain));
      if (matched) {
        reg.handlers.element?.(fakeEl);
        if (reg.handlers.text) {
          node.textHandlers.push(reg.handlers.text);
        }
      }
    }

    const isVoid = selfClosing || VOID_TAGS.has(tag);
    if (!parentSuppressed && !node.removed) {
      output += rawTag;
    }

    if (!isVoid) {
      stack.push(node);
    } else if (selfClosing && !VOID_TAGS.has(tag)) {
      for (const fn of node.endHandlers) fn();
    }

    pos = gt + 1;
  }

  while (stack.length > 0) {
    const popped = stack.pop()!;
    for (const fn of popped.endHandlers) fn();
  }

  return output;
}

export function createFakeHTMLRewriter(): HTMLRewriter {
  return new FakeHTMLRewriter() as unknown as HTMLRewriter;
}
