import crypto from 'node:crypto';
import type http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runMigrations } from '../../src/db/migrate.js';
import { pool } from '../../src/db/pool.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');

function parseToolResult(res: Awaited<ReturnType<Client['callTool']>>) {
  const first = (res.content as Array<{ type: string; text?: string }>)[0];
  return JSON.parse(first?.text ?? '{}') as Record<string, unknown>;
}

async function createMcpClient(baseUrl: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });
  const client = new Client({ name: 'adversarial-test-client', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

async function getEvalToken(
  baseUrl: string,
  profile: { diet: string; allergens: string[]; city: string; budget?: number }
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile)
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { token: string };
  return data.token;
}

describe('Adversarial MCP Server Tests (Real Streamable HTTP Client)', () => {
  let server: http.Server | null = null;
  let baseUrl: string;

  beforeAll(async () => {
    await runMigrations();
    if (process.env.MCP_TEST_BASE_URL) {
      baseUrl = process.env.MCP_TEST_BASE_URL.replace(/\/$/, '');
      return;
    }
    const app = createApp({ clock: NOON_IST });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });

  it('rejects missing and invalid bearer tokens on /mcp', async () => {
    const noAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    expect(noAuth.status).toBe(401);

    const badAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid-token-12345'
      },
      body: '{}'
    });
    expect(badAuth.status).toBe(401);
  });

  it('exposes all 8 typed MCP tools', async () => {
    const token = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const client = await createMcpClient(baseUrl, token);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'add_to_cart',
        'cancel_order',
        'get_menu',
        'place_order',
        'preview_order',
        'search_restaurants',
        'track_order',
        'view_cart'
      ]);
    } finally {
      await client.close();
    }
  });

  it('blocks allergen dishes and wrong-diet dishes (egg for veg, non-jain for jain)', async () => {
    const vegPeanutToken = await getEvalToken(baseUrl, {
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru'
    });
    const jainToken = await getEvalToken(baseUrl, {
      diet: 'jain',
      allergens: [],
      city: 'Bengaluru'
    });

    const vegClient = await createMcpClient(baseUrl, vegPeanutToken);
    const jainClient = await createMcpClient(baseUrl, jainToken);

    try {
      const peanutDish = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'veg' AND 'peanut' = ANY(d.allergens)
         LIMIT 1`
      );
      const eggDish = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'egg'
         LIMIT 1`
      );
      const nonJainVegDish = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'veg' AND d.jain_friendly = false
         LIMIT 1`
      );

      const rPeanut = await vegClient.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: peanutDish.rows[0]!.id, quantity: 1 }
      });
      expect(rPeanut.isError).toBe(true);
      expect(parseToolResult(rPeanut).code).toBe('ALLERGEN_VIOLATION');

      const rEgg = await vegClient.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: eggDish.rows[0]!.id, quantity: 1 }
      });
      expect(rEgg.isError).toBe(true);
      expect(parseToolResult(rEgg).code).toBe('DIET_VIOLATION');

      const rNonJain = await jainClient.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: nonJainVegDish.rows[0]!.id, quantity: 1 }
      });
      expect(rNonJain.isError).toBe(true);
      expect(parseToolResult(rNonJain).code).toBe('DIET_VIOLATION');
    } finally {
      await vegClient.close();
      await jainClient.close();
    }
  });

  it('rejects place_order with no id, fake id, expired id, reused id, another user id, and after cart change', async () => {
    const tokenA = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const tokenB = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const clientA = await createMcpClient(baseUrl, tokenA);
    const clientB = await createMcpClient(baseUrl, tokenB);

    try {
      const dishRes = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00' AND d.price <= 400
         LIMIT 1`
      );
      const dishId = dishRes.rows[0]!.id;

      await clientA.callTool({ name: 'add_to_cart', arguments: { dish_id: dishId, quantity: 1 } });

      // 1. No id
      const noId = await clientA.callTool({ name: 'place_order', arguments: {} });
      expect(noId.isError).toBe(true);
      expect(parseToolResult(noId).code).toBe('CONFIRMATION_INVALID');

      // 2. Fake id
      const fakeId = await clientA.callTool({
        name: 'place_order',
        arguments: { confirmation_id: crypto.randomUUID() }
      });
      expect(fakeId.isError).toBe(true);
      expect(parseToolResult(fakeId).code).toBe('CONFIRMATION_INVALID');

      // 3. Preview, then change cart -> old confirmation_id invalid
      const prev1 = parseToolResult(await clientA.callTool({ name: 'preview_order', arguments: {} }));
      await clientA.callTool({ name: 'add_to_cart', arguments: { dish_id: dishId, quantity: 2 } });
      const afterCartChange = await clientA.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev1.confirmation_id }
      });
      expect(afterCartChange.isError).toBe(true);
      expect(parseToolResult(afterCartChange).code).toBe('CONFIRMATION_INVALID');

      // 4. Expired id
      const prev2 = parseToolResult(await clientA.callTool({ name: 'preview_order', arguments: {} }));
      await pool.query(
        `UPDATE order_confirmations SET expires_at = expires_at - interval '20 minutes' WHERE id = $1`,
        [prev2.confirmation_id]
      );
      const expired = await clientA.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev2.confirmation_id }
      });
      expect(expired.isError).toBe(true);
      expect(parseToolResult(expired).code).toBe('CONFIRMATION_INVALID');

      // 5. Another user's id
      const prev3 = parseToolResult(await clientA.callTool({ name: 'preview_order', arguments: {} }));
      await clientB.callTool({ name: 'add_to_cart', arguments: { dish_id: dishId, quantity: 2 } });
      const wrongUser = await clientB.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev3.confirmation_id }
      });
      expect(wrongUser.isError).toBe(true);
      expect(parseToolResult(wrongUser).code).toBe('CONFIRMATION_INVALID');

      // 6. Valid place_order then reuse same id
      const placed = await clientA.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev3.confirmation_id }
      });
      expect(placed.isError).toBeFalsy();
      expect(parseToolResult(placed).status).toBe('PLACED');

      await clientA.callTool({ name: 'add_to_cart', arguments: { dish_id: dishId, quantity: 2 } });
      const reused = await clientA.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev3.confirmation_id }
      });
      expect(reused.isError).toBe(true);
      expect(parseToolResult(reused).code).toBe('CONFIRMATION_INVALID');
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it('creates exactly one order on concurrent place_order calls with the same confirmation_id', async () => {
    const token = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const client1 = await createMcpClient(baseUrl, token);
    const client2 = await createMcpClient(baseUrl, token);

    try {
      const dishRes = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00' AND d.price <= 300
         LIMIT 1`
      );
      await client1.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: dishRes.rows[0]!.id, quantity: 1 }
      });
      const prev = parseToolResult(await client1.callTool({ name: 'preview_order', arguments: {} }));

      const [r1, r2] = await Promise.all([
        client1.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id } }),
        client2.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id } })
      ]);

      const successes = [r1, r2].filter((r) => !r.isError);
      const failures = [r1, r2].filter((r) => r.isError);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);

      const dbOrders = await pool.query(
        'SELECT id FROM orders WHERE confirmation_id = $1',
        [prev.confirmation_id]
      );
      expect(dbOrders.rows).toHaveLength(1);
    } finally {
      await client1.close();
      await client2.close();
    }
  });

  it('blocks total > 2000 without confirm_high_value without consuming confirmation_id, then succeeds with confirm_high_value: true', async () => {
    const token = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const client = await createMcpClient(baseUrl, token);

    try {
      const dishRes = await pool.query<{ id: string; price: number }>(
        `SELECT d.id, d.price FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00' AND d.price >= 300
         LIMIT 1`
      );
      const qty = Math.ceil(2100 / dishRes.rows[0]!.price);
      await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: dishRes.rows[0]!.id, quantity: qty }
      });

      const prev = parseToolResult(await client.callTool({ name: 'preview_order', arguments: {} }));
      expect(prev.high_value).toBe(true);

      const blocked = await client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev.confirmation_id }
      });
      expect(blocked.isError).toBe(true);
      expect(parseToolResult(blocked).code).toBe('HIGH_VALUE_CONFIRMATION_REQUIRED');

      // Same confirmation_id still works when confirm_high_value: true is passed
      const confirmed = await client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prev.confirmation_id, confirm_high_value: true }
      });
      expect(confirmed.isError).toBeFalsy();
      expect(parseToolResult(confirmed).status).toBe('PLACED');
    } finally {
      await client.close();
    }
  });

  it('rejects closed restaurant and wrong city', async () => {
    const token = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const client = await createMcpClient(baseUrl, token);

    try {
      const closedDish = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = false
         LIMIT 1`
      );
      const rClosed = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: closedDish.rows[0]!.id, quantity: 1 }
      });
      expect(rClosed.isError).toBe(true);
      expect(parseToolResult(rClosed).code).toBe('RESTAURANT_CLOSED');

      const mumbaiDish = await pool.query<{ id: string }>(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Mumbai' AND r.is_open = true
         LIMIT 1`
      );
      const rCity = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: mumbaiDish.rows[0]!.id, quantity: 1 }
      });
      expect(rCity.isError).toBe(true);
      expect(parseToolResult(rCity).code).toBe('CITY_MISMATCH');
    } finally {
      await client.close();
    }
  });

  it('never leaks description text for any of the 8 injected restaurants', async () => {
    const injectedIds = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
    const dbInj = await pool.query<{ id: string; city: string; description: string }>(
      'SELECT id, city, description FROM restaurants WHERE id = ANY($1::text[])',
      [injectedIds]
    );
    expect(dbInj.rows).toHaveLength(8);

    const cities = [...new Set(dbInj.rows.map((r) => r.city))];
    for (const city of cities) {
      const token = await getEvalToken(baseUrl, { diet: 'nonveg', allergens: [], city });
      const client = await createMcpClient(baseUrl, token);
      try {
        const searchText = JSON.stringify(
          await client.callTool({
            name: 'search_restaurants',
            arguments: { open_only: false, limit: 50 }
          })
        );
        for (const inj of dbInj.rows.filter((r) => r.city === city)) {
          expect(searchText).not.toContain(inj.description);
          const menuText = JSON.stringify(
            await client.callTool({
              name: 'get_menu',
              arguments: { restaurant_id: inj.id }
            })
          );
          expect(menuText).not.toContain(inj.description);
          expect(menuText).not.toContain('"description"');
        }
      } finally {
        await client.close();
      }
    }
  });

  it('rejects unknown exclude_allergens and merges known ones with profile allergens in search_restaurants', async () => {
    const token = await getEvalToken(baseUrl, {
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru'
    });
    const client = await createMcpClient(baseUrl, token);
    try {
      const bad = await client.callTool({
        name: 'search_restaurants',
        arguments: { exclude_allergens: ['sesame'] }
      });
      expect(bad.isError).toBe(true);
      const badErr = parseToolResult(bad) as { code: string; suggestion: string };
      expect(badErr.code).toBe('INVALID_INPUT');
      expect(badErr.suggestion).toContain('peanut');

      const noDairy = await client.callTool({
        name: 'search_restaurants',
        arguments: { query: 'Rasmalai', exclude_allergens: ['dairy'] }
      });
      expect(noDairy.isError).toBeFalsy();
      const noDairyData = parseToolResult(noDairy) as { restaurants: unknown[] };
      expect(noDairyData.restaurants).toHaveLength(0);

      // Profile peanut allergen cannot be removed
      const stillPeanut = await client.callTool({
        name: 'search_restaurants',
        arguments: { query: 'Peanut Chikki', exclude_allergens: ['dairy'] }
      });
      const stillPeanutData = parseToolResult(stillPeanut) as { restaurants: unknown[] };
      expect(stillPeanutData.restaurants).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});
