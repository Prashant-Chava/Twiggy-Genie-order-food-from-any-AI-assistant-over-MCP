import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { pool } from './db/pool.js';
import type { Clock } from './domain/hours.js';
import { createMcpHandler } from './mcp/server.js';
import { authRouter } from './routes/auth.routes.js';
import { cartRouter } from './routes/cart.routes.js';
import { catalogRouter } from './routes/catalog.routes.js';
import { chatRouter } from './routes/chat.routes.js';
import { evalRouter } from './routes/eval.routes.js';
import { createGroupRouter } from './routes/group.routes.js';
import { requireAuth } from './routes/middleware/auth.js';
import { errorHandler } from './routes/middleware/errorHandler.js';
import { orderRouter } from './routes/order.routes.js';
import { profileRouter } from './routes/profile.routes.js';

export interface AppOptions {
  clock?: Clock;
}

export function createApp(options?: AppOptions) {
  const app = express();
  // Render terminates TLS in front of us: needed for https MCP URLs and per-client rate limits.
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ ok: true, db: 'connected', uptime_seconds: Math.floor(process.uptime()) });
    } catch {
      res.status(503).json({ ok: false, db: 'disconnected' });
    }
  });

  app.use('/api/eval', evalRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/profile', profileRouter);
  app.use('/api/restaurants', catalogRouter);
  app.use('/api/cart', cartRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/chat', chatRouter);
  app.use('/api/group', createGroupRouter(options?.clock));

  app.all('/mcp', requireAuth, createMcpHandler(options?.clock));

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(__dirname, '../web/dist');
  if (fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/mcp' || req.path === '/health') {
        next();
        return;
      }
      res.sendFile(path.join(webDistDir, 'index.html'));
    });
  }

  app.use(errorHandler);
  return app;
}
