# Twiggy Genie

Order food from any AI assistant over **MCP** (Streamable HTTP) or through **Genie**, Twiggy's own streaming web chat agent.

- **Live URL**: https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com (Render Free Tier + Neon Postgres)
- **Repository**: `https://github.com/Prashant-Chava/Twiggy-Genie-order-food-from-any-AI-assistant-over-MCP`
- **Architecture**: See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Setup

```bash
npm install
cp .env.example .env   # set DATABASE_URL, GOOGLE_GENERATIVE_AI_API_KEY, LLM_MODEL
npm run db:migrate
npm run db:seed
npm run build:all
npm start
```

## Getting a Test Token (`curl`)

```bash
curl -s -X POST https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Returns `{"token":"..."}` (use the deployed URL in place of `http://localhost:3000` once deployed).

## MCP Client Config (Claude Desktop / Cursor)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

Or test interactively with MCP Inspector (`npx @modelcontextprotocol/inspector` → `Streamable HTTP` → `https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com/mcp` + `Authorization: Bearer <token>`).

## Tests & Evals

```bash
npm run typecheck
npm test
# Against deployed URL:
MCP_TEST_BASE_URL=https://your-app.onrender.com npx vitest run tests/integration/mcp.test.ts
EVAL_BASE_URL=https://your-app.onrender.com npm run eval -- --fresh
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

## Known Limits
- **Gemini Free Tier quota**: `gemini-2.5-flash` is capped at `15 RPM` / `500 RPD` on the current API key; full 40-intent eval completion (`#27–#40` + `#5` re-run) awaits quota reset or a billed key.
- **Unimplemented bonus items**: G2 (preference memory), Group orders, Voice I/O, and Hinglish have not been implemented yet.
- **Live cloud deployment**: `render.yaml` and CI (`.github/workflows/ci.yml`) are ready, but pushing to GitHub and deploying to a cloud host require authenticated GitHub/hosting access.
