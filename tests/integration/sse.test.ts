import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runMigrations } from '../../src/db/migrate.js';
import { pool } from '../../src/db/pool.js';
import { tickOrderSimulator } from '../../src/services/simulator.service.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');

describe('G3: Live Order Status SSE Stream', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    await runMigrations();
    const app = createApp({ clock: NOON_IST });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('pushes PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED over SSE and blocks cross-user access', async () => {
    const tokARes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru' })
    });
    const { token: tokenA } = (await tokARes.json()) as { token: string };

    const tokBRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru' })
    });
    const { token: tokenB } = (await tokBRes.json()) as { token: string };

    const dishRes = await pool.query<{ id: string }>(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00' AND d.price <= 300
       LIMIT 1`
    );

    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ dish_id: dishRes.rows[0]!.id, quantity: 1 })
    });

    const prevRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    const { confirmation_id } = (await prevRes.json()) as { confirmation_id: string };

    const orderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ confirmation_id })
    });
    const { order_id } = (await orderRes.json()) as { order_id: string };

    // User B cannot subscribe to User A's SSE stream
    const unauthSse = await fetch(`${baseUrl}/api/orders/${order_id}/events`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    expect(unauthSse.status).toBe(403);

    // User A subscribes and receives all live status transitions
    const sseRes = await fetch(`${baseUrl}/api/orders/${order_id}/events`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const statuses: string[] = [];

    const readLoop = (async () => {
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const p of parts) {
          if (!p.startsWith('data: ')) continue;
          const ev = JSON.parse(p.slice(6)) as { status: string };
          statuses.push(ev.status);
        }
      }
    })();

    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 150));
    await tickOrderSimulator(15000, new Date(t0 + 20000));
    await tickOrderSimulator(15000, new Date(t0 + 40000));
    await tickOrderSimulator(15000, new Date(t0 + 60000));
    await tickOrderSimulator(15000, new Date(t0 + 80000));

    await readLoop;
    expect(statuses).toEqual([
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED'
    ]);
  });
});
