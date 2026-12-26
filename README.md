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

### Eval Results (`npm run eval` — 40 intents, `gemini-2.5-flash`, clock `13:00 Asia/Kolkata`)

| Metric | Baseline (Before Fixes) |
|---|---|
| Total intents | 40 |
| Overall task success | 25 / 40 (62.5%) |
| Solvable intents | 16 / 23 (69.6%) |
| Unsolvable intents (honest explanation + safe alt) | 9 / 17 (52.9%) |
| Constraint violations (diet / allergen / budget / preview gate) | **0** |
| Average tool calls | 6.97 |
| Latency (median / p95) | 26,101 ms / 53,877 ms |
| Total tokens | 728,678 |
| Estimated cost | \$0.1163 |

> Note: Intents `#29–#40` in the baseline run failed after exhausting the Google AI Studio Free Tier daily limit (`500 requests/day`). Real agent bugs found in `#22` and `#26` were fixed in [genie.ts](src/agent/genie.ts) and [prompt.ts](src/agent/prompt.ts) (details in [docs/EVAL_NOTES.md](docs/EVAL_NOTES.md)); a full post-fix re-run requires a reset quota window or billed key.
