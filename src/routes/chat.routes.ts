import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../domain/errors.js';
import { runGenieTurn } from '../agent/genie.js';
import { requireAuth } from './middleware/auth.js';

export const chatRouter = Router();

const ChatRequestSchema = z.object({
  sessionId: z.string().uuid().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string()
      })
    )
    .min(1)
});

chatRouter.post('/', requireAuth, async (req, res, next) => {
  try {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'INVALID_INPUT', 'messages array is required.', 'Send at least one user message.');
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const host = req.get('host');
    const mcpUrl = `${req.protocol}://${host}/mcp`;

    await runGenieTurn({
      user: req.user!,
      bearerToken: req.bearerToken!,
      mcpUrl,
      sessionId: parsed.data.sessionId,
      messages: parsed.data.messages,
      onEvent: (ev) => {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
    });

    res.end();
  } catch (err) {
    if (!res.headersSent) {
      next(err);
    } else {
      const message = err instanceof Error ? err.message : 'Chat stream error.';
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'INTERNAL_ERROR', message })}\n\n`);
      res.end();
    }
  }
});
