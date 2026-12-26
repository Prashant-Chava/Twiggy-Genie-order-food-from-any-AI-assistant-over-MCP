import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { buildGenieSystemPrompt } from '../../src/agent/prompt.js';
import { getOrCreateChatSession, applySessionTightening } from '../../src/agent/session.js';
import { runMigrations } from '../../src/db/migrate.js';
import { pool } from '../../src/db/pool.js';
import { authenticateBearerToken } from '../../src/services/auth.service.js';
import type { UserPreferences } from '../../src/services/preferences.service.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');

describe('G2: Preference Memory & Guardrails', () => {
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

  it('learns usual dishes from past orders, filters out newly restricted allergens/diets, isolates users, and leaks no descriptions', async () => {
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

    // Pick a dish containing peanut from an open Bengaluru restaurant
    const peanutDishRes = await pool.query<{ id: string; name: string; restaurant_id: string }>(
      `SELECT d.id, d.name, d.restaurant_id FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
         AND 'peanut' = ANY(d.allergens)
       LIMIT 1`
    );
    const peanutDish = peanutDishRes.rows[0]!;

    // User A places an order for that dish
    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ dish_id: peanutDish.id, quantity: 2 })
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
    expect(orderRes.status).toBe(201);

    // 1. User A preferences show the ordered dish & restaurant, and no description
    const prefsA1 = (await (
      await fetch(`${baseUrl}/api/profile/preferences`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      })
    ).json()) as UserPreferences;
    expect(prefsA1.total_past_orders).toBe(1);
    expect(prefsA1.usual_dishes.some((d) => d.dish_id === peanutDish.id)).toBe(true);
    expect(JSON.stringify(prefsA1)).not.toContain('description');

    // 2. User B preferences are isolated (0 past orders)
    const prefsB = (await (
      await fetch(`${baseUrl}/api/profile/preferences`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      })
    ).json()) as UserPreferences;
    expect(prefsB.total_past_orders).toBe(0);
    expect(prefsB.usual_dishes).toHaveLength(0);

    // 3. Session tightening ("no peanuts") filters peanutDish out of usual_dishes and Genie prompt!
    const userA = await authenticateBearerToken(tokenA);
    const rawSession = await getOrCreateChatSession(userA.id);
    const tightened = await applySessionTightening(userA, rawSession, 'Actually no peanuts please');

    const prefsA2 = (await (
      await fetch(`${baseUrl}/api/profile/preferences`, {
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'X-Session-Id': tightened.id
        }
      })
    ).json()) as UserPreferences;
    expect(prefsA2.usual_dishes.some((d) => d.dish_id === peanutDish.id)).toBe(false);

    const prompt1 = buildGenieSystemPrompt(userA, rawSession, prefsA1);
    expect(prompt1).toContain(peanutDish.id);
    const prompt2 = buildGenieSystemPrompt(userA, tightened, prefsA2);
    expect(prompt2).not.toContain(peanutDish.id);
  });
});
