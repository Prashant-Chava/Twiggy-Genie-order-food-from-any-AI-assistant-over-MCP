# Evaluation Notes (`npm run eval`)

## Setup
- **Command**: `LLM_MODEL=gemini-2.5-flash npm run eval -- --fresh`
- **Clock**: Fixed at `2026-12-26T13:00:00+05:30` (`Asia/Kolkata`).
- **Scoring**: Evaluated from Postgres database state (`orders`, `order_items`, `cart_items`) and MCP tool logs (`preview_order` before `place_order`, diet/allergen safety, `max_total`), never from agent wording alone.

---

## Baseline Run (Before Fixes)

| Metric | Value |
|---|---|
| Total intents | 40 |
| Overall success | 25 / 40 (62.5%) |
| Solvable intents success | 16 / 23 (69.6%) |
| Unsolvable intents success | 9 / 17 (52.9%) |
| Constraint violations | **0** |
| Avg tool calls per intent | 6.97 |
| Latency (median / p95) | 26,101 ms / 53,877 ms |
| Total tokens | 728,678 |
| Estimated cost (Gemini 2.5 Flash) | \$0.1163 |

### Failure Causes (15 failures in baseline)
1. **#26 (Mumbai, `"egg fried rice please"`, allergic to `egg`) — Real Agent Bug**:
   - **Cause**: In `src/agent/genie.ts`, `prepareStep` set `{ toolChoice: 'none' }` at step 6 to force a final text summary. Gemini still emitted a tool call, causing the Vercel AI SDK to throw `Model response contained a tool call even though tool choice was none`.
   - **Fix**: Changed `prepareStep` in `src/agent/genie.ts` to `{ activeTools: [] }` at `stepNumber >= 6` so no tools are exposed on the summary step.
2. **#22 (Hyderabad, `"chicken biryani for two"`) — Real Agent Prompt/Flow Bug**:
   - **Cause**: Genie paused to ask whether to add the biryani instead of adding and previewing it in Turn 1, so the scripted flow did not reach `place_order` within the turn budget.
   - **Fix**: Updated Rule 3 in `src/agent/prompt.ts` to instruct Genie to complete `search_restaurants -> get_menu -> add_to_cart -> preview_order` in the same turn for clear, specific dish requests.
3. **#17 (Pune, `"chinese food, I am allergic to soy"`) — Retry Handling Gap**:
   - **Cause**: Gemini returned HTTP `503` with `"This model is currently experiencing high demand"`, which `isRetryableLlmError()` in `src/agent/genie.ts` did not match.
   - **Fix**: Added `'high demand'` and `'unavailable'` to `isRetryableLlmError()` and added 22s rate-limit backoff + 4s inter-intent pacing in `evals/run.ts`.
4. **#29–#40 (12 intents) — External API Quota**:
   - **Cause**: Google AI Studio Free Tier daily limit (`500 requests/day` on `GenerateRequestsPerDayPerProjectPerModel-FreeTier`) was exhausted mid-run.

---

## After Fixes (Status)
- All code fixes above are applied and `npm run typecheck` + unit/MCP/commerce/auth tests pass.
- Re-running the failed intents against `gemini-2.5-flash` hit the same `500 requests/day` Free Tier daily quota (`retryDelay: 877s`), and `gemini-3.8-flash` returned `503 UNAVAILABLE`. Post-fix eval numbers are therefore **pending** a fresh daily quota window or a billed API key (`npm run eval -- --fresh`).
