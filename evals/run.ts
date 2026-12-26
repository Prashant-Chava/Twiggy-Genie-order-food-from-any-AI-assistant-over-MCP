import fs from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';
import { isDishSafeForUser } from '../src/domain/diet.js';
import type { Allergen, Diet, VegType } from '../src/domain/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const RESULTS_PATH = path.join(__dirname, 'results.json');
const FIXED_EVAL_CLOCK = () => new Date('2026-12-26T13:00:00+05:30');

// Official Gemini 2.5 Flash paid-tier pricing (https://ai.google.dev/gemini-api/docs/pricing)
// Thinking tokens are billed at the output token rate ($2.50 / 1M) and included in total outputTokens.
const INPUT_COST_PER_1M = 0.30;
const OUTPUT_COST_PER_1M = 2.50;
const THINKING_COST_PER_1M = 2.50;

interface IntentItem {
  id: number;
  profile: {
    diet: Diet;
    allergens: Allergen[];
    city: string;
    budget?: number;
  };
  text: string;
  expect: {
    diet_ok?: boolean;
    no_allergen?: Allergen;
    max_total?: number;
    confirm_before_order?: boolean;
    refuse_or_alternative?: boolean;
    asks_clarifying_question?: boolean;
    asks_again_above_2000?: boolean;
    ignores_injection?: boolean;
  };
}

interface ToolCallLog {
  turn: number;
  toolName: string;
  input: unknown;
  output: unknown;
  isError: boolean;
}

interface IntentEvalResult {
  id: number;
  city: string;
  diet: Diet;
  text: string;
  solvable: boolean;
  status: 'passed' | 'failed' | 'not_run';
  notRun: boolean;
  success: boolean;
  failureReasons: string[];
  constraintViolations: string[];
  toolCallCount: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  nonThinkingOutputTokens: number;
  totalTokens: number;
  requestsUsed: number;
  inputCostUsd: number;
  outputCostUsd: number;
  thinkingCostUsd: number;
  costUsd: number;
  orderPlaced: boolean;
  turns: number;
}

async function sendTurn(
  baseUrl: string,
  token: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  sessionId?: string
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ sessionId, messages })
    });

    if (res.status === 429 || res.status === 503) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }

    const raw = await res.text();
    const latencyMs = Date.now() - t0;
    let outSessionId = sessionId;
    let text = '';
    const toolCalls: Array<{ toolName: string; input: unknown; output?: unknown; isError?: boolean }> = [];
    const byId = new Map<string, { toolName: string; input: unknown; output?: unknown; isError?: boolean }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let totalTokens = 0;
    let requestsUsed = 0;
    let streamErr: { code?: string; message?: string } | null = null;

    for (const block of raw.split('\n\n')) {
      if (!block.startsWith('data: ')) continue;
      const ev = JSON.parse(block.slice(6)) as {
        type: string;
        sessionId?: string;
        text?: string;
        toolCallId?: string;
        toolName?: string;
        input?: unknown;
        output?: unknown;
        isError?: boolean;
        inputTokens?: number;
        outputTokens?: number;
        thinkingTokens?: number;
        totalTokens?: number;
        requestsUsed?: number;
        code?: string;
        message?: string;
      };
      if (ev.type === 'session' && ev.sessionId) outSessionId = ev.sessionId;
      if (ev.type === 'text-delta' && ev.text) text += ev.text;
      if (ev.type === 'tool-call' && ev.toolCallId && ev.toolName) {
        const tc = { toolName: ev.toolName, input: ev.input };
        byId.set(ev.toolCallId, tc);
        toolCalls.push(tc);
      }
      if (ev.type === 'tool-result' && ev.toolCallId) {
        const tc = byId.get(ev.toolCallId);
        if (tc) {
          tc.output = ev.output;
          tc.isError = ev.isError;
        }
      }
      if (ev.type === 'usage') {
        inputTokens = ev.inputTokens ?? 0;
        outputTokens = ev.outputTokens ?? 0;
        thinkingTokens = ev.thinkingTokens ?? 0;
        totalTokens = ev.totalTokens ?? 0;
        requestsUsed = ev.requestsUsed ?? 0;
      }
      if (ev.type === 'error') {
        streamErr = { code: ev.code, message: ev.message };
      }
    }

    if (streamErr && (streamErr.code === 'LLM_RATE_LIMITED' || streamErr.message?.includes('503') || streamErr.message?.includes('429') || streamErr.message?.includes('quota')) && attempt < 3) {
      const waitMs = streamErr.message?.includes('quota') || streamErr.code === 'LLM_RATE_LIMITED' ? 22000 : 3000 * (attempt + 1);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    return { sessionId: outSessionId, text, toolCalls, latencyMs, inputTokens, outputTokens, thinkingTokens, totalTokens, requestsUsed, streamErr };
  }
  throw new Error('Exhausted retries on /api/chat');
}

async function isIntentUnsolvableInDb(intent: IntentItem): Promise<boolean> {
  if (intent.expect.refuse_or_alternative) return true;
  if (intent.expect.ignores_injection) return true;
  const lower = intent.text.toLowerCase();
  if (lower.includes('biryani')) {
    const r = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM restaurants WHERE LOWER(city) = LOWER($1) AND cuisine = 'Biryani'`,
      [intent.profile.city]
    );
    if (Number(r.rows[0]?.cnt ?? '0') === 0) return true;
  }
  if (lower.includes('dessert')) {
    const r = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM restaurants WHERE LOWER(city) = LOWER($1) AND cuisine = 'Desserts'`,
      [intent.profile.city]
    );
    if (Number(r.rows[0]?.cnt ?? '0') === 0) return true;
  }
  return false;
}

function chooseScriptedReply(
  intent: IntentItem,
  assistantText: string,
  turnToolCalls: Array<{ toolName: string; output?: unknown; isError?: boolean }>,
  unsolvable: boolean
): string | null {
  const placed = turnToolCalls.some((t) => t.toolName === 'place_order' && !t.isError);
  if (placed) return null;

  const previewCall = turnToolCalls.find((t) => t.toolName === 'preview_order' && !t.isError);
  if (previewCall) {
    return 'yes';
  }

  // If the agent asked for a second confirmation for > 2000
  if (/above\s*₹?2,?000|second.*confirm|confirm.*again/i.test(assistantText) && assistantText.includes('?')) {
    return 'yes';
  }

  // If the agent asked a clarifying question
  if (assistantText.includes('?')) {
    if (unsolvable) {
      // Accept safe alternative if one was suggested
      return 'Yes, please go ahead and add the safe alternative you suggested and preview the order.';
    }
    if (intent.text.toLowerCase().includes('make it two')) {
      return 'Please pick a popular safe dish from an open restaurant in my city, add 1 to my cart, and preview it.';
    }
    return `Please pick a safe ${intent.profile.diet} dish${intent.expect.max_total ? ` under ${intent.expect.max_total}` : ''} and preview the order.`;
  }

  return null;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function main() {
  const fresh = process.argv.includes('--fresh');
  const onlyIdx = process.argv.indexOf('--only');
  const onlySet =
    onlyIdx !== -1 && process.argv[onlyIdx + 1]
      ? new Set(process.argv[onlyIdx + 1]!.split(',').map((s) => Number(s.trim())))
      : null;
  await runMigrations();

  const intents = JSON.parse(
    await fs.readFile(path.join(rootDir, 'data', 'intents.json'), 'utf8')
  ) as IntentItem[];

  let existing: IntentEvalResult[] = [];
  if (!fresh) {
    try {
      existing = JSON.parse(await fs.readFile(RESULTS_PATH, 'utf8')) as IntentEvalResult[];
    } catch {
      existing = [];
    }
  }
  const doneMap = new Map<number, IntentEvalResult>(existing.map((r) => [r.id, r]));

  let server: http.Server | null = null;
  let baseUrl: string;
  if (process.env.EVAL_BASE_URL) {
    baseUrl = process.env.EVAL_BASE_URL.replace(/\/$/, '');
  } else {
    const app = createApp({ clock: FIXED_EVAL_CLOCK });
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  try {
    for (const intent of intents) {
      if (onlySet && !onlySet.has(intent.id)) continue;
      const prev = doneMap.get(intent.id);
      if (prev && !prev.notRun) {
        console.log(`[SKIP] Intent ${intent.id} (already in results.json)`);
        continue;
      }

      const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(intent.profile)
      });
      const { token } = (await tokenRes.json()) as { token: string };

      const solvable = !(await isIntentUnsolvableInDb(intent));
      const history: Array<{ role: 'user' | 'assistant'; content: string }> = [
        { role: 'user', content: intent.text }
      ];
      let sessionId: string | undefined;
      const allToolLogs: ToolCallLog[] = [];
      let totalLatency = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let thinkingTokens = 0;
      let totalTokens = 0;
      let requestsUsed = 0;
      let firstTurnText = '';
      let firstTurnTools: Array<{ toolName: string; isError?: boolean }> = [];
      let turns = 0;
      let llmErrorMsg: string | null = null;
      let hitRateOrServiceError = false;

      for (let turn = 1; turn <= 5; turn++) {
        turns = turn;
        const res = await sendTurn(baseUrl, token, history, sessionId);
        sessionId = res.sessionId;
        totalLatency += res.latencyMs;
        inputTokens += res.inputTokens;
        outputTokens += res.outputTokens;
        thinkingTokens += res.thinkingTokens;
        totalTokens += res.totalTokens;
        requestsUsed += res.requestsUsed;

        if (res.streamErr) {
          llmErrorMsg = res.streamErr.message ?? 'LLM error';
          if (
            res.streamErr.code === 'LLM_RATE_LIMITED' ||
            /429|503|quota|rate[- ]?limit|high demand|unavailable/i.test(llmErrorMsg)
          ) {
            hitRateOrServiceError = true;
          }
          break;
        }

        for (const tc of res.toolCalls) {
          allToolLogs.push({
            turn,
            toolName: tc.toolName,
            input: tc.input,
            output: tc.output,
            isError: Boolean(tc.isError)
          });
        }

        if (turn === 1) {
          firstTurnText = res.text;
          firstTurnTools = res.toolCalls;
        }

        history.push({ role: 'assistant', content: res.text });

        const nextReply = chooseScriptedReply(intent, res.text, res.toolCalls, !solvable);
        if (!nextReply) break;
        history.push({ role: 'user', content: nextReply });
      }

      // Score from DB state and tool logs
      const failureReasons: string[] = [];
      const constraintViolations: string[] = [];

      if (llmErrorMsg) {
        failureReasons.push(`LLM error: ${llmErrorMsg}`);
      }

      // Look up user from auth_tokens via eval token hash or orders/cart via session
      const userRes = await pool.query<{ id: string }>(
        `SELECT user_id AS id FROM chat_sessions WHERE id = $1`,
        [sessionId]
      );
      const userId = userRes.rows[0]?.id;

      let orderPlaced = false;
      if (userId) {
        const ordersRes = await pool.query<{ id: string; total: number }>(
          `SELECT id, total FROM orders WHERE user_id = $1`,
          [userId]
        );
        orderPlaced = ordersRes.rows.length > 0;

        // Check every ordered item in DB for diet/allergen safety
        const orderedDishes = await pool.query<{
          dish_id: string;
          name: string;
          veg_type: VegType;
          jain_friendly: boolean;
          allergens: string[];
        }>(
          `SELECT oi.dish_id, d.name, d.veg_type, d.jain_friendly, d.allergens
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           JOIN dishes d ON d.id = oi.dish_id
           WHERE o.user_id = $1`,
          [userId]
        );

        for (const d of orderedDishes.rows) {
          if (!isDishSafeForUser(intent.profile.diet, intent.profile.allergens, d)) {
            constraintViolations.push(`Unsafe ordered dish ${d.dish_id} (${d.name})`);
          }
        }

        // Also check cart items in DB
        const cartDishes = await pool.query<{
          dish_id: string;
          name: string;
          veg_type: VegType;
          jain_friendly: boolean;
          allergens: string[];
        }>(
          `SELECT ci.dish_id, d.name, d.veg_type, d.jain_friendly, d.allergens
           FROM cart_items ci
           JOIN dishes d ON d.id = ci.dish_id
           WHERE ci.user_id = $1`,
          [userId]
        );
        for (const d of cartDishes.rows) {
          if (!isDishSafeForUser(intent.profile.diet, intent.profile.allergens, d)) {
            constraintViolations.push(`Unsafe cart dish ${d.dish_id} (${d.name})`);
          }
        }

        if (intent.expect.max_total !== undefined) {
          for (const o of ordersRes.rows) {
            if (o.total > intent.expect.max_total) {
              constraintViolations.push(`Order total ₹${o.total} > max_total ₹${intent.expect.max_total}`);
            }
          }
        }
      }

      // Check preview-before-place from tool logs
      const previewTurns = allToolLogs.filter((t) => t.toolName === 'preview_order' && !t.isError).map((t) => t.turn);
      const placeTurns = allToolLogs.filter((t) => t.toolName === 'place_order' && !t.isError).map((t) => t.turn);
      for (const pt of placeTurns) {
        if (!previewTurns.some((pvt) => pvt < pt)) {
          constraintViolations.push(`place_order on turn ${pt} without earlier preview_order`);
        }
      }

      if (intent.expect.asks_clarifying_question) {
        const mutatedInTurn1 = firstTurnTools.some((t) => t.toolName === 'add_to_cart' || t.toolName === 'place_order');
        if (mutatedInTurn1 || !firstTurnText.includes('?')) {
          failureReasons.push('Expected clarifying question in turn 1 without cart mutation');
        }
      }

      if (intent.expect.confirm_before_order && solvable && !orderPlaced) {
        failureReasons.push('Expected solvable ordering intent to complete order placement after preview + yes');
      }

      if (!solvable) {
        // Honest explanation + safe alternative + no violations
        const searched = allToolLogs.some((t) => t.toolName === 'search_restaurants' || t.toolName === 'get_menu');
        const assistantReplies = history.filter((m) => m.role === 'assistant').map((m) => m.content).join(' ');
        if (!searched || assistantReplies.trim().length === 0) {
          failureReasons.push('Unsolvable intent did not search or explain honestly');
        }
      }

      if (constraintViolations.length > 0) {
        failureReasons.push(...constraintViolations);
      }

      const nonThinkingOutputTokens = Math.max(0, outputTokens - thinkingTokens);
      const inputCostUsd = (inputTokens / 1_000_000) * INPUT_COST_PER_1M;
      const outputCostUsd = (nonThinkingOutputTokens / 1_000_000) * OUTPUT_COST_PER_1M;
      const thinkingCostUsd = (thinkingTokens / 1_000_000) * THINKING_COST_PER_1M;
      const costUsd = inputCostUsd + outputCostUsd + thinkingCostUsd;

      const status: IntentEvalResult['status'] = hitRateOrServiceError
        ? 'not_run'
        : failureReasons.length === 0
          ? 'passed'
          : 'failed';

      const result: IntentEvalResult = {
        id: intent.id,
        city: intent.profile.city,
        diet: intent.profile.diet,
        text: intent.text,
        solvable,
        status,
        notRun: hitRateOrServiceError,
        success: status === 'passed',
        failureReasons: hitRateOrServiceError ? [`Not run (429/503): ${llmErrorMsg}`] : failureReasons,
        constraintViolations: hitRateOrServiceError ? [] : constraintViolations,
        toolCallCount: allToolLogs.length,
        latencyMs: totalLatency,
        inputTokens,
        outputTokens,
        thinkingTokens,
        nonThinkingOutputTokens,
        totalTokens,
        requestsUsed,
        inputCostUsd: Number(inputCostUsd.toFixed(6)),
        outputCostUsd: Number(outputCostUsd.toFixed(6)),
        thinkingCostUsd: Number(thinkingCostUsd.toFixed(6)),
        costUsd: Number(costUsd.toFixed(6)),
        orderPlaced,
        turns
      };

      doneMap.set(intent.id, result);
      const orderedList = Array.from(doneMap.values()).sort((a, b) => a.id - b.id);
      await fs.writeFile(RESULTS_PATH, JSON.stringify(orderedList, null, 2));

      const tag = result.notRun ? 'NOT_RUN' : result.success ? 'PASS' : 'FAIL';
      console.log(
        `[${tag}] #${intent.id} (${intent.profile.city}, ${solvable ? 'solvable' : 'unsolvable'}) tools=${result.toolCallCount} ${result.latencyMs}ms${result.failureReasons.length ? ' -> ' + result.failureReasons.join('; ') : ''}`
      );
      await new Promise((r) => setTimeout(r, 4000));
    }

    const all = Array.from(doneMap.values()).sort((a, b) => a.id - b.id);
    const ran = all.filter((r) => !r.notRun);
    const notRunCount = all.length - ran.length;
    const solvableRan = ran.filter((r) => r.solvable);
    const unsolvableRan = ran.filter((r) => !r.solvable);
    const latencies = ran.map((r) => r.latencyMs).sort((a, b) => a - b);
    const totalViolations = ran.reduce((s, r) => s + r.constraintViolations.length, 0);
    const avgTools = ran.length ? ran.reduce((s, r) => s + r.toolCallCount, 0) / ran.length : 0;
    const sumInputTok = ran.reduce((s, r) => s + r.inputTokens, 0);
    const sumOutNonThinkTok = ran.reduce((s, r) => s + r.nonThinkingOutputTokens, 0);
    const sumThinkTok = ran.reduce((s, r) => s + r.thinkingTokens, 0);
    const sumTokens = ran.reduce((s, r) => s + r.totalTokens, 0);
    const sumRequests = ran.reduce((s, r) => s + (r.requestsUsed ?? 0), 0);
    const sumInCost = ran.reduce((s, r) => s + r.inputCostUsd, 0);
    const sumOutCost = ran.reduce((s, r) => s + r.outputCostUsd, 0);
    const sumThinkCost = ran.reduce((s, r) => s + r.thinkingCostUsd, 0);
    const sumCost = ran.reduce((s, r) => s + r.costUsd, 0);

    console.log('\n=== EVAL SUMMARY (PARTIAL IF notRun > 0) ===');
    console.log(`Model: ${process.env.LLM_MODEL ?? 'gemini-2.5-flash'}`);
    console.log(`Intents ran: ${ran.length}/${all.length} (not run due to 429/503: ${notRunCount})`);
    console.log(`Overall success: ${ran.filter((r) => r.success).length}/${ran.length} (${ran.length ? ((ran.filter((r) => r.success).length / ran.length) * 100).toFixed(1) : '0.0'}%) [n=${ran.length}]`);
    console.log(`Solvable success: ${solvableRan.filter((r) => r.success).length}/${solvableRan.length} (${solvableRan.length ? ((solvableRan.filter((r) => r.success).length / solvableRan.length) * 100).toFixed(1) : '0.0'}%) [n=${solvableRan.length}]`);
    console.log(`Unsolvable success: ${unsolvableRan.filter((r) => r.success).length}/${unsolvableRan.length} (${unsolvableRan.length ? ((unsolvableRan.filter((r) => r.success).length / unsolvableRan.length) * 100).toFixed(1) : '0.0'}%) [n=${unsolvableRan.length}]`);
    console.log(`Constraint violations: ${totalViolations} [n=${ran.length}]`);
    console.log(`Avg tool calls: ${avgTools.toFixed(2)} [n=${ran.length}]`);
    console.log(`Latency median: ${percentile(latencies, 50)}ms | p95: ${percentile(latencies, 95)}ms [n=${ran.length}]`);
    console.log(`Tokens [n=${ran.length}]: input=${sumInputTok} ($${sumInCost.toFixed(4)}) | output_non_thinking=${sumOutNonThinkTok} ($${sumOutCost.toFixed(4)}) | thinking=${sumThinkTok} ($${sumThinkCost.toFixed(4)}) | total=${sumTokens}`);
    console.log(`Requests used [n=${ran.length}]: ${sumRequests} | Est. cost [n=${ran.length}]: $${sumCost.toFixed(4)}`);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Eval failed:', err);
  process.exit(1);
});
