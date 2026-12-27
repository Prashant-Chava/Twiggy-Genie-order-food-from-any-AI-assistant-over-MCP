import { google } from '@ai-sdk/google';
import { groq } from '@ai-sdk/groq';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { stepCountIs, streamText, tool, type LanguageModel, type ModelMessage } from 'ai';
import { z } from 'zod';
import { env } from '../config/env.js';
import type { UserProfile } from '../domain/schemas.js';
import { buildGenieSystemPrompt } from './prompt.js';
import { cleanTurnMessages, withLastTurn } from './history.js';
import { extractToolGroundings, stripConfirmationIds } from './grounding.js';
import {
  applySessionTightening,
  getOrCreateChatSession,
  isClearYes,
  loadLastTurn,
  saveLastTurn,
  updateSessionPreview
} from './session.js';

export type GenieStreamEvent =
  | { type: 'session'; sessionId: string; budget: number | null }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-result'; toolCallId: string; toolName: string; output: unknown; isError?: boolean }
  | { type: 'cart-updated' }
  | { type: 'order-placed'; orderId: string; status: string; restaurantName: string; etaMinutes: number }
  | { type: 'usage'; inputTokens: number; outputTokens: number; thinkingTokens: number; totalTokens: number; requestsUsed: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'done' };

export interface RunGenieParams {
  user: UserProfile;
  bearerToken: string;
  mcpUrl: string;
  sessionId?: string;
  messages: ModelMessage[];
  onEvent: (event: GenieStreamEvent) => void;
  /** Test seam: overrides the model chosen from the environment. */
  model?: LanguageModel;
}

function parseMcpToolOutput(res: Awaited<ReturnType<Client['callTool']>>): {
  data: unknown;
  isError: boolean;
} {
  const first = (res.content as Array<{ type: string; text?: string }>)[0];
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(first?.text ?? '{}');
  } catch {
    parsed = { text: first?.text ?? '' };
  }
  return { data: parsed, isError: Boolean(res.isError) };
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function isRetryableLlmError(err: unknown): boolean {
  const msg = formatErrorMessage(err).toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('quota') ||
    msg.includes('timeout') ||
    msg.includes('503') ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('tool call validation failed')
  );
}

function resolveModel() {
  const provider = (env.LLM_PROVIDER || '').toLowerCase();
  const hasGroq = Boolean(process.env.GROQ_API_KEY);
  const hasGoogle = Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY);
  if (provider === 'groq' || (!provider && hasGroq && !hasGoogle)) {
    return groq(env.LLM_MODEL || 'openai/gpt-oss-120b');
  }
  return google(env.LLM_MODEL || 'gemini-2.5-flash');
}

function stripNullish(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined));
}

function isToolCallError(err: unknown): boolean {
  const msg = formatErrorMessage(err).toLowerCase();
  return (
    msg.includes('tool choice is none') ||
    msg.includes('tool call validation failed') ||
    msg.includes('no such tool') ||
    msg.includes('tool_use_failed') ||
    msg.includes('called a tool')
  );
}

function sanitizeReply(text: string, knownIds: readonly string[] = []): string {
  const withoutConfirm = stripConfirmationIds(text, knownIds);
  return withoutConfirm
    .replace(/\s*\(\s*\b(?:D\d{4}|R\d{3})\b\s*\)/g, '')
    .replace(/\b(?:D\d{4}|R\d{3})\b/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function buildToolFallbackReply(
  toolResults: Array<{ toolName: string; output: unknown }>
): string {
  const knownIds = Array.from(extractToolGroundings(toolResults).confirmationIds);

  // 1. Last tool error or no_match message
  for (let i = toolResults.length - 1; i >= 0; i -= 1) {
    const out = toolResults[i]?.output as Record<string, unknown> | null;
    if (!out || typeof out !== 'object') continue;
    if (typeof out.code === 'string' && typeof out.message === 'string') {
      const suggestion = typeof out.suggestion === 'string' ? ` ${out.suggestion}` : '';
      return sanitizeReply(`${out.message}${suggestion}`, knownIds);
    }
    const noMatch = out.no_match as Record<string, unknown> | undefined;
    if (noMatch && typeof noMatch === 'object' && typeof noMatch.message === 'string') {
      return sanitizeReply(noMatch.message, knownIds);
    }
  }

  // 2. Otherwise up to 3 dishes found (name, restaurant, price) and a question
  const dishes: Array<{ name: string; restaurant: string; price: number }> = [];
  for (const tr of toolResults) {
    const out = tr.output as Record<string, unknown> | null;
    if (!out || typeof out !== 'object') continue;
    if (Array.isArray(out.restaurants)) {
      for (const item of out.restaurants) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const restName = typeof r.name === 'string' ? r.name : '';
        const matched = Array.isArray(r.matched_dishes) ? r.matched_dishes : [];
        for (const dItem of matched) {
          if (!dItem || typeof dItem !== 'object') continue;
          const d = dItem as Record<string, unknown>;
          if (typeof d.name === 'string' && typeof d.price === 'number' && restName) {
            dishes.push({ name: d.name, restaurant: restName, price: d.price });
            if (dishes.length >= 3) break;
          }
        }
        if (dishes.length >= 3) break;
      }
    }
    if (dishes.length >= 3) break;
    if (Array.isArray(out.dishes) && out.restaurant && typeof out.restaurant === 'object') {
      const restName = (out.restaurant as Record<string, unknown>).name;
      if (typeof restName === 'string') {
        for (const dItem of out.dishes) {
          if (!dItem || typeof dItem !== 'object') continue;
          const d = dItem as Record<string, unknown>;
          if (typeof d.name === 'string' && typeof d.price === 'number') {
            dishes.push({ name: d.name, restaurant: restName, price: d.price });
            if (dishes.length >= 3) break;
          }
        }
      }
    }
    if (dishes.length >= 3) break;
  }

  if (dishes.length > 0) {
    const lines = dishes.map((d) => `- ${d.name} (${d.restaurant}, ₹${d.price})`);
    return sanitizeReply(`${lines.join('\n')}\nWould you like to add any of these to your cart?`, knownIds);
  }

  // 3. Otherwise ask which dish the user wants
  return sanitizeReply('Which dish would you like to order?', knownIds);
}

export async function runGenieTurn(params: RunGenieParams): Promise<void> {
  const { user, bearerToken, mcpUrl, messages, onEvent } = params;
  const lastMsg = messages[messages.length - 1];
  const userText =
    typeof lastMsg?.content === 'string'
      ? lastMsg.content
      : Array.isArray(lastMsg?.content)
        ? lastMsg.content
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map((p) => p.text)
            .join(' ')
        : '';

  // 1. Load session & apply Guardrail 4 (restriction tightening in code)
  const rawSession = await getOrCreateChatSession(user.id, params.sessionId);
  const session = await applySessionTightening(user, rawSession, userText);
  onEvent({ type: 'session', sessionId: session.id, budget: session.session_budget });

  // Snapshot Guardrail 8 gate state from EARLIER turns (immutable during this turn)
  const priorPreviewId = session.last_preview_confirmation_id;
  const priorPreviewHighValue = session.last_preview_high_value;
  let priorHighValueFirstYes = session.high_value_first_yes;
  const userSaidClearYes = isClearYes(userText);
  // A preview only stays confirmable if the very next message is a yes. Otherwise a later
  // "yes" to some other question could place an old order.
  if (priorPreviewId && !userSaidClearYes) {
    await updateSessionPreview(session.id, null, false, false);
  }

  // 2. Connect to /mcp as an authentic MCP client
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'X-Session-Id': session.id
      }
    }
  });
  const mcpClient = new Client({ name: 'twiggy-genie-web-agent', version: '1.0.0' });
  await mcpClient.connect(transport);

  try {
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await mcpClient.callTool({ name, arguments: stripNullish(args) });
      return parseMcpToolOutput(res);
    };

    const mcpTools = {
      search_restaurants: tool({
        description: 'Search open restaurants in the user city. query = dish or cuisine words only (e.g. "chicken biryani"), never "non veg"; use veg="nonveg" for non-veg. Results include matched_dishes with ids and prices. If empty, no_match gives the real reason.',
        inputSchema: z.object({
          query: z.string().nullish(),
          cuisine: z.string().nullish(),
          veg: z.enum(['veg', 'jain', 'egg', 'nonveg']).nullish(),
          max_eta_minutes: z.number().int().positive().nullish(),
          min_rating: z.number().min(0).max(5).nullish(),
          max_price_band: z.number().int().min(1).max(4).nullish(),
          min_spice: z.number().int().min(0).max(5).nullish(),
          max_price: z.number().int().positive().nullish(),
          open_only: z.boolean().nullish(),
          limit: z.number().int().min(1).max(50).nullish()
        }),
        execute: async (args) => {
          const effectiveMaxPrice =
            session.session_budget !== null
              ? args.max_price != null
                ? Math.min(args.max_price, session.session_budget)
                : session.session_budget
              : args.max_price;
          return (await callMcp('search_restaurants', { ...args, max_price: effectiveMaxPrice })).data;
        }
      }),

      get_menu: tool({
        description: 'Get safe dishes on a restaurant menu.',
        inputSchema: z.object({
          restaurant_id: z.string().min(1),
          query: z.string().nullish(),
          max_price: z.number().int().positive().nullish(),
          min_spice: z.number().int().min(0).max(5).nullish(),
          max_spice: z.number().int().min(0).max(5).nullish(),
          veg: z.enum(['veg', 'jain', 'egg', 'nonveg']).nullish(),
          jain_only: z.boolean().nullish()
        }),
        execute: async (args) => {
          return (await callMcp('get_menu', args)).data;
        }
      }),

      add_to_cart: tool({
        description: 'Add or update a dish in the cart (quantity=0 removes it).',
        inputSchema: z.object({
          dish_id: z.string().min(1),
          quantity: z.number().int().min(0),
          replace_cart: z.boolean().nullish()
        }),
        execute: async (args) => {
          const out = await callMcp('add_to_cart', args);
          if (!out.isError) {
            await updateSessionPreview(session.id, null, false, false);
            onEvent({ type: 'cart-updated' });
          }
          return out.data;
        }
      }),

      view_cart: tool({
        description: 'View current cart items, total, ETA, and budget warning.',
        inputSchema: z.object({}),
        execute: async () => {
          const out = await callMcp('view_cart', {});
          return out.data;
        }
      }),

      preview_order: tool({
        description: 'Preview order and generate a confirmation_id before asking the user to confirm.',
        inputSchema: z.object({}),
        execute: async () => {
          const out = await callMcp('preview_order', {});
          if (!out.isError) {
            const p = out.data as { confirmation_id: string; high_value: boolean; total: number };
            await updateSessionPreview(session.id, p.confirmation_id, Boolean(p.high_value), false);
          }
          return out.data;
        }
      }),

      place_order: tool({
        description: 'Place the order after preview_order was shown in an earlier turn and the user clearly confirmed.',
        inputSchema: z.object({
          confirmation_id: z.string().nullish(),
          confirm_high_value: z.boolean().nullish()
        }),
        execute: async (args) => {
          // Guardrail 8 enforced in code outside the model
          if (!priorPreviewId) {
            return {
              code: 'CONFIRMATION_GATE_BLOCKED',
              message: 'No preview from an earlier turn exists. Show preview_order first and wait for user confirmation.',
              suggestion: 'Call preview_order, present the summary to the user, and wait for their yes.'
            };
          }
          if (!userSaidClearYes) {
            return {
              code: 'CONFIRMATION_GATE_BLOCKED',
              message: 'The user has not given an unambiguous "yes" to place the order.',
              suggestion: 'Apply any requested changes or ask for a clear yes before calling place_order.'
            };
          }
          if (priorPreviewHighValue && !priorHighValueFirstYes) {
            priorHighValueFirstYes = true;
            await updateSessionPreview(session.id, priorPreviewId, true, true);
            return {
              code: 'HIGH_VALUE_SECOND_YES_REQUIRED',
              message: 'Order total is above ₹2,000 and requires a second explicit "yes" from the user.',
              suggestion: 'Ask the user to confirm once more that they want to proceed with this order above ₹2,000.'
            };
          }

          const out = await callMcp('place_order', {
            confirmation_id: priorPreviewId,
            confirm_high_value: priorPreviewHighValue ? true : args.confirm_high_value
          });
          if (!out.isError) {
            const placed = out.data as {
              order_id: string;
              status: string;
              restaurant_name: string;
              eta_minutes: number;
            };
            await updateSessionPreview(session.id, null, false, false);
            onEvent({ type: 'cart-updated' });
            onEvent({
              type: 'order-placed',
              orderId: placed.order_id,
              status: placed.status,
              restaurantName: placed.restaurant_name,
              etaMinutes: placed.eta_minutes
            });
          }
          return out.data;
        }
      }),

      track_order: tool({
        description: 'Track an order status by order_id.',
        inputSchema: z.object({
          order_id: z.string().min(1)
        }),
        execute: async (args) => {
          return (await callMcp('track_order', args)).data;
        }
      }),

      cancel_order: tool({
        description: 'Cancel an order if PLACED or ACCEPTED.',
        inputSchema: z.object({
          order_id: z.string().min(1)
        }),
        execute: async (args) => {
          return (await callMcp('cancel_order', args)).data;
        }
      })
    };

    const model = params.model ?? resolveModel();
    const history = withLastTurn(messages, await loadLastTurn(session.id));
    let preferences = null;
    try {
      const apiBase = mcpUrl.replace(/\/mcp\/?$/, '');
      const prefRes = await fetch(`${apiBase}/api/profile/preferences`, {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          'X-Session-Id': session.id
        }
      });
      if (prefRes.ok) {
        preferences = await prefRes.json();
      }
    } catch {
      // non-fatal if preferences unavailable
    }
    const systemPrompt = buildGenieSystemPrompt(user, session, preferences);

    let lastErr: unknown = null;
    let turnStarted = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const toolResultsThisTurn: Array<{ toolName: string; output: unknown }> = [];
      let emittedText = '';
      try {
        const result = streamText({
          model,
          system: systemPrompt,
          messages: history,
          tools: mcpTools,
          stopWhen: stepCountIs(8),
          providerOptions:
            (env.LLM_PROVIDER || '').toLowerCase() === 'groq' &&
            (env.LLM_MODEL || '').includes('gpt-oss')
              ? { groq: { reasoningEffort: 'low' } }
              : undefined,
          maxRetries: 4
        });

        let lineBuffer = '';
        const flushLineBuffer = (force: boolean) => {
          const idx = lineBuffer.lastIndexOf('\n');
          if (!force && idx === -1) return;
          const chunk = force ? lineBuffer : lineBuffer.slice(0, idx + 1);
          lineBuffer = force ? '' : lineBuffer.slice(idx + 1);
          const knownIds = Array.from(extractToolGroundings(toolResultsThisTurn).confirmationIds);
          const cleaned = stripConfirmationIds(chunk, knownIds);
          if (cleaned) {
            turnStarted = true;
            emittedText += cleaned + (force ? '' : '\n');
            onEvent({ type: 'text-delta', text: cleaned + (force ? '' : '\n') });
          }
        };

        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') {
            lineBuffer += part.text;
            flushLineBuffer(false);
          } else if (part.type === 'tool-call') {
            turnStarted = true;
            onEvent({
              type: 'tool-call',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input
            });
          } else if (part.type === 'tool-result') {
            toolResultsThisTurn.push({ toolName: part.toolName, output: part.output });
            const outObj = part.output as { code?: string } | null;
            onEvent({
              type: 'tool-result',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              output: part.output,
              isError: Boolean(outObj && typeof outObj === 'object' && 'code' in outObj && outObj.code)
            });
          } else if (part.type === 'error') {
            throw part.error;
          }
        }
        flushLineBuffer(true);
        const usage = await result.totalUsage;
        const steps = await result.steps;
        let inTok = usage.inputTokens ?? 0;
        let outTok = usage.outputTokens ?? 0;
        let thinkTok = usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens ?? 0;
        let reqCount = steps.length;

        // Fallback: if tool steps finished with no text emitted, build reply in code
        if (!emittedText.trim()) {
          const fallback = buildToolFallbackReply(toolResultsThisTurn);
          emittedText = fallback;
          onEvent({ type: 'text-delta', text: fallback });
        }

        const turnMessages = (await result.response).messages;
        await saveLastTurn(session.id, {
          userText,
          messages: [
            { role: 'user', content: userText },
            ...cleanTurnMessages(turnMessages),
            { role: 'assistant', content: emittedText }
          ]
        });

        onEvent({
          type: 'usage',
          inputTokens: inTok,
          outputTokens: outTok,
          thinkingTokens: thinkTok,
          totalTokens: inTok + outTok,
          requestsUsed: reqCount
        });
        onEvent({ type: 'done' });
        return;
      } catch (err) {
        lastErr = err;
        if (toolResultsThisTurn.length > 0 && isToolCallError(err) && !emittedText.trim()) {
          const fallback = buildToolFallbackReply(toolResultsThisTurn);
          onEvent({ type: 'text-delta', text: fallback });
          await saveLastTurn(session.id, {
            userText,
            messages: [
              { role: 'user', content: userText },
              { role: 'assistant', content: fallback }
            ]
          });
          onEvent({
            type: 'usage',
            inputTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            totalTokens: 0,
            requestsUsed: 1
          });
          onEvent({ type: 'done' });
          return;
        }
        if (!turnStarted && attempt < 2 && isRetryableLlmError(err)) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
        break;
      }
    }

    const errMsg = lastErr ? formatErrorMessage(lastErr) : 'LLM request failed.';
    onEvent({
      type: 'error',
      code: isRetryableLlmError(lastErr) ? 'LLM_RATE_LIMITED' : 'LLM_ERROR',
      message: `Genie could not complete your request (${errMsg}). Please try again.`
    });
  } finally {
    await mcpClient.close();
  }
}
