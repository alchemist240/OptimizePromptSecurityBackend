// lib/dvyra.js
// Server-side ONLY Dvyra v2 Unified LLM Gateway client wrapper.
// Never import this module in client-side or Chrome Extension scripts.

import crypto from "node:crypto";
import OpenAI from "openai";

export const DEFAULT_DVYRA_BASE_URL =
  "https://dvyra-gateway.kshitij-ai.workers.dev/v1";
export const DEFAULT_DVYRA_MODEL_TIER = "dvyra/free";

/**
 * Read active Dvyra v2 configuration from server environment variables.
 */
export function getDvyraConfig() {
  return {
    baseURL: (process.env.DVYRA_BASE_URL || DEFAULT_DVYRA_BASE_URL).trim(),
    apiKey: (process.env.DVYRA_API_KEY || "").trim(),
    modelTier: (
      process.env.DVYRA_MODEL_TIER || DEFAULT_DVYRA_MODEL_TIER
    ).trim(),
  };
}

/**
 * Create an OpenAI-compatible client pointed at Dvyra v2 Gateway.
 */
export function createDvyraClient(config = getDvyraConfig()) {
  if (!config.apiKey) {
    throw new Error("Missing DVYRA_API_KEY environment variable.");
  }

  return new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    timeout: 25_000,
    maxRetries: 0, // Dvyra Gateway already handles multi-provider fallbacks server-side
  });
}

/**
 * Hash end-user IP or user ID into a 16-char SHA-256 hex digest for X-Dvyra-User.
 * Ensures per-user rate limiting without exposing raw IPs upstream.
 */
export function hashEndUser(rawUserIdOrIp) {
  const normalized = String(rawUserIdOrIp || "anonymous").trim() || "anonymous";
  return crypto
    .createHash("sha256")
    .update(`dvyra-user:${normalized}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Safely extract the caller's IP address from Vercel / reverse-proxy headers.
 */
export function extractClientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return String(forwarded[0]).split(",")[0].trim();
  }

  const realIp =
    req.headers?.["x-real-ip"] ||
    req.headers?.["cf-connecting-ip"] ||
    req.socket?.remoteAddress;

  return typeof realIp === "string" && realIp.trim()
    ? realIp.trim()
    : "anonymous";
}

/**
 * Extract Dvyra traceability metadata from HTTP response headers.
 */
export function extractDvyraMeta(headers) {
  const get = (name) => {
    if (!headers) return null;
    if (typeof headers.get === "function") return headers.get(name);
    return headers[name] ?? headers[name.toLowerCase()] ?? null;
  };

  return {
    requestId: get("x-dvyra-request-id"),
    provider: get("x-dvyra-provider"),
    model: get("x-dvyra-model"),
    fallbackCount: Number(get("x-dvyra-fallback-count") ?? 0),
    cache: get("x-dvyra-cache"),
    costUsd: get("x-dvyra-cost-usd"),
    overheadMs: get("x-dvyra-overhead-ms"),
    downgraded: get("x-dvyra-downgraded") === "true",
  };
}

/**
 * Log structured Dvyra traceability headers (no raw prompts, IPs, or keys).
 */
export function logDvyraTrace(event, meta, extra = {}) {
  console.log(
    JSON.stringify({
      service: "prompt-optimizer-backend",
      event,
      dvyraRequestId: meta?.requestId ?? null,
      dvyraProvider: meta?.provider ?? null,
      dvyraModel: meta?.model ?? null,
      dvyraFallbackCount: meta?.fallbackCount ?? 0,
      dvyraCache: meta?.cache ?? null,
      dvyraCostUsd: meta?.costUsd ?? null,
      dvyraOverheadMs: meta?.overheadMs ?? null,
      dvyraDowngraded: meta?.downgraded ?? false,
      ...extra,
    })
  );
}

/**
 * Send a prompt optimization completion request through Dvyra v2.
 */
export async function optimizePromptWithDvyra({
  prompt,
  endUserIp,
  dryRun = false,
  cache = true,
  temperature = 0.5,
  maxTokens = 2048,
  client,
}) {
  const config = getDvyraConfig();
  const dvyra = client || createDvyraClient(config);

  const headers = {
    "X-Dvyra-User": hashEndUser(endUserIp),
  };

  if (cache && !dryRun) {
    headers["X-Dvyra-Cache"] = "true";
  }

  if (dryRun) {
    headers["X-Dvyra-Dry-Run"] = "true";
  }

  const { data, response } = await dvyra.chat.completions
    .create(
      {
        model: config.modelTier,
        messages: [{ role: "user", content: prompt }],
        temperature,
        max_tokens: maxTokens,
      },
      { headers }
    )
    .withResponse();

  const meta = extractDvyraMeta(response?.headers);
  const text = data?.choices?.[0]?.message?.content ?? "";

  logDvyraTrace(dryRun ? "dvyra_dry_run_ok" : "dvyra_optimize_ok", meta, {
    tier: config.modelTier,
  });

  return {
    text,
    raw: data,
    meta,
    tier: config.modelTier,
  };
}

/**
 * Run a $0 Dvyra v2 dry-run check to verify key, tier permissions, and routing.
 */
export async function dryRunDvyra({ endUserIp = "health-check", client } = {}) {
  return optimizePromptWithDvyra({
    prompt: "Dvyra v2 health dry-run ping.",
    endUserIp,
    dryRun: true,
    cache: false,
    temperature: 0,
    maxTokens: 16,
    client,
  });
}

/**
 * Map Dvyra / OpenAI SDK errors into clean Kshitij AI / Dvyra-branded HTTP responses.
 */
export function mapDvyraError(error) {
  const status = error?.status ?? error?.statusCode ?? null;
  const headers = error?.headers;
  const retryAfterRaw =
    typeof headers?.get === "function"
      ? headers.get("retry-after")
      : headers?.["retry-after"] ?? headers?.["Retry-After"] ?? null;
  const retryAfter = retryAfterRaw ? String(retryAfterRaw).trim() : null;

  const requestId =
    typeof headers?.get === "function"
      ? headers.get("x-dvyra-request-id")
      : headers?.["x-dvyra-request-id"] ?? null;

  switch (status) {
    case 400:
      return {
        httpStatus: 400,
        code: "DV400",
        retryAfter: null,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-DV400): Invalid input or a sensitive API key was detected in your prompt. Remove any secrets and try again.",
      };

    case 401:
      console.error(
        "[ALERT] Dvyra 401 Unauthorized — check DVYRA_API_KEY in Vercel Environment Variables."
      );
      return {
        httpStatus: 503,
        code: "DV401",
        retryAfter: null,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-DV401): Gateway authentication needs attention. Kshitij AI is refreshing service credentials — please try again shortly.",
      };

    case 402:
      return {
        httpStatus: 402,
        code: "DV402",
        retryAfter: null,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-DV402): Daily AI quota reached for today. Please try again tomorrow.",
      };

    case 403:
      console.error(
        "[ALERT] Dvyra 403 Forbidden — check DVYRA_MODEL_TIER against project allowed_tiers in Dvyra Console."
      );
      return {
        httpStatus: 503,
        code: "DV403",
        retryAfter: null,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-DV403): Requested AI tier is restricted by gateway policy. Kshitij AI has been alerted.",
      };

    case 413:
      return {
        httpStatus: 413,
        code: "DV413",
        retryAfter: null,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-DV413): Your selected prompt is too long — please shorten it and try again.",
      };

    case 429:
      return {
        httpStatus: 429,
        code: "KS874",
        retryAfter,
        requestId,
        error: retryAfter
          ? `Kshitij AI Rate Limiter via Dvyra (CODE-KS874): Slow down! Please wait ${retryAfter} seconds and try again.`
          : "Kshitij AI Rate Limiter via Dvyra (CODE-KS874): Too many requests right now — please wait a few seconds and try again.",
      };

    case 503:
      return {
        httpStatus: 503,
        code: "DV503",
        retryAfter,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-DV503): AI Gateway is temporarily paused or upstream models are recovering. Please try again shortly.",
      };

    default:
      return {
        httpStatus: 502,
        code: "KS874",
        retryAfter: null,
        requestId,
        error:
          "Dvyra by Kshitij AI (CODE-KS874): Temporary gateway hiccup while optimizing your prompt. Please try again in a moment.",
      };
  }
}
