import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runMigrations } from '../../src/db/migrate.js';
import { pool } from '../../src/db/pool.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');

describe('Group Order: Share Link, Friend Constraints, Budget & Owner-Only Checkout', () => {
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

  it('enforces friend diet/allergies and owner budget, and allows only owner to preview and place', async () => {
    // Owner: nonveg, budget 400, Bengaluru
    const ownerRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 400 })
    });
    const { token: ownerToken } = (await ownerRes.json()) as { token: string };

    // Other user (cannot preview/place owner's cart)
    const otherRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru' })
    });
    const { token: otherToken } = (await otherRes.json()) as { token: string };

    // Create share link
    const linkRes = await fetch(`${baseUrl}/api/group`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` }
    });
    expect(linkRes.status).toBe(201);
    const { token: groupToken } = (await linkRes.json()) as { token: string };

    // Pick dishes in Bengaluru open restaurant
    const peanutDish = await pool.query<{ id: string }>(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
         AND 'peanut' = ANY(d.allergens)
       LIMIT 1`
    );
    const nonvegDish = await pool.query<{ id: string }>(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
         AND d.veg_type = 'nonveg'
       LIMIT 1`
    );
    const safeVegCheap = await pool.query<{ id: string; price: number }>(
      `SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
         AND d.veg_type = 'veg' AND d.allergens = '{}' AND d.price <= 250
       LIMIT 1`
    );

    // 1. Unknown allergen rejected
    const badAllergen = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Priya',
        friend_diet: 'veg',
        friend_allergens: ['pineapple'],
        dish_id: safeVegCheap.rows[0]!.id,
        quantity: 1
      })
    });
    expect(badAllergen.status).toBe(400);

    // 2. Friend peanut allergy blocked
    const allergenBlock = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Priya',
        friend_diet: 'nonveg',
        friend_allergens: ['peanut'],
        dish_id: peanutDish.rows[0]!.id,
        quantity: 1
      })
    });
    expect(allergenBlock.status).toBe(400);
    expect(((await allergenBlock.json()) as { code: string }).code).toBe('ALLERGEN_VIOLATION');

    // 3. Friend veg diet blocked from nonveg dish
    const dietBlock = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Priya',
        friend_diet: 'veg',
        friend_allergens: [],
        dish_id: nonvegDish.rows[0]!.id,
        quantity: 1
      })
    });
    expect(dietBlock.status).toBe(400);
    expect(((await dietBlock.json()) as { code: string }).code).toBe('DIET_VIOLATION');

    // 4. Friend exceeding owner's 400 budget blocked
    const overBudgetQty = Math.floor(400 / safeVegCheap.rows[0]!.price) + 1;
    const budgetBlock = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Priya',
        friend_diet: 'veg',
        friend_allergens: [],
        dish_id: safeVegCheap.rows[0]!.id,
        quantity: overBudgetQty
      })
    });
    expect(budgetBlock.status).toBe(400);

    // 5. Valid friend addition succeeds & appears in owner's cart
    const addOk = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Priya',
        friend_diet: 'veg',
        friend_allergens: ['peanut'],
        dish_id: safeVegCheap.rows[0]!.id,
        quantity: 1
      })
    });
    expect(addOk.status).toBe(201);

    const ownerCart = await (
      await fetch(`${baseUrl}/api/cart`, { headers: { Authorization: `Bearer ${ownerToken}` } })
    ).json() as { items: Array<{ dish_id: string }> };
    expect(ownerCart.items[0]?.dish_id).toBe(safeVegCheap.rows[0]!.id);

    // 6. Unauthenticated friend or other user cannot preview/place owner's cart
    const unauthPreview = await fetch(`${baseUrl}/api/orders/preview`, { method: 'POST' });
    expect(unauthPreview.status).toBe(401);
    const otherPreview = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherToken}` }
    });
    expect(otherPreview.status).toBe(400); // EMPTY_CART for otherToken

    // 7. Owner previews and places order
    const prevRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` }
    });
    expect(prevRes.status).toBe(200);
    const { confirmation_id } = (await prevRes.json()) as { confirmation_id: string };

    const placeRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ confirmation_id })
    });
    expect(placeRes.status).toBe(201);
  });

  it('enforces both host and friend diet/allergens without leaking host allergies', async () => {
    const hostToken = await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 1000 })
      })
    ).json() as { token: string };

    const linkRes = await fetch(`${baseUrl}/api/group`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken.token}` }
    });
    expect(linkRes.status).toBe(201);
    const { token: groupToken } = (await linkRes.json()) as { token: string };

    // Friend is nonveg with no allergies, browsing R001 (Chaat Hub 1)
    const friendMenuRes = await fetch(
      `${baseUrl}/api/group/${groupToken}/restaurants/R001/menu?diet=nonveg&allergens=`
    );
    expect(friendMenuRes.status).toBe(200);
    const friendMenu = (await friendMenuRes.json()) as { dishes: Array<{ id: string }> };
    const visibleIds = friendMenu.dishes.map((d) => d.id);
    expect(visibleIds).not.toContain('D0010'); // peanut veg
    expect(visibleIds).not.toContain('D0002'); // nonveg

    // Friend restaurants search also hides host-unsafe dishes
    const friendSearchRes = await fetch(
      `${baseUrl}/api/group/${groupToken}/restaurants?diet=nonveg&allergens=&query=Chettinad%20Chicken`
    );
    expect(friendSearchRes.status).toBe(200);
    const friendSearch = (await friendSearchRes.json()) as { restaurants: unknown[] };
    expect(friendSearch.restaurants).toHaveLength(0);

    // Peanut dish (D0010) rejected without revealing host's peanut allergy
    const peanutAdd = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Bob',
        friend_diet: 'nonveg',
        friend_allergens: [],
        dish_id: 'D0010',
        quantity: 1
      })
    });
    expect(peanutAdd.status).toBe(400);
    const peanutErr = (await peanutAdd.json()) as { message: string; suggestion: string };
    expect(peanutErr.message.toLowerCase()).not.toContain('peanut');
    expect(peanutErr.message.toLowerCase()).toContain('allowed in this group order');

    // Nonveg dish (D0002) rejected
    const nonvegAdd = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Bob',
        friend_diet: 'nonveg',
        friend_allergens: [],
        dish_id: 'D0002',
        quantity: 1
      })
    });
    expect(nonvegAdd.status).toBe(400);

    // Host cart is unchanged (still empty)
    const cartBefore = (await (
      await fetch(`${baseUrl}/api/cart`, { headers: { Authorization: `Bearer ${hostToken.token}` } })
    ).json()) as { items: unknown[] };
    expect(cartBefore.items).toHaveLength(0);

    // Safe veg non-peanut dish (D0001) still works
    const safeAdd = await fetch(`${baseUrl}/api/group/${groupToken}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        friend_name: 'Bob',
        friend_diet: 'nonveg',
        friend_allergens: [],
        dish_id: 'D0001',
        quantity: 1
      })
    });
    expect(safeAdd.status).toBe(201);
  });
});
