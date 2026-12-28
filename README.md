# Prompt Optimizer Security Backend

![Powered by Dvyra Gateway](https://dvyra-gateway.kshitij-ai.workers.dev/v1/public/badge.svg)

Serverless proxy backend for the **Prompt Optimizer Chrome Extension**, powered by **Dvyra v2 Unified LLM Gateway (Kshitij AI)**.

## Architecture
- **Server-Side Only Secrets:** `DVYRA_API_KEY` lives strictly in Vercel Environment Variables — never exposed in Chrome Extension code.
- **Zero-Cost Logical Tier:** Defaults to `dvyra/free` (`$0` multi-provider free tier with automatic fallbacks across Gemini & Groq).
- **Per-User Rate Limiting:** Hashes each caller's IP with SHA-256 (`16` hex chars) and forwards it in `X-Dvyra-User`.
- **Opt-In Exact Caching:** Sends `X-Dvyra-Cache: true` for fast repeated optimizations.
- **Chrome Extension Compatibility:** Translates Dvyra v2's OpenAI response back into the legacy `{ candidates: [{ content: { parts: [{ text }] } }] }` shape expected by the published Chrome Web Store extension.
- **Kshitij AI / Dvyra Branded Error Mapping:** Gracefully handles `400`, `401`, `402`, `403`, `413`, `429` (respecting `Retry-After`), and `503`.

## Endpoints
| Route | Method | Description |
|---|---|---|
| `/` or `/health` or `/api/health` | `GET` | Service status & configuration check |
| `/api/health?dryRun=true` | `GET` | Live `$0.000000` dry-run against Dvyra v2 gateway |
| `/api/optimize` | `POST` | Main Chrome Extension endpoint (`{ "prompt": "..." }`) |

## Environment Variables (Vercel & Local)
Copy [`.env.example`](./.env.example) to `.env.local` for local work, and configure these in **Vercel → Project Settings → Environment Variables**:

```env
DVYRA_BASE_URL=https://dvyra-gateway.kshitij-ai.workers.dev/v1
DVYRA_API_KEY=dvyra_live_your_prompt_optimizer_key_here
DVYRA_MODEL_TIER=dvyra/free
```
