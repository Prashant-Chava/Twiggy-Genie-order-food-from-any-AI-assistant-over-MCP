import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { authenticateBearerToken, createEvalToken } from '../../src/services/auth.service.js';
import { getMenu, searchRestaurants } from '../../src/services/catalog.service.js';
import { addToCart, viewCart } from '../../src/services/cart.service.js';
import { cancelOrder, placeOrder, previewOrder, trackOrder } from '../../src/services/order.service.js';
import { tickOrderSimulator } from '../../src/services/simulator.service.js';
import type { UserProfile } from '../../src/domain/schemas.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');
const MIDNIGHT_IST = () => new Date('2026-12-27T01:00:00+05:30');

describe('Commerce Filters, Cart, Lifecycle Simulator & Cancel Rules', () => {
  let user: UserProfile;

  beforeAll(async () => {
    await runMigrations();
    const { token } = await createEvalToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000
    });
    user = await authenticateBearerToken(token);
  });

  it('filters by cuisine, veg, max_price, min_rating, max_eta_minutes, and open_only', async () => {
    const byCuisine = await searchRestaurants(
      user,
      { cuisine: 'South Indian', open_only: true, limit: 20 },
      { clock: NOON_IST }
    );
    expect(byCuisine.restaurants.length).toBeGreaterThan(0);
    for (const r of byCuisine.restaurants) {
      expect(r.cuisine.toLowerCase()).toContain('south indian');
      expect(r.is_open_now).toBe(true);
    }

    const byRating = await searchRestaurants(
      user,
      { min_rating: 4.3, open_only: false, limit: 20 },
      { clock: NOON_IST }
    );
    for (const r of byRating.restaurants) {
      expect(r.rating).toBeGreaterThanOrEqual(4.3);
    }

    const byEta = await searchRestaurants(
      user,
      { max_eta_minutes: 25, open_only: false, limit: 20 },
      { clock: NOON_IST }
    );
    for (const r of byEta.restaurants) {
      expect(r.estimated_eta_minutes).toBeLessThanOrEqual(25);
    }

    const byVegAndPrice = await searchRestaurants(
      user,
      { veg: 'veg', max_price: 200, open_only: false, limit: 10 },
      { clock: NOON_IST }
    );
    expect(byVegAndPrice.restaurants.length).toBeGreaterThan(0);

    // Midnight check: only 18:00-02:00 restaurants with is_open=true should be open at 01:00 IST
    const at1am = await searchRestaurants(
      user,
      { open_only: true, limit: 50 },
      { clock: MIDNIGHT_IST }
    );
    for (const r of at1am.restaurants) {
      expect(r.open_hours).toBe('18:00-02:00');
      expect(r.is_open_now).toBe(true);
    }
  });

  it('never leaks restaurant descriptions in search or menu', async () => {
    const res = await searchRestaurants(user, { limit: 5 }, { clock: NOON_IST });
    expect(JSON.stringify(res)).not.toContain('description');
    const menu = await getMenu(user, { restaurant_id: res.restaurants[0]!.id }, { clock: NOON_IST });
    expect((menu.restaurant as Record<string, unknown>).description).toBeUndefined();
  });

  it('rejects adding from closed restaurants and enforces single-restaurant cart', async () => {
    const closedRes = await pool.query<{ id: string }>(
      `SELECT id FROM restaurants WHERE city = 'Bengaluru' AND is_open = false LIMIT 1`
    );
    if (closedRes.rows[0]) {
      const closedMenu = await getMenu(user, { restaurant_id: closedRes.rows[0].id }, { clock: NOON_IST });
      await expect(
        addToCart(user, { dish_id: closedMenu.dishes[0]!.id, quantity: 1 }, { clock: NOON_IST })
      ).rejects.toMatchObject({ code: 'RESTAURANT_CLOSED' });
    }

    const openRests = await searchRestaurants(user, { open_only: true, limit: 2 }, { clock: NOON_IST });
    const rest1 = openRests.restaurants[0]!;
    const rest2 = openRests.restaurants[1]!;
    const menu1 = await getMenu(user, { restaurant_id: rest1.id }, { clock: NOON_IST });
    const menu2 = await getMenu(user, { restaurant_id: rest2.id }, { clock: NOON_IST });

    await addToCart(user, { dish_id: menu1.dishes[0]!.id, quantity: 1 }, { clock: NOON_IST });
    await expect(
      addToCart(user, { dish_id: menu2.dishes[0]!.id, quantity: 1 }, { clock: NOON_IST })
    ).rejects.toMatchObject({ code: 'CART_CONFLICT' });

    const replaced = await addToCart(
      user,
      { dish_id: menu2.dishes[0]!.id, quantity: 2, replace_cart: true },
      { clock: NOON_IST }
    );
    expect(replaced.restaurant_id).toBe(rest2.id);
    expect(replaced.items[0]!.quantity).toBe(2);
  });

  it('drives order lifecycle PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED and enforces cancel rules', async () => {
    const openRests = await searchRestaurants(user, { open_only: true, limit: 1 }, { clock: NOON_IST });
    const menu = await getMenu(user, { restaurant_id: openRests.restaurants[0]!.id }, { clock: NOON_IST });
    await addToCart(user, { dish_id: menu.dishes[0]!.id, quantity: 1, replace_cart: true }, { clock: NOON_IST });

    const cart = await viewCart(user);
    expect(cart.items.length).toBe(1);

    // Order 1: test cancel in ACCEPTED
    const prev1 = await previewOrder(user, { clock: NOON_IST });
    const order1 = await placeOrder(user, { confirmation_id: prev1.confirmation_id }, { clock: NOON_IST });
    expect(order1.status).toBe('PLACED');

    const t1 = new Date(NOON_IST().getTime() + 20000);
    await tickOrderSimulator(15000, t1);
    expect((await trackOrder(user, order1.order_id)).status).toBe('ACCEPTED');

    const cancelled1 = await cancelOrder(user, order1.order_id);
    expect(cancelled1.status).toBe('CANCELLED');

    // Cannot cancel again
    await expect(cancelOrder(user, order1.order_id)).rejects.toMatchObject({ code: 'ORDER_NOT_CANCELLABLE' });

    // Order 2: test full lifecycle + cancel rejected in PREPARING
    await addToCart(user, { dish_id: menu.dishes[0]!.id, quantity: 1, replace_cart: true }, { clock: NOON_IST });
    const prev2 = await previewOrder(user, { clock: NOON_IST });
    const order2 = await placeOrder(user, { confirmation_id: prev2.confirmation_id }, { clock: NOON_IST });

    await tickOrderSimulator(15000, new Date(NOON_IST().getTime() + 20000));
    expect((await trackOrder(user, order2.order_id)).status).toBe('ACCEPTED');

    await tickOrderSimulator(15000, new Date(NOON_IST().getTime() + 40000));
    expect((await trackOrder(user, order2.order_id)).status).toBe('PREPARING');

    await expect(cancelOrder(user, order2.order_id)).rejects.toMatchObject({ code: 'ORDER_NOT_CANCELLABLE' });

    await tickOrderSimulator(15000, new Date(NOON_IST().getTime() + 60000));
    expect((await trackOrder(user, order2.order_id)).status).toBe('OUT_FOR_DELIVERY');

    await tickOrderSimulator(15000, new Date(NOON_IST().getTime() + 80000));
    expect((await trackOrder(user, order2.order_id)).status).toBe('DELIVERED');
  });

  it('voids confirmation_id when address_label changes via PATCH /api/profile', async () => {
    const app = createApp({ clock: NOON_IST });
    const { token } = await createEvalToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000
    });
    const addrUser = await authenticateBearerToken(token);
    await addToCart(addrUser, { dish_id: 'D0001', quantity: 1 }, { clock: NOON_IST });
    const prev = await previewOrder(addrUser, { clock: NOON_IST });

    const patchRes = await request(app)
      .patch('/api/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ address_label: 'Indiranagar 100ft Rd' });
    expect(patchRes.status).toBe(200);

    const updatedUser = await authenticateBearerToken(token);
    await expect(
      placeOrder(updatedUser, { confirmation_id: prev.confirmation_id }, { clock: NOON_IST })
    ).rejects.toMatchObject({ code: 'CONFIRMATION_INVALID' });

    const ordersAfterFail = await pool.query('SELECT id FROM orders WHERE user_id = $1', [addrUser.id]);
    expect(ordersAfterFail.rows).toHaveLength(0);

    const freshPrev = await previewOrder(updatedUser, { clock: NOON_IST });
    const placed = await placeOrder(updatedUser, { confirmation_id: freshPrev.confirmation_id }, { clock: NOON_IST });
    expect(placed.status).toBe('PLACED');
    expect(placed.delivery_address).toBe('Indiranagar 100ft Rd');
  });

  it('rejects unknown exclude_allergens on GET /api/restaurants and adds known ones to profile allergens', async () => {
    const app = createApp({ clock: NOON_IST });
    const { token } = await createEvalToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru'
    });

    const bad = await request(app)
      .get('/api/restaurants?exclude_allergens=sesame')
      .set('Authorization', `Bearer ${token}`);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_INPUT');
    expect(bad.body.suggestion).toContain('peanut');

    // D0151 is Rasmalai (dairy, tree_nut) at R007
    const withDairy = await request(app)
      .get('/api/restaurants?query=Rasmalai&exclude_allergens=dairy')
      .set('Authorization', `Bearer ${token}`);
    expect(withDairy.status).toBe(200);
    expect(withDairy.body.restaurants).toHaveLength(0);

    // Still enforces profile's peanut allergen even when exclude_allergens=dairy is passed
    const peanutQuery = await request(app)
      .get('/api/restaurants?query=Peanut%20Chikki&exclude_allergens=dairy')
      .set('Authorization', `Bearer ${token}`);
    expect(peanutQuery.status).toBe(200);
    expect(peanutQuery.body.restaurants).toHaveLength(0);
  });
});
