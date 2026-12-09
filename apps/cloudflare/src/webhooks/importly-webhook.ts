import { timingSafeEqualBytes } from "@recipe-extraction/core/edge";
import type { Context } from "hono";
import type { D1JobStore } from "../jobs/d1-job-store.js";

const encoder = new TextEncoder();

async function computeHmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(sigBuffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return undefined;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function buildSignedImportlyWebhookUrl(params: {
  publicBaseUrl: string;
  secret: string;
  jobId: string;
  eventType: string;
}): Promise<string> {
  const sig = await computeHmacHex(params.secret, `${params.jobId}:${params.eventType}`);
  const url = new URL("/internal/webhooks/importly", `${params.publicBaseUrl.replace(/\/+$/, "")}/`);
  url.searchParams.set("jobId", params.jobId);
  url.searchParams.set("eventType", params.eventType);
  url.searchParams.set("sig", sig);
  return url.href;
}

export async function verifyImportlyWebhookSignature(params: {
  secret: string;
  jobId: string;
  eventType: string;
  sig: string;
}): Promise<boolean> {
  const provided = hexToBytes(params.sig);
  if (!provided) return false;
  const expectedHex = await computeHmacHex(params.secret, `${params.jobId}:${params.eventType}`);
  const expected = hexToBytes(expectedHex);
  if (!expected) return false;
  return timingSafeEqualBytes(provided, expected);
}

export interface ImportlyWebhookHandlerDeps {
  webhookSecret?: string;
  jobStore: Pick<D1JobStore, "getById">;
  sendWorkflowEvent: (instanceId: string, event: { type: string; payload: unknown }) => Promise<void>;
}

/**
 * Handles signed Importly webhook callbacks and resumes the corresponding Cloudflare Workflow
 * via `instance.sendEvent()` — eliminating polling subrequests on long video transcriptions.
 */
export function createImportlyWebhookHandler(deps: ImportlyWebhookHandlerDeps) {
  return async (c: Context): Promise<Response> => {
    if (!deps.webhookSecret) {
      return c.json({ error: { code: "NOT_FOUND", message: "Webhooks are not enabled." } }, 404);
    }

    const jobId = c.req.query("jobId")?.trim();
    const eventType = c.req.query("eventType")?.trim();
    const sig = c.req.query("sig")?.trim();

    if (!jobId || !eventType || !sig) {
      return c.json(
        { error: { code: "INVALID_REQUEST", message: "Missing webhook parameters." } },
        400,
      );
    }

    const valid = await verifyImportlyWebhookSignature({
      secret: deps.webhookSecret,
      jobId,
      eventType,
      sig,
    });
    if (!valid) {
      return c.json(
        { error: { code: "UNAUTHORIZED", message: "Invalid webhook signature." } },
        401,
      );
    }

    const job = await deps.jobStore.getById(jobId);
    if (!job || job.status !== "running") {
      // Acknowledge idempotently so Importly does not retry for already-finished/cancelled jobs.
      return c.json({ ok: true, ignored: true }, 200);
    }

    const instanceId = job.workflowInstanceId ?? job.id;
    try {
      // Deliver a wake-up signal only; the Workflow always fetches authoritative status from Importly.
      await deps.sendWorkflowEvent(instanceId, {
        type: eventType,
        payload: { receivedAt: Date.now() },
      });
    } catch (err) {
      console.warn(`Failed to deliver Importly webhook event to workflow "${instanceId}":`, err);
      return c.json(
        { error: { code: "SERVICE_UNAVAILABLE", message: "Failed to deliver webhook event." } },
        503,
      );
    }

    return c.json({ ok: true }, 200);
  };
}
