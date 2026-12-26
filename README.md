# Twiggy Genie

Order food from any AI assistant over **MCP** (Streamable HTTP) or through **Genie**, Twiggy's own streaming web chat agent.

## Architecture
- **Commerce API** (`/api/*`): Express + Postgres (Neon), strict TypeScript, Zod validation, `scrypt` password hashing, SHA-256 bearer token hashing, and a restart-safe DB-backed order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
- **Remote MCP Server** (`/mcp`): Official `@modelcontextprotocol/sdk` Streamable HTTP server exposing 8 typed tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`) with server-enforced diet, allergen, city, open-hours, confirmation-id, concurrency, and high-value (> ₹2,000) guardrails.
- **Genie Web Agent** (`/api/chat` + `web/`): Vercel AI SDK streaming agent that connects to `/mcp` as an MCP client (never calling services directly), with code-enforced session restriction tightening (Guardrail 4) and preview + clear-yes confirmation gates (Guardrail 8).

## Setup

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL, GOOGLE_GENERATIVE_AI_API_KEY, LLM_MODEL
npm run db:migrate
npm run db:seed
cd web && npm install && npm run build && cd ..
npm run dev
```

## Getting a Test Token (MCP & Eval Contract)

```powershell
$resp = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token `
  -ContentType "application/json" `
  -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
$resp.token
```

Use `Authorization: Bearer <token>` against `http://localhost:3000/mcp` (Streamable HTTP) in MCP Inspector (`npx @modelcontextprotocol/inspector`), Claude Desktop, or Cursor.

## Tests & Evals

```bash
npm run typecheck
npm test
npm run eval          # supports resume; pass --fresh to start over
```

### Eval Results (**PARTIAL** — `n=26/40` ran on `gemini-2.5-flash`, clock `13:00 Asia/Kolkata`)

> **Partial run notice**: `14` intents (`#27–#40`) hit Google AI Studio Free Tier `429` daily quota (`500 req/day`), are marked `not_run` in `evals/results.json`, and are **excluded** from every figure below. Official `gemini-2.5-flash` pricing (`\$0.30 / 1M` input, `\$2.50 / 1M` output & thinking) is applied.

| Metric | Baseline (Before #22/#26 Fixes) | Post-#22/#26 Run (**PARTIAL**) |
|---|---|---|
| Intents ran / total | `28 / 40` (`12` `not_run`) | `26 / 40` (`14` `not_run`) |
| Overall task success | `25 / 28` (`89.3%`, `n=28`; `25/40` raw) | `25 / 26` (`96.2%`, `n=26`) |
| Solvable intents | — | `15 / 15` (`100.0%`, `n=15`) |
| Unsolvable intents (honest explanation + safe alt) | — | `10 / 11` (`90.9%`, `n=11`; `#5` failed) |
| Constraint violations | `0` (`n=28`) | `0` (`n=26`) |
| Average tool calls | — | `10.54` (`n=26`) |
| Latency (median / p95) | — | `22,142 ms` / `52,226 ms` (`n=26`) |
| Input tokens / cost | — | `674,458` / `\$0.2023` (`n=26`) |
| Output + thinking tokens / cost | — | `14,073` / `\$0.0352` (`n=26`) |
| Total cost / LLM requests | — | `\$0.2375` / `335` (`n=26`) |

Details of `#22`, `#26`, and `#5` (fixed in code; re-run paused pending quota/billing) are in [docs/EVAL_NOTES.md](docs/EVAL_NOTES.md).
