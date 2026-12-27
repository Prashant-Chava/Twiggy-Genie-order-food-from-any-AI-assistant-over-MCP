import type { ModelMessage } from 'ai';
import type { StoredTurn } from './session.js';

function textOf(m: ModelMessage): string {
  if (typeof m.content === 'string') return m.content;
  return m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}

/** Drop model reasoning parts, which some providers reject when sent back. */
export function cleanTurnMessages(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((m) =>
    m.role === 'assistant' && Array.isArray(m.content)
      ? { ...m, content: m.content.filter((p) => p.type !== 'reasoning') }
      : m
  );
}

/**
 * Puts the previous turn's tool calls and results back into the text-only history,
 * so follow-ups like "add the second one" use real dish ids.
 */
export function withLastTurn(messages: ModelMessage[], last: StoredTurn | null): ModelMessage[] {
  const n = messages.length;
  const prevUser = messages[n - 3];
  const prevReply = messages[n - 2];
  if (!last || prevUser?.role !== 'user' || prevReply?.role !== 'assistant') return messages;
  if (textOf(prevUser) !== last.userText) return messages;
  return [...messages.slice(0, n - 2), ...last.messages, messages[n - 1]!];
}
