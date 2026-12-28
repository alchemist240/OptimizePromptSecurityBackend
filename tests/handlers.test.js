import assert from "node:assert/strict";
import http from "node:http";
import { describe, it, beforeEach, afterEach } from "node:test";

import {
  DEFAULT_DVYRA_BASE_URL,
  DEFAULT_DVYRA_MODEL_TIER,
  extractClientIp,
  extractDvyraMeta,
  getDvyraConfig,
  hashEndUser,
  mapDvyraError,
  optimizePromptWithDvyra,
} from "../lib/dvyra.js";
import optimizeHandler from "../api/optimize.js";
import healthHandler from "../api/health.js";

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    ended: false,
    setHeader(key, value) {
      headers[key.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.ended = true;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
}

describe("lib/dvyra", () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it("defaults to Dvyra v2 gateway URL and dvyra/free tier", () => {
    delete process.env.DVYRA_BASE_URL;
    delete process.env.DVYRA_MODEL_TIER;
    delete process.env.DVYRA_API_KEY;

    const cfg = getDvyraConfig();
    assert.equal(cfg.baseURL, DEFAULT_DVYRA_BASE_URL);
    assert.equal(cfg.modelTier, DEFAULT_DVYRA_MODEL_TIER);
    assert.equal(cfg.apiKey, "");
  });

  it("hashes end-user IPs to deterministic 16-char hex digests", () => {
    const h1 = hashEndUser("203.0.113.42");
    const h2 = hashEndUser("203.0.113.42");
    const h3 = hashEndUser("198.51.100.7");

    assert.equal(h1.length, 16);
    assert.match(h1, /^[0-9a-f]{16}$/);
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
  });

  it("extracts first IP from x-forwarded-for", () => {
    assert.equal(
      extractClientIp({
        headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
      }),
      "1.2.3.4"
    );
    assert.equal(extractClientIp({ headers: {} }), "anonymous");
  });

  it("extracts traceability metadata from response headers", () => {
    const headers = new Headers({
      "x-dvyra-request-id": "req_123",
      "x-dvyra-provider": "gemini",
      "x-dvyra-model": "gemini-3.5-flash-lite",
      "x-dvyra-fallback-count": "1",
      "x-dvyra-cache": "HIT",
      "x-dvyra-cost-usd": "0.000000",
      "x-dvyra-overhead-ms": "12",
      "x-dvyra-downgraded": "false",
    });

    const meta = extractDvyraMeta(headers);
    assert.deepEqual(meta, {
      requestId: "req_123",
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      fallbackCount: 1,
      cache: "HIT",
      costUsd: "0.000000",
      overheadMs: "12",
      downgraded: false,
    });
  });

  it("sends X-Dvyra-User, X-Dvyra-Cache, and dvyra/free via OpenAI client", async () => {
    let capturedBody = null;
    let capturedOptions = null;

    const fakeClient = {
      chat: {
        completions: {
          create(body, options) {
            capturedBody = body;
            capturedOptions = options;
            return {
              withResponse: async () => ({
                data: {
                  choices: [{ message: { content: "Optimized prompt text" } }],
                },
                response: {
                  headers: new Headers({
                    "x-dvyra-request-id": "req_abc",
                    "x-dvyra-provider": "groq",
                    "x-dvyra-model": "openai/gpt-oss-20b",
                    "x-dvyra-fallback-count": "0",
                    "x-dvyra-cache": "MISS",
                    "x-dvyra-cost-usd": "0.000000",
                  }),
                },
              }),
            };
          },
        },
      },
    };

    const result = await optimizePromptWithDvyra({
      prompt: "make this prompt better",
      endUserIp: "203.0.113.10",
      client: fakeClient,
    });

    assert.equal(result.text, "Optimized prompt text");
    assert.equal(capturedBody.model, "dvyra/free");
    assert.equal(
      capturedOptions.headers["X-Dvyra-User"],
      hashEndUser("203.0.113.10")
    );
    assert.equal(capturedOptions.headers["X-Dvyra-Cache"], "true");
    assert.equal(capturedOptions.headers["X-Dvyra-Dry-Run"], undefined);
  });

  it("maps every Dvyra HTTP error status code with Kshitij AI / Dvyra branding", () => {
    const cases = [
      { status: 400, expectedHttp: 400, code: "DV400" },
      { status: 401, expectedHttp: 503, code: "DV401" },
      { status: 402, expectedHttp: 402, code: "DV402" },
      { status: 403, expectedHttp: 503, code: "DV403" },
      { status: 413, expectedHttp: 413, code: "DV413" },
      {
        status: 429,
        headers: new Headers({ "retry-after": "15" }),
        expectedHttp: 429,
        code: "KS874",
      },
      { status: 503, expectedHttp: 503, code: "DV503" },
      { status: 500, expectedHttp: 502, code: "KS874" },
    ];

    for (const c of cases) {
      const mapped = mapDvyraError({ status: c.status, headers: c.headers });
      assert.equal(mapped.httpStatus, c.expectedHttp);
      assert.equal(mapped.code, c.code);
      assert.match(mapped.error, /Kshitij AI/);
      assert.match(mapped.error, /Dvyra/);
    }

    const rateLimited = mapDvyraError({
      status: 429,
      headers: new Headers({ "retry-after": "12" }),
    });
    assert.equal(rateLimited.retryAfter, "12");
    assert.match(rateLimited.error, /12 seconds/);
  });
});

describe("API handlers", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.DVYRA_API_KEY;
    delete process.env.DVYRA_MODEL_TIER;
    delete process.env.DVYRA_BASE_URL;
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it("health handler returns 503 when DVYRA_API_KEY is missing and 200 when set", async () => {
    const res1 = createMockRes();
    await healthHandler({ method: "GET", headers: {}, query: {} }, res1);
    assert.equal(res1.statusCode, 503);
    assert.equal(res1.body.configured, false);
    assert.equal(res1.body.tier, "dvyra/free");

    process.env.DVYRA_API_KEY = "dvyra_live_test_key";
    const res2 = createMockRes();
    await healthHandler({ method: "GET", headers: {}, query: {} }, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.status, "operational");
    assert.equal(res2.body.brand, "Dvyra v2 by Kshitij AI");
  });

  it("optimize handler handles OPTIONS preflight, method guards, and input validation", async () => {
    const optRes = createMockRes();
    await optimizeHandler({ method: "OPTIONS", headers: {} }, optRes);
    assert.equal(optRes.statusCode, 200);
    assert.equal(optRes.headers["access-control-allow-origin"], "*");

    const getRes = createMockRes();
    await optimizeHandler({ method: "GET", headers: {} }, getRes);
    assert.equal(getRes.statusCode, 405);
    assert.match(getRes.body.error, /Dvyra by Kshitij AI/);

    const emptyRes = createMockRes();
    await optimizeHandler({ method: "POST", headers: {}, body: {} }, emptyRes);
    assert.equal(emptyRes.statusCode, 400);
    assert.match(emptyRes.body.error, /CODE-DV400/);

    const longRes = createMockRes();
    await optimizeHandler(
      { method: "POST", headers: {}, body: { prompt: "a".repeat(33_000) } },
      longRes
    );
    assert.equal(longRes.statusCode, 413);
    assert.match(longRes.body.error, /CODE-DV413/);

    const noKeyRes = createMockRes();
    await optimizeHandler(
      { method: "POST", headers: {}, body: { prompt: "hello" } },
      noKeyRes
    );
    assert.equal(noKeyRes.statusCode, 503);
    assert.match(noKeyRes.body.error, /CODE-DV503/);
  });
});

describe("End-to-end handler tests against mock Dvyra v2 gateway", () => {
  const origEnv = { ...process.env };
  let server;
  let baseUrl;
  let mockResponder;
  let lastRequest;

  beforeEach(async () => {
    lastRequest = null;
    mockResponder = (_req, _body, res) => {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "x-dvyra-request-id": "req_e2e_001",
        "x-dvyra-provider": "gemini",
        "x-dvyra-model": "gemini-3.5-flash-lite",
        "x-dvyra-fallback-count": "0",
        "x-dvyra-cache": "MISS",
        "x-dvyra-cost-usd": "0.000000",
        "x-dvyra-overhead-ms": "7",
      });
      res.end(
        JSON.stringify({
          id: "chatcmpl_test",
          object: "chat.completion",
          created: 1700000000,
          model: "gemini-3.5-flash-lite",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Refined, crystal-clear prompt.",
              },
              finish_reason: "stop",
            },
          ],
        })
      );
    };

    server = http.createServer((req, res) => {
      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk;
      });
      req.on("end", () => {
        lastRequest = {
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: rawBody ? JSON.parse(rawBody) : null,
        };
        mockResponder(req, lastRequest.body, res);
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}/v1`;

    process.env.DVYRA_BASE_URL = baseUrl;
    process.env.DVYRA_API_KEY = "dvyra_live_mock_key";
    process.env.DVYRA_MODEL_TIER = "dvyra/free";
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await new Promise((resolve) => server.close(resolve));
  });

  it("translates Dvyra v2 response into Chrome Extension legacy Gemini format", async () => {
    const res = createMockRes();
    await optimizeHandler(
      {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.55" },
        body: { prompt: "make this prompt better" },
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      candidates: [
        {
          content: {
            parts: [{ text: "Refined, crystal-clear prompt." }],
          },
        },
      ],
    });
    assert.equal(lastRequest.url, "/v1/chat/completions");
    assert.equal(lastRequest.headers.authorization, "Bearer dvyra_live_mock_key");
    assert.equal(lastRequest.headers["x-dvyra-user"], hashEndUser("203.0.113.55"));
    assert.equal(lastRequest.headers["x-dvyra-cache"], "true");
    assert.equal(lastRequest.body.model, "dvyra/free");
    assert.equal(res.headers["x-dvyra-request-id"], "req_e2e_001");
  });

  it("supports $0 dry-run through /api/health?dryRun=true", async () => {
    const res = createMockRes();
    await healthHandler(
      {
        method: "GET",
        headers: { "x-real-ip": "198.51.100.9" },
        query: { dryRun: "true" },
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.dryRun.ok, true);
    assert.equal(res.body.dryRun.costUsd, "$0.000000");
    assert.equal(lastRequest.headers["x-dvyra-dry-run"], "true");
    assert.equal(lastRequest.headers["x-dvyra-cache"], undefined);
  });

  it("maps upstream 429 rate-limit with Retry-After to branded response", async () => {
    mockResponder = (_req, _body, res) => {
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": "18",
        "x-dvyra-request-id": "req_rl_429",
      });
      res.end(
        JSON.stringify({
          error: { message: "Per-user RPM limit exceeded" },
        })
      );
    };

    const res = createMockRes();
    await optimizeHandler(
      {
        method: "POST",
        headers: { "x-forwarded-for": "192.0.2.1" },
        body: { prompt: "optimize me" },
      },
      res
    );

    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["retry-after"], "18");
    assert.equal(res.body.code, "KS874");
    assert.match(res.body.error, /Kshitij AI Rate Limiter via Dvyra/);
    assert.match(res.body.error, /18 seconds/);
  });
});
