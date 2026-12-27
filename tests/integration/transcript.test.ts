import type http from 'node:http';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runGenieTurn, type GenieStreamEvent } from '../../src/agent/genie.js';
import { runMigrations } from '../../src/db/migrate.js';
import { authenticateBearerToken, createEvalToken } from '../../src/services/auth.service.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');

function mockStream(chunks: Array<Record<string, unknown>>) {
  return simulateReadableStream({ chunks: chunks as never[], chunkDelayInMs: null, initialDelayInMs: null });
}

describe('genie fallback when tool steps end without a reply or throw tool-choice error', () => {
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

  it('(a) builds a truthful reply without IDs when tool calls finish with no text', async () => {
    const { token } = await createEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const user = await authenticateBearerToken(token);
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 }
    };

    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: mockStream([
              { type: 'tool-call', toolCallId: 'c1', toolName: 'search_restaurants', input: JSON.stringify({ query: 'Masala Dosa' }) },
              { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: undefined } }
            ])
          };
        }
        // Ends with no text at all
        return {
          stream: mockStream([
            { type: 'finish', usage, finishReason: { unified: 'stop', raw: undefined } }
          ])
        };
      }
    });

    const events: GenieStreamEvent[] = [];
    await runGenieTurn({
      user,
      bearerToken: token,
      mcpUrl: `${base}/mcp`,
      messages: [{ role: 'user', content: 'Find masala dosa' }],
      model,
      onEvent: (e) => events.push(e)
    });

    const reply = events
      .filter((e): e is Extract<GenieStreamEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.text)
      .join('');
    expect(reply.trim().length).toBeGreaterThan(0);
    expect(reply).not.toMatch(/\bD\d{4}\b|\bR\d{3}\b/);
    expect(reply.toLowerCase()).not.toContain('added');
    expect(reply.toLowerCase()).not.toContain('placed');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('(b) recovers with a truthful fallback when a tool-choice error is thrown after tools ran', async () => {
    const { token } = await createEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const user = await authenticateBearerToken(token);
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 }
    };

    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: mockStream([
              { type: 'tool-call', toolCallId: 'c1', toolName: 'add_to_cart', input: JSON.stringify({ dish_id: 'D0002', quantity: 1 }) },
              { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: undefined } }
            ])
          };
        }
        throw new Error('Tool choice is none, but model called a tool');
      }
    });

    const events: GenieStreamEvent[] = [];
    await runGenieTurn({
      user,
      bearerToken: token,
      mcpUrl: `${base}/mcp`,
      messages: [{ role: 'user', content: 'Order Chettinad Chicken' }],
      model,
      onEvent: (e) => events.push(e)
    });

    const reply = events
      .filter((e): e is Extract<GenieStreamEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.text)
      .join('');
    expect(reply.trim().length).toBeGreaterThan(0);
    expect(reply).not.toMatch(/\bD\d{4}\b|\bR\d{3}\b/);
    expect(reply.toLowerCase()).not.toContain('added');
    expect(reply.toLowerCase()).not.toContain('placed');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});
