import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, generateOpenApiDocument } from "../src/app.js";
import { USER_ID_PATTERN } from "../src/auth/api-key.js";
import { API_ERROR_CODES, ERROR_CODES, errorResponseSchema } from "../src/errors.js";
import { extractRecipeJsonLd } from "../src/extractors/json-ld.js";
import type { RecipeExtractionService } from "../src/extractors/service.js";
import { CACHE_STATUSES, EXTRACTION_METHODS, type ExtractionResult } from "../src/extractors/types.js";
import { LocalExtractionJobQueue } from "../src/jobs/local-job-queue.js";
import { SqliteJobQueueStore } from "../src/jobs/sqlite-job-store.js";
import { JOB_LANES, JOB_STAGES, JOB_STATUSES, jobSnapshotSchema } from "../src/jobs/types.js";
import { schemaOrgRecipeSchema } from "../src/schema/recipe.js";
import {
  cachedExtractionResponseSchema,
  healthResponseSchema,
  LANGUAGE_CODE_PATTERN,
  MAX_EXTRACT_TEXT_LENGTH,
} from "../src/schema/requests.js";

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

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("OpenAPI 3.1 specification (hono-openapi + zod/v4)", () => {
  it("generates valid metadata, unique operationIds, hides /docs, and resolves every $ref", async () => {
    const doc = await generateOpenApiDocument();
    const pkg = JSON.parse(
      await readFile(resolve(process.cwd(), "package.json"), "utf8"),
    ) as { version: string };

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe(pkg.version);
    expect(Object.keys(doc.paths).sort()).toEqual([
      "/health",
      "/jobs/extract/text",
      "/jobs/extract/url",
      "/jobs/{id}",
      "/jobs/{id}/events",
      "/openapi.json",
    ]);

    const operationIds = new Set<string>();
    const httpMethods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
    for (const pathItem of Object.values(doc.paths)) {
      if (!pathItem) continue;
      for (const [method, op] of Object.entries(pathItem)) {
        if (!httpMethods.has(method)) continue;
        const operation = op as { operationId?: string; responses?: Record<string, unknown> };
        expect(operation.operationId).toBeTruthy();
        expect(operationIds.has(operation.operationId!)).toBe(false);
        operationIds.add(operation.operationId!);
        expect(operation.responses).toBeDefined();
      }
    }

    const refs = collectRefs(doc);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(resolveJsonPointer(doc, ref), `Unresolved $ref: ${ref}`).toBeDefined();
    }
  });

  it("derives component schemas from Zod v4 and stays in sync with static openapi.json", async () => {
    const doc = await generateOpenApiDocument();
    const schemas = (doc.components?.schemas ?? {}) as Record<string, Record<string, unknown>>;
    const parameters = (doc.components?.parameters ?? {}) as Record<string, Record<string, unknown>>;

    expect(schemas.JobLane?.enum).toEqual([...JOB_LANES]);
    expect(schemas.JobStatus?.enum).toEqual([...JOB_STATUSES]);
    expect(schemas.JobStage?.enum).toEqual([...JOB_STAGES]);
    expect(schemas.ExtractionMethod?.enum).toEqual([...EXTRACTION_METHODS]);
    expect(schemas.CacheStatus?.enum).toEqual([...CACHE_STATUSES]);
    expect(schemas.ErrorCode?.enum).toEqual([...ERROR_CODES]);
    expect(schemas.ApiErrorCode?.enum).toEqual([...API_ERROR_CODES]);

    const userIdSchema = parameters.XUserIdHeader?.schema as { pattern?: string };
    expect(userIdSchema.pattern).toBe(USER_ID_PATTERN.source);

    const urlProps = schemas.ExtractUrlRequest?.properties as Record<string, Record<string, unknown>>;
    expect(urlProps.language?.pattern).toBe(LANGUAGE_CODE_PATTERN.source);

    const textProps = schemas.ExtractTextRequest?.properties as Record<string, Record<string, unknown>>;
    expect(textProps.text?.maxLength).toBe(MAX_EXTRACT_TEXT_LENGTH);

    const staticSpec = JSON.parse(
      await readFile(resolve(process.cwd(), "openapi.json"), "utf8"),
    ) as unknown;
    expect(staticSpec).toEqual(doc);
  });

  it("serves GET /openapi.json and GET /docs publicly and validates live responses against Zod schemas", async () => {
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

    // Public OpenAPI JSON endpoint matches generated spec
    const expectedSpec = await generateOpenApiDocument();
    const specRes = await app.request("/openapi.json");
    expect(specRes.status).toBe(200);
    expect(specRes.headers.get("content-type")).toContain("application/json");
    expect(await specRes.json()).toEqual(expectedSpec);

    // Public interactive docs endpoint
    const docsRes = await app.request("/docs");
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get("content-type")).toContain("text/html");
    const docsHtml = await docsRes.text();
    expect(docsHtml).toContain('data-url="/openapi.json"');

    // Health response parses strictly against healthResponseSchema
    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    expect(healthResponseSchema.safeParse(await healthRes.json()).success).toBe(true);

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer super-secret-api-key-12345",
    };

    // Malformed and empty JSON bodies return structured 400 INVALID_REQUEST with stable message
    for (const badBody of ["{not-valid-json", ""]) {
      const malformedRes = await app.request("/jobs/extract/url", {
        method: "POST",
        headers: authHeaders,
        body: badBody,
      });
      expect(malformedRes.status).toBe(400);
      const malformedParsed = errorResponseSchema.parse(await malformedRes.json());
      expect(malformedParsed.error.code).toBe("INVALID_REQUEST");
      expect(malformedParsed.error.message).toBe("Request body must be valid JSON.");
    }

    // Non-object JSON roots and unknown keys return 400 INVALID_REQUEST with issues
    for (const invalidJson of ["null", "[]", "1", JSON.stringify({ text: "flour", extra: true })]) {
      const invalidRes = await app.request("/jobs/extract/text", {
        method: "POST",
        headers: authHeaders,
        body: invalidJson,
      });
      expect(invalidRes.status).toBe(400);
      const parsedErr = errorResponseSchema.parse(await invalidRes.json());
      expect(parsedErr.error.code).toBe("INVALID_REQUEST");
      expect(parsedErr.error.details?.issues).toBeDefined();
    }

    // Valid JSON submitted without Content-Type: application/json continues to work
    const noContentTypeRes = await app.request("/jobs/extract/text", {
      method: "POST",
      headers: { Authorization: "Bearer super-secret-api-key-12345" },
      body: JSON.stringify({ text: "200g flour and 2 eggs" }),
    });
    expect(noContentTypeRes.status).toBe(202);
    expect(jobSnapshotSchema.safeParse(await noContentTypeRes.json()).success).toBe(true);

    // Cached URL response parses against cachedExtractionResponseSchema
    const cachedRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://example.com/cached" }),
    });
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.headers.get("x-cache")).toBe("HIT");
    expect(cachedRes.headers.get("x-extraction-method")).toBe("json-ld");
    expect(cachedExtractionResponseSchema.safeParse(await cachedRes.json()).success).toBe(true);

    // Queued URL response parses against jobSnapshotSchema
    const queuedRes = await app.request("/jobs/extract/url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://example.com/fresh" }),
    });
    expect(queuedRes.status).toBe(202);
    expect(queuedRes.headers.get("location")).toMatch(/^\/jobs\//);
    const queuedJob = jobSnapshotSchema.parse(await queuedRes.json());

    // SSE stream preserves Cache-Control: no-cache, no-transform
    const sseRes = await app.request(`/jobs/${queuedJob.id}/events`, {
      headers: { Authorization: "Bearer super-secret-api-key-12345" },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("cache-control")).toBe("no-cache, no-transform");
    await sseRes.body?.cancel();

    // Error response parses against errorResponseSchema
    const errRes = await app.request("/jobs/does-not-exist", { headers: authHeaders });
    expect(errRes.status).toBe(404);
    expect(errorResponseSchema.safeParse(await errRes.json()).success).toBe(true);
  });

  it("validates real-world extracted JSON-LD variants (numeric recipeYield, name-only HowToStep)", () => {
    const html = `<html><head><script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Recipe",
        "name": "Waffles",
        "recipeYield": 4,
        "author": { "@type": "Person", "name": "Chef", "sameAs": "https://example.com/chef" },
        "recipeIngredient": ["200g flour"],
        "recipeInstructions": [
          { "@type": "HowToStep", "name": "Mix batter" },
          { "@type": "HowToSection", "itemListElement": ["Cook in waffle iron"] }
        ]
      }
    </script></head></html>`;

    const extracted = extractRecipeJsonLd(html, "https://example.com/waffles");
    expect(extracted).toBeDefined();
    expect(schemaOrgRecipeSchema.safeParse(extracted).success).toBe(true);
  });
});
