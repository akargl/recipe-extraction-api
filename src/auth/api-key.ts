import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { AppError } from "../errors.js";

export interface ApiKeyCredential {
  id: string;
  secret: string;
}

export interface AuthConfig {
  enabled: boolean;
  apiKeys: ApiKeyCredential[];
}

export interface AuthenticatedCaller {
  /** API key identifier when authenticated, or undefined when auth is disabled. */
  keyId?: string;
  /** Optional end-user identifier forwarded via X-User-Id. */
  userId?: string;
  /** Collision-free owner scope stored on jobs and deduplication keys. */
  ownerId: string;
}

export const KEY_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
export const USER_ID_PATTERN = /^[a-zA-Z0-9._@+-]{1,128}$/;
export const MIN_API_KEY_SECRET_LENGTH = 16;

interface HashedKeyEntry {
  id: string;
  digest: Buffer;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Parses a comma-separated API_KEYS string formatted as "<keyId>:<secret>,<keyId2>:<secret2>".
 */
export function parseApiKeysEnv(raw: string | undefined): ApiKeyCredential[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }

  const credentials: ApiKeyCredential[] = [];
  const seenIds = new Set<string>();
  const seenDigests = new Set<string>();

  for (const rawEntry of raw.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const colonIndex = entry.indexOf(":");
    if (colonIndex <= 0 || colonIndex === entry.length - 1) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        'Invalid API_KEYS entry: expected "<keyId>:<secret>" format.',
        500,
      );
    }

    const id = entry.slice(0, colonIndex).trim();
    const secret = entry.slice(colonIndex + 1).trim();

    if (!KEY_ID_PATTERN.test(id)) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        `Invalid API key ID "${id}": must match ${KEY_ID_PATTERN.source}.`,
        500,
      );
    }

    if (secret.length < MIN_API_KEY_SECRET_LENGTH) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        `API key "${id}" secret must be at least ${MIN_API_KEY_SECRET_LENGTH} characters long.`,
        500,
      );
    }

    if (seenIds.has(id)) {
      throw new AppError("CONFIGURATION_ERROR", `Duplicate API key ID "${id}" in API_KEYS.`, 500);
    }

    const digestHex = sha256(secret).toString("hex");
    if (seenDigests.has(digestHex)) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        `Duplicate API key secret configured for key ID "${id}".`,
        500,
      );
    }

    seenIds.add(id);
    seenDigests.add(digestHex);
    credentials.push({ id, secret });
  }

  if (credentials.length === 0) {
    throw new AppError(
      "CONFIGURATION_ERROR",
      'API_KEYS is set but contains no valid "<keyId>:<secret>" entries.',
      500,
    );
  }

  return credentials;
}

function extractApiKeyFromRequest(c: Context): string | undefined {
  const authHeader = c.req.header("authorization");
  const apiKeyHeader = c.req.header("x-api-key")?.trim();

  let bearerToken: string | undefined;
  if (authHeader !== undefined) {
    const trimmed = authHeader.trim();
    if (trimmed.length > 0) {
      const match = /^bearer\s+(.+)$/i.exec(trimmed);
      if (!match?.[1]) {
        throw new AppError(
          "UNAUTHORIZED",
          'Invalid Authorization header. Expected "Authorization: Bearer <api-key>".',
          401,
          { headers: { "WWW-Authenticate": "Bearer" } },
        );
      }
      bearerToken = match[1].trim();
    }
  }

  const normalizedApiKey = apiKeyHeader && apiKeyHeader.length > 0 ? apiKeyHeader : undefined;

  if (bearerToken !== undefined && normalizedApiKey !== undefined && bearerToken !== normalizedApiKey) {
    throw new AppError(
      "UNAUTHORIZED",
      "Conflicting API keys provided in Authorization and X-API-Key headers.",
      401,
      { headers: { "WWW-Authenticate": "Bearer" } },
    );
  }

  return bearerToken ?? normalizedApiKey;
}

function extractOptionalUserId(c: Context): string | undefined {
  const raw = c.req.header("x-user-id");
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new AppError("INVALID_REQUEST", "X-User-Id header must not be empty when provided.", 400);
  }
  if (!USER_ID_PATTERN.test(trimmed)) {
    throw new AppError(
      "INVALID_REQUEST",
      "Invalid X-User-Id header: allowed characters are letters, digits, '.', '_', '@', '+', '-' (max 128 chars).",
      400,
    );
  }
  return trimmed;
}

export function buildOwnerId(keyId: string | undefined, userId: string | undefined): string {
  if (keyId !== undefined) {
    return userId !== undefined ? `key:${keyId}:user:${userId}` : `key:${keyId}`;
  }
  return userId !== undefined ? `anon:user:${userId}` : "anon";
}

export class ApiKeyAuthenticator {
  readonly enabled: boolean;
  private readonly entries: HashedKeyEntry[];

  constructor(config: AuthConfig) {
    this.enabled = config.enabled;
    this.entries = config.apiKeys.map((key) => ({
      id: key.id,
      digest: sha256(key.secret),
    }));

    if (this.enabled && this.entries.length === 0) {
      throw new AppError(
        "CONFIGURATION_ERROR",
        "Authentication is enabled but no API keys are configured.",
        500,
      );
    }
  }

  /**
   * Constant-time verification across all configured keys (comparing SHA-256 digests
   * so neither secret length nor key position leaks via timing).
   */
  verifySecret(candidateSecret: string): string | undefined {
    const candidateDigest = sha256(candidateSecret);
    let matchedId: string | undefined;

    for (const entry of this.entries) {
      if (timingSafeEqual(candidateDigest, entry.digest)) {
        matchedId = entry.id;
      }
    }

    return matchedId;
  }

  authenticateRequest(c: Context): AuthenticatedCaller {
    if (!this.enabled) {
      const userId = extractOptionalUserId(c);
      return {
        ...(userId !== undefined ? { userId } : {}),
        ownerId: buildOwnerId(undefined, userId),
      };
    }

    const token = extractApiKeyFromRequest(c);
    if (!token) {
      throw new AppError(
        "UNAUTHORIZED",
        'Missing API key. Provide "Authorization: Bearer <key>" or "X-API-Key: <key>".',
        401,
        { headers: { "WWW-Authenticate": "Bearer" } },
      );
    }

    const keyId = this.verifySecret(token);
    if (!keyId) {
      throw new AppError("UNAUTHORIZED", "Invalid API key.", 401, {
        headers: { "WWW-Authenticate": "Bearer" },
      });
    }

    const userId = extractOptionalUserId(c);
    return {
      keyId,
      ...(userId !== undefined ? { userId } : {}),
      ownerId: buildOwnerId(keyId, userId),
    };
  }
}

export function createAuthMiddleware(
  authenticator: ApiKeyAuthenticator,
): MiddlewareHandler<{ Variables: { caller: AuthenticatedCaller } }> {
  return async (c, next) => {
    const caller = authenticator.authenticateRequest(c);
    c.set("caller", caller);
    await next();
  };
}
