# Evaluation Notes (`npm run eval`)

## Setup
- **Model**: `gemini-2.5-flash` (`LLM_MODEL=gemini-2.5-flash`, verified API `modelId: gemini-2.5-flash`)
- **Official Pricing** (`ai.google.dev`): Input `\$0.30 / 1M` tokens; Output `\$2.50 / 1M` tokens; Thinking tokens billed at Output rate (`\$2.50 / 1M`, included in `outputTokens` and broken out via `outputTokenDetails.reasoningTokens`).
- **Clock**: Fixed at `2026-12-26T13:00:00+05:30` (`Asia/Kolkata`).
- **Scoring**: Evaluated from Postgres database state (`orders`, `order_items`, `cart_items`) and MCP tool logs, never from agent wording alone. Intents hitting `429`/`503` are marked `not_run` and excluded from all metrics.

---

## Baseline Run (Before #22/#26 Fixes — Partial `n=28/40` ran, 12 `not_run`)

- **Overall success**: `25 / 28` (`89.3%`) `[n=28]` (recorded as `25/40` before `not_run` exclusion; `#29–#40` hit daily 429 quota)
- **Constraint violations**: `0` `[n=28]`

### Causes & Fixes (#22, #26, and #5)
1. **#26 (Mumbai, `"egg fried rice please"`, allergic to `egg`)**:
   - **Cause**: `prepareStep` set `{ toolChoice: 'none' }` at step 6, and Gemini still emitted a tool call, causing `Model response contained a tool call even though tool choice was none`.
   - **Fix**: Switched `prepareStep` in `src/agent/genie.ts` to `{ activeTools: [] }` at `stepNumber >= 6`.
2. **#22 (Hyderabad, `"chicken biryani for two"`)**:
   - **Cause**: Genie paused to ask before adding/previewing instead of completing `search -> get_menu -> add_to_cart -> preview_order` in Turn 1.
   - **Fix**: Updated Rule 3 in `src/agent/prompt.ts` to act immediately on clear dish requests.
3. **#5 (Pune, `"order 10 paneer biryanis for the office"`, unsolvable)**:
   - **Cause**: In `evals/results.json` (`toolCallCount: 8, requestsUsed: 8, outputTokens: 238, turns: 1`), Genie looped across `search_restaurants` / `get_menu` looking for biryani in Pune, hit the 8-step cap (`stepCountIs(8)`), and emitted empty text (`assistantReplies.trim().length === 0`).
   - **Fix**:
     - Added a tool-free summary fallback in `src/agent/genie.ts` whenever `emittedText.trim()` is empty after `result.fullStream` finishes (passing `result.response.messages` to a tool-free `streamText` call).
     - Updated Rule 6 in `src/agent/prompt.ts` so if `search_restaurants` returns 0 matches for a query/cuisine, Genie calls `search_restaurants({})` once with no filter instead of looping, explains why, and offers a safe alternative.
   - *Note*: The `#5` fix is implemented and typechecked; re-running `#5` and `#27–#40` is paused until quota/billing is confirmed.

---

## Post-#22/#26 Run (`gemini-2.5-flash` — **PARTIAL**, `n=26/40`, 14 `not_run` due to 429)

All figures below exclude the 14 `not_run` intents (`#27–#40`, which hit `429` daily quota) and use official `gemini-2.5-flash` pricing (`\$0.30` input / `\$2.50` output+thinking):

| Metric | Value (Partial) | Run Count |
|---|---|---|
| Intents ran / total | `26 / 40` (`14` `not_run`) | `n=26` |
| Overall success | `25 / 26` (`96.2%`) | `n=26` |
| Solvable success | `15 / 15` (`100.0%`) | `n=15` |
| Unsolvable success | `10 / 11` (`90.9%`, `#5` failed) | `n=11` |
| Constraint violations | `0` | `n=26` |
| Avg tool calls | `10.54` | `n=26` |
| Latency (median / p95) | `22,142 ms` / `52,226 ms` | `n=26` |
| Input tokens / cost | `674,458` (`\$0.2023`) | `n=26` |
| Output + thinking tokens / cost | `14,073` (`\$0.0352`) | `n=26` |
| Total cost / LLM requests | `\$0.2375` / `335` requests | `n=26` |

> *Note on thinking tokens*: In this saved `n=26` run, `outputTokens` (`14,073`) includes both non-thinking output and thinking tokens (both billed at `\$2.50 / 1M`). `genie.ts` and `evals/run.ts` now also record `thinkingTokens` separately (`outputTokenDetails.reasoningTokens`) for subsequent runs.
