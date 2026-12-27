/** Runs the real agent loop, /mcp and database with a scripted model (no LLM key needed). */
import type http from 'node:http';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runGenieTurn, type GenieStreamEvent } from '../../src/agent/genie.js';
import { extractAllergensFromText, extractBudgetFromText, isClearYes } from '../../src/agent/session.js';
import { runMigrations } from '../../src/db/migrate.js';
import { authenticateBearerToken, createEvalToken } from '../../src/services/auth.service.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');
type Step = { tool: string; input: object } | { text: string };

function scripted(steps: Step[]) {
  let i = 0;
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 }
  };
  return new MockLanguageModelV3({
    doStream: async () => {
      const step = steps[i++] ?? { text: 'done' };
      const finish = { type: 'finish' as const, usage, finishReason: { unified: 'tool' in step ? ('tool-calls' as const) : ('stop' as const), raw: undefined } };
      const chunks =
        'tool' in step
          ? [{ type: 'tool-call' as const, toolCallId: `c${i}`, toolName: step.tool, input: JSON.stringify(step.input) }, finish]
          : [{ type: 'text-start' as const, id: 't' }, { type: 'text-delta' as const, id: 't', delta: step.text }, { type: 'text-end' as const, id: 't' }, finish];
      return { stream: simulateReadableStream({ chunks, chunkDelayInMs: null, initialDelayInMs: null }) };
    }
  });
}

describe('chat flow with a scripted model', () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    await runMigrations();
    server = createApp({ clock: NOON_IST }).listen(0);
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function newChat() {
    const { token } = await createEvalToken({ diet: 'nonveg', allergens: [], city: 'Hyderabad' });
    const user = await authenticateBearerToken(token);
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    let sessionId: string | undefined;
    return async (text: string, steps: Step[]) => {
      const events: GenieStreamEvent[] = [];
      const model = scripted(steps);
      messages.push({ role: 'user', content: text });
      await runGenieTurn({ user, bearerToken: token, mcpUrl: `${base}/mcp`, sessionId, messages: [...messages], model, onEvent: (e) => events.push(e) });
      let reply = '';
      for (const e of events) {
        if (e.type === 'session') sessionId = e.sessionId;
        if (e.type === 'text-delta') reply += e.text;
        if (e.type === 'error') throw new Error(e.message);
      }
      messages.push({ role: 'assistant', content: reply });
      const results = events.flatMap((e) => (e.type === 'tool-result' ? [e.output as Record<string, any>] : []));
      return { results, events, model };
    };
  }
  const findBiryani = { tool: 'search_restaurants', input: { query: 'chicken biryani', veg: 'nonveg', limit: 5 } };

  it('lets the user raise the budget, and remembers the last tool results', async () => {
    const say = await newChat();
    const low = await say('chicken biryani under 100', [findBiryani, { text: 'Too cheap.' }]);
    expect(low.results[0]!.no_match.code).toBe('OVER_BUDGET');

    const high = await say('my budget is 1,000', [findBiryani, { text: 'Found some.' }]);
    const dish = high.results[0]!.restaurants[0].matched_dishes[0];
    expect(dish.price).toBeLessThanOrEqual(1000);

    const add = await say('add the first one', [{ tool: 'add_to_cart', input: { dish_id: dish.id, quantity: 1 } }, { tool: 'preview_order', input: {} }, { text: 'Confirm?' }]);
    expect(add.results[1]!.total).toBe(dish.price);
    expect(JSON.stringify(add.model.doStreamCalls[0]!.prompt)).toContain('tool-result');

    const tooMany = await say('make it 50', [{ tool: 'add_to_cart', input: { dish_id: dish.id, quantity: 50 } }, { tool: 'view_cart', input: {} }, { text: 'Over budget.' }]);
    expect(tooMany.results[0]!.code).toBe('BUDGET_EXCEEDED');
    expect(tooMany.results[1]!.total).toBe(dish.price);
  });

  it('a later "yes" cannot place an old preview; an immediate one can', async () => {
    const say = await newChat();
    const s = await say('chicken biryani', [findBiryani, { text: 'ok' }]);
    const id = s.results[0]!.restaurants[0].matched_dishes[0].id;
    await say('add it', [{ tool: 'add_to_cart', input: { dish_id: id, quantity: 1 } }, { tool: 'preview_order', input: {} }, { text: 'Confirm?' }]);
    await say('what else do they have?', [{ text: 'Want to see more?' }]);
    const stale = await say('yes', [{ tool: 'place_order', input: {} }, { text: 'no' }]);
    expect(stale.results[0]!.code).toBe('CONFIRMATION_GATE_BLOCKED');

    await say('show the order', [{ tool: 'preview_order', input: {} }, { text: 'Confirm?' }]);
    const ok = await say('yes, place the order', [{ tool: 'place_order', input: {} }, { text: 'Placed.' }]);
    expect(ok.results[0]!.status).toBe('PLACED');
  });

  it('reads budgets and allergy lists correctly', () => {
    expect(extractBudgetFromText('my budget is under 500.')).toBe(500);
    expect(extractBudgetFromText('1000 is my budget')).toBe(1000);
    expect(extractBudgetFromText('deliver under 30 minutes')).toBeNull();
    expect(extractAllergensFromText("I'm allergic to peanuts, soy and dairy")).toEqual(['peanut', 'dairy', 'soy']);
    expect(extractAllergensFromText('no nuts please')).toEqual(['peanut', 'tree_nut']);
    expect(extractAllergensFromText('nut allergy')).toEqual(['peanut', 'tree_nut']);
    expect(extractAllergensFromText('no onion and paneer tikka')).toEqual([]);
    expect(isClearYes('yes place the order')).toBe(true);
  });
});
