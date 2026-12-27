# Twiggy Genie

Twiggy Genie is a food-ordering backend, remote MCP server, and streaming web chat agent built for the Twiggy dataset (120 restaurants across 6 Indian cities, 3,000 dishes). You can order through **Genie** in the browser or connect any MCP-capable client (Claude Desktop, Cursor, MCP Inspector) directly to `/mcp`.

- **Live deployment**: https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com
- **Repository**: https://github.com/Prashant-Chava/Twiggy-Genie-order-food-from-any-AI-assistant-over-MCP
- **Architecture & notes**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/DECISIONS.md](docs/DECISIONS.md) · [docs/EVAL_NOTES.md](docs/EVAL_NOTES.md)

## What's inside

- **Commerce API (`/api/*`)**: Auth (`scrypt` passwords + SHA-256 bearer tokens), user profiles with diet/allergens/budget/address, restaurant & menu search with haversine ETA and IST open-hours checks, single-restaurant carts, and an order lifecycle (`PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED`) with live SSE updates (`/api/orders/:id/events`).
- **MCP Server (`/mcp`)**: Streamable HTTP endpoint authenticated per user via `Authorization: Bearer <token>`, exposing `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.
- **Genie Web App (`/`)**: React + Vite streaming chat with visible tool calls, live cart updates, preference memory from past orders, and shareable group-order links (`/api/group`).
- **Server-enforced guardrails**: Diet (`veg`, `jain`, `eggetarian`, `nonveg`) and allergen checks run in `search_restaurants`, `get_menu`, `add_to_cart`, `preview_order`, `place_order`, and group-order endpoints. Single-use confirmation IDs are bound to user, cart contents, total, and delivery address; orders over ₹2,000 require explicit high-value confirmation; and restaurant `description` fields (which contain prompt injections in the dataset) are never returned by tools or passed to the model.

## Local setup

```bash
npm install
cp .env.example .env
# Fill in DATABASE_URL and your LLM provider key (e.g. GROQ_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY)
npm run db:migrate
npm run db:seed
npm run build:all
npm start
```

The server listens on `PORT` (default `3000`) and serves the REST API, `/mcp`, and the built React app from one Node process.

## Getting a test token

Create a fresh eval user and get a bearer token:

```bash
curl -s -X POST https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response:

```json
{"token":"..."}
```

For local testing, replace the host with `http://localhost:3000`.

## Connecting an MCP client

Use the token from `/api/eval/token` (or `/api/auth/login`) in your MCP client config (Claude Desktop / Cursor):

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

You can also inspect tools interactively with MCP Inspector (`npx @modelcontextprotocol/inspector`), choosing **Streamable HTTP** and passing the `Authorization: Bearer <token>` header.

## Tests & evals

Run typechecking and the Vitest suite (pointing `DATABASE_URL` at a local/test Postgres):

```bash
npm run typecheck
npm test
```

Run the MCP integration tests or the end-to-end eval script against a running server:

```bash
MCP_TEST_BASE_URL=https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com npx vitest run tests/integration/mcp.test.ts
EVAL_BASE_URL=https://twiggy-genie-order-food-from-any-ai-k65q.onrender.com npm run eval -- --fresh
```

### Eval summary

Recorded in `evals/results.json` from a partial run (`26 / 40` intents; intents `#27–#40` were skipped as `not_run` after hitting the Gemini free-tier daily quota of 500 req/day on `gemini-2.5-flash` at `13:00 Asia/Kolkata`):

| Metric | Result (n = 26) |
|---|---|
| Task success | 25 / 26 (96.2%) |
| Solvable intents | 15 / 15 (100.0%) |
| Unsolvable intents | 10 / 11 (90.9%, `#5` failed) |
| Constraint violations | 0 |
| Average tool calls | 10.54 |
| Latency (median / p95) | 22,142 ms / 52,226 ms |
| Total tokens (in / out+thinking) | 674,458 / 14,073 |
| Estimated cost (335 requests) | $0.2375 |

See [docs/EVAL_NOTES.md](docs/EVAL_NOTES.md) for per-intent failure notes.

## Known limitations

- **LLM rate limits**: Free-tier API keys (Gemini 15 RPM / 500 RPD, Groq `on_demand` 8,000 TPM / 100 RPD) will throttle sustained multi-turn eval runs.
- **Unimplemented bonus items**: Voice ordering, Hinglish support, and time/weather-based suggestions are not implemented.
