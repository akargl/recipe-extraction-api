import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { USER_ID_PATTERN } from "../src/auth/api-key.js";
import { ERROR_CODES } from "../src/errors.js";
import type { RecipeExtractionService } from "../src/extractors/service.js";
import { CACHE_STATUSES, EXTRACTION_METHODS, type ExtractionResult } from "../src/extractors/types.js";
import { LocalExtractionJobQueue } from "../src/jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "../src/jobs/sqlite-job-store.js";
import { JOB_EVENT_TYPES, JOB_LANES, JOB_STAGES, JOB_STATUSES } from "../src/jobs/types.js";
import { openApiDocument } from "../src/openapi.js";
import { LANGUAGE_CODE_PATTERN, MAX_EXTRACT_TEXT_LENGTH } from "../src/schema/requests.js";

function collectRefs(node: unknown, refs: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectRefs(item, refs);
    }
    return refs;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        refs.push(value);
      } else {
        collectRefs(value, refs);
      }
    }
  }
  return refs;
}

function resolveJsonPointer(doc: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) {
    throw new Error(`Unsupported $ref format: ${ref}`);
  }
  const segments = ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));

  let current: unknown = doc;
  for (const segment of segments) {
    if (!current || typeof current !== "object" || !(segment in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function getSchemaRequiredKeys(schemaName: string): string[] {
  const schema = openApiDocument.components.schemas[schemaName] as { required?: string[] } | undefined;
  return schema?.required ?? [];
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("OpenAPI 3.1 specification", () => {
  it("defines valid metadata, unique operationIds, and resolves every $ref", async () => {
    const pkg = JSON.parse(
      await readFile(resolve(process.cwd(), "package.json"), "utf8"),
    ) as { version: string };

    expect(openApiDocument.openapi).toBe("3.1.0");
    expect(openApiDocument.info.version).toBe(pkg.version);
    expect(Object.keys(openApiDocument.paths).sort()).toEqual([
      "/health",
      "/jobs/extract/text",
      "/jobs/extract/url",
      "/jobs/{id}",
      "/jobs/{id}/events",
      "/openapi.json",
    ]);

    const operationIds = new Set<string>();
    const httpMethods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
    for (const pathItem of Object.values(openApiDocument.paths)) {
      for (const [method, op] of Object.entries(pathItem)) {
        if (!httpMethods.has(method)) continue;
        const operation = op as { operationId?: string; responses?: Record<string, unknown> };
        expect(operation.operationId).toBeTruthy();
        expect(operationIds.has(operation.operationId!)).toBe(false);
        operationIds.add(operation.operationId!);
        expect(operation.responses).toBeDefined();
      }
    }

    const refs = collectRefs(openApiDocument);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(resolveJsonPointer(openApiDocument, ref), `Unresolved $ref: ${ref}`).toBeDefined();
    }
  });

  it("stays in sync with runtime enums, validation constraints, and static openapi.json", async () => {
    const schemas = openApiDocument.components.schemas as Record<string, Record<string, unknown>>;
    const parameters = openApiDocument.components.parameters as Record<string, Record<string, unknown>>;

    expect(schemas.JobLane?.enum).toEqual([...JOB_LANES]);
    expect(schemas.JobStatus?.enum).toEqual([...JOB_STATUSES]);
    expect(schemas.JobStage?.enum).toEqual([...JOB_STAGES]);
    expect(schemas.JobEventType?.enum).toEqual([...JOB_EVENT_TYPES]);
    expect(schemas.ExtractionMethod?.enum).toEqual([...EXTRACTION_METHODS]);
    expect(schemas.CacheStatus?.enum).toEqual([...CACHE_STATUSES]);
    expect(schemas.ErrorCode?.enum).toEqual([...ERROR_CODES]);
    expect(schemas.ApiErrorCode?.enum).toEqual([...ERROR_CODES, "NOT_FOUND"]);

    const userIdSchema = parameters.XUserIdHeader?.schema as { pattern?: string };
    expect(userIdSchema.pattern).toBe(USER_ID_PATTERN.source);

    const urlProps = schemas.ExtractUrlRequest?.properties as Record<string, Record<string, unknown>>;
    expect(urlProps.language?.pattern).toBe(LANGUAGE_CODE_PATTERN.source);

    const textProps = schemas.ExtractTextRequest?.properties as Record<string, Record<string, unknown>>;
    expect(textProps.text?.maxLength).toBe(MAX_EXTRACT_TEXT_LENGTH);

    const staticSpec = JSON.parse(
      await readFile(resolve(process.cwd(), "openapi.json"), "utf8"),
    ) as unknown;
    expect(staticSpec).toEqual(openApiDocument);
  });

  it("serves GET /openapi.json and GET /docs publicly when auth is enabled and matches live responses", async () => {
    const sampleResult: ExtractionResult = {
      recipe: {
        "@context": "https://schema.org",
        "@type": "Recipe",
        name: "Pancakes",
        url: "https://example.com/pancakes",
        recipeIngredient: ["200g flour"],
        recipeInstructions: [{ "@type": "HowToStep", text: "Cook." }],
      },
      method: "json-ld",
      sourceUrl: "https://example.com/pancakes",
      cacheStatus: "hit",
    };

    const service = {
      getCachedUrl: vi.fn(async (url: string | URL) => {
        const href = typeof url === "string" ? url : url.href;
        return href.includes("cached") ? sampleResult : undefined;
      }),
      extractFromUrl: vi.fn(async () => sampleResult),
      extractFromText: vi.fn(async () => ({
        recipe: sampleResult.recipe,
        method: "text-llm" as const,
      })),
    } as unknown as RecipeExtractionService;

    const queue = new LocalExtractionJobQueue({
      store: new SqliteJobQueueStore({ dbPath: ":memory:" }),
      service,
      concurrency: { text: 1, webpage: 1, video: 1 },
      maxQueueSize: 10,
      autoStart: false,
    });
    cleanups.push(() => queue.close());

    const app = createApp({
      jobQueue: queue,
      auth: {
        enabled: true,
        apiKeys: [{ id: "client", secret: "super-secret-api-key-12345" }],
      },
      healthInfo: {
        llmProvider: "ollama",
        llmModel: "qwen3.5:latest",
        transcriptionProvider: "whisper-cli",
        cache: { enabled: true, backend: "sqlite" },
      },
      enableLogger: false,
    });

    // Public OpenAPI JSON endpoint
    const specRes = await app.request("/openapi.json");
    expect(specRes.status).toBe(200);
    expect(specRes.headers.get("content-type")).toContain("application/json");
    expect(await specRes.json()).toEqual(openApiDocument);

    // Public interactive docs endpoint
    const docsRes = await app.request("/docs");
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get("content-type")).toContain("text/html");
    const docsHtml = await docsRes.text();
    expect(docsHtml).toContain('data-url="/openapi.json"');

    // Health response conforms to documented required fields
    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    for (const key of getSchemaRequiredKeys("HealthResponse")) {
      expect(healthBody).toHaveProperty(key);
    }

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer super-secret-api-key-12345",
    };

    // Cached URL response conforms to CachedExtractionResponse
    const cachedRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://example.com/cached" }),
    });
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.headers.get("x-cache")).toBe("HIT");
    expect(cachedRes.headers.get("x-extraction-method")).toBe("json-ld");
    const cachedBody = (await cachedRes.json()) as Record<string, unknown>;
    for (const key of getSchemaRequiredKeys("CachedExtractionResponse")) {
      expect(cachedBody).toHaveProperty(key);
    }

    // Queued URL response conforms to JobSnapshot
    const queuedRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://example.com/fresh" }),
    });
    expect(queuedRes.status).toBe(202);
    expect(queuedRes.headers.get("location")).toMatch(/^\/jobs\//);
    const queuedBody = (await queuedRes.json()) as Record<string, unknown>;
    for (const key of getSchemaRequiredKeys("JobSnapshot")) {
      expect(queuedBody).toHaveProperty(key);
    }

    // Error response conforms to ErrorResponse
    const errRes = await app.request("/jobs/does-not-exist", { headers: authHeaders });
    expect(errRes.status).toBe(404);
    const errBody = (await errRes.json()) as Record<string, unknown>;
    for (const key of getSchemaRequiredKeys("ErrorResponse")) {
      expect(errBody).toHaveProperty(key);
    }
  });
});
