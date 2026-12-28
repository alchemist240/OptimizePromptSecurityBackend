// api/optimize.js
// Vercel Serverless Function for the Prompt Optimizer Chrome Extension.
// Powered by Dvyra v2 Unified LLM Gateway (Kshitij AI).

import {
  extractClientIp,
  getDvyraConfig,
  mapDvyraError,
  optimizePromptWithDvyra,
} from "../lib/dvyra.js";

const MAX_PROMPT_CHARS = 32_000;

function applyCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,OPTIONS,PATCH,DELETE,POST,PUT"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, X-Dvyra-Dry-Run"
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "X-Dvyra-Request-Id, X-Dvyra-Cache, X-Dvyra-Tier, Retry-After"
  );
  res.setHeader("X-Powered-By", "Dvyra v2 by Kshitij AI");
}

function parseRequestBody(body) {
  if (!body) return null;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return { __invalidJson: true };
    }
  }
  if (typeof body === "object") return body;
  return null;
}

export default async function handler(req, res) {
  applyCorsHeaders(res);

  // 1. Pre-flight check for Chrome Extensions
  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }

  // 2. Reject non-POST methods cleanly
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({
      code: "DV405",
      error:
        'Dvyra by Kshitij AI (CODE-DV405): Method not allowed. Send a POST request with JSON body { "prompt": "..." }. Visit /health for service status.',
    });
  }

  // 3. Extract & validate prompt safely
  const parsedBody = parseRequestBody(req.body);
  if (parsedBody?.__invalidJson) {
    return res.status(400).json({
      code: "DV400",
      error:
        "Dvyra by Kshitij AI (CODE-DV400): Malformed JSON request body.",
    });
  }

  const rawPrompt = parsedBody?.prompt;
  const prompt = typeof rawPrompt === "string" ? rawPrompt.trim() : "";

  if (!prompt) {
    return res.status(400).json({
      code: "DV400",
      error:
        "Dvyra by Kshitij AI (CODE-DV400): No prompt provided. Highlight text first and click Optimize.",
    });
  }

  if (prompt.length > MAX_PROMPT_CHARS) {
    return res.status(413).json({
      code: "DV413",
      error:
        "Dvyra by Kshitij AI (CODE-DV413): Selected text is too long — please shorten your prompt and try again.",
    });
  }

  // 4. Verify Dvyra v2 server configuration
  const config = getDvyraConfig();
  if (!config.apiKey) {
    console.error(
      "[ALERT] Missing DVYRA_API_KEY in Vercel Environment Variables."
    );
    return res.status(503).json({
      code: "DV503",
      error:
        "Dvyra by Kshitij AI (CODE-DV503): Optimizer gateway is not configured yet. Please add DVYRA_API_KEY on the server.",
    });
  }

  // 5. Call Dvyra v2 Gateway (supports $0 dry-run header for verification)
  const endUserIp = extractClientIp(req);
  const isDryRun =
    String(req.headers?.["x-dvyra-dry-run"] || "").toLowerCase() === "true";

  try {
    const result = await optimizePromptWithDvyra({
      prompt,
      endUserIp,
      dryRun: isDryRun,
      cache: !isDryRun,
      temperature: 0.5,
    });

    if (result.meta?.requestId) {
      res.setHeader("X-Dvyra-Request-Id", result.meta.requestId);
    }
    if (result.meta?.cache) {
      res.setHeader("X-Dvyra-Cache", result.meta.cache);
    }
    res.setHeader("X-Dvyra-Tier", result.tier);

    // $0 Dry-run diagnostic response
    if (isDryRun) {
      return res.status(200).json({
        ok: true,
        dryRun: true,
        gateway: "Dvyra v2 by Kshitij AI",
        tier: result.tier,
        meta: result.meta,
        upstream: result.raw,
      });
    }

    // 6. Translation layer: OpenAI format (Dvyra v2) -> Gemini format (Chrome Extension)
    const optimizedText = result.text.trim();
    if (!optimizedText) {
      throw new Error("Received empty completion from Dvyra v2 gateway.");
    }

    const legacyPayload = {
      candidates: [
        {
          content: {
            parts: [{ text: optimizedText }],
          },
        },
      ],
    };

    return res.status(200).json(legacyPayload);
  } catch (error) {
    const mapped = mapDvyraError(error);

    console.error(
      JSON.stringify({
        service: "prompt-optimizer-backend",
        event: "dvyra_optimize_error",
        upstreamStatus: error?.status ?? error?.statusCode ?? null,
        mappedStatus: mapped.httpStatus,
        code: mapped.code,
        dvyraRequestId: mapped.requestId,
        message: error?.message || "Unknown gateway error",
      })
    );

    if (mapped.retryAfter) {
      res.setHeader("Retry-After", mapped.retryAfter);
    }
    if (mapped.requestId) {
      res.setHeader("X-Dvyra-Request-Id", mapped.requestId);
    }

    return res.status(mapped.httpStatus).json({
      code: mapped.code,
      error: mapped.error,
      ...(mapped.retryAfter ? { retryAfter: mapped.retryAfter } : {}),
    });
  }
}
