// api/health.js
// Root & /health status endpoint so optimize-prompt-security-backend.vercel.app
// returns a live Kshitij AI / Dvyra v2 health payload instead of Vercel's 404.

import {
  dryRunDvyra,
  extractClientIp,
  getDvyraConfig,
  mapDvyraError,
} from "../lib/dvyra.js";

function applyHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Dvyra-Dry-Run");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Powered-By", "Dvyra v2 by Kshitij AI");
}

export default async function handler(req, res) {
  applyHeaders(res);

  if (req.method === "OPTIONS" || req.method === "HEAD") {
    res.status(200).end();
    return;
  }

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET, HEAD, OPTIONS");
    return res.status(405).json({
      code: "DV405",
      error:
        "Dvyra by Kshitij AI (CODE-DV405): Health endpoint only accepts GET requests.",
    });
  }

  const config = getDvyraConfig();
  const isConfigured = Boolean(config.apiKey);
  const queryDryRun =
    String(req.query?.dryRun ?? req.query?.dry_run ?? "").toLowerCase() ===
    "true";
  const headerDryRun =
    String(req.headers?.["x-dvyra-dry-run"] || "").toLowerCase() === "true";
  const runDryRun = queryDryRun || headerDryRun;

  const basePayload = {
    service: "Prompt Optimizer Security Backend",
    brand: "Dvyra v2 by Kshitij AI",
    status: isConfigured ? "operational" : "needs_configuration",
    configured: isConfigured,
    tier: config.modelTier,
    gateway: config.baseURL,
    endpoints: {
      optimize: "POST /api/optimize",
      health: "GET /api/health",
      dryRun: "GET /api/health?dryRun=true",
    },
    timestamp: new Date().toISOString(),
  };

  if (!runDryRun) {
    return res.status(isConfigured ? 200 : 503).json(basePayload);
  }

  if (!isConfigured) {
    return res.status(503).json({
      ...basePayload,
      dryRun: {
        ok: false,
        code: "DV503",
        error:
          "Dvyra by Kshitij AI (CODE-DV503): Cannot run dry-run because DVYRA_API_KEY is not set on this server.",
      },
    });
  }

  try {
    const result = await dryRunDvyra({ endUserIp: extractClientIp(req) });
    return res.status(200).json({
      ...basePayload,
      dryRun: {
        ok: true,
        costUsd: "$0.000000",
        meta: result.meta,
      },
    });
  } catch (error) {
    const mapped = mapDvyraError(error);
    if (mapped.retryAfter) {
      res.setHeader("Retry-After", mapped.retryAfter);
    }
    return res.status(mapped.httpStatus).json({
      ...basePayload,
      status: "degraded",
      dryRun: {
        ok: false,
        code: mapped.code,
        error: mapped.error,
      },
    });
  }
}
