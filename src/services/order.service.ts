import crypto from 'node:crypto';
import { pool } from '../db/pool.js';
import { env } from '../config/env.js';
import { AppError } from '../domain/errors.js';
import { assertDishSafeForUser } from '../domain/diet.js';
import { calculateEtaMinutes, haversineKm } from '../domain/geo.js';
import { isRestaurantOpen, systemClock, type Clock } from '../domain/hours.js';
import {
  CANCELLABLE_STATUSES,
  PlaceOrderInputSchema,
  type Allergen,
  type Diet,
  type OrderStatus,
  type UserProfile,
  type VegType
} from '../domain/schemas.js';
import { emitOrderEvent } from './simulator.service.js';

export interface OrderContext {
  clock?: Clock;
  speedKmh?: number;
  extraAllergens?: readonly Allergen[];
  tightenedDiet?: Diet;
  budgetLimit?: number;
}

interface CartDishJoined {
  dish_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
  price: number;
  prep_minutes: number;
  quantity: number;
}

function effectiveRestrictions(user: UserProfile, ctx?: OrderContext): { diet: Diet; allergens: Allergen[] } {
  const allergens = Array.from(new Set([...user.allergens, ...(ctx?.extraAllergens ?? [])]));
  const rank: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  const diet =
    ctx?.tightenedDiet && rank[ctx.tightenedDiet] > rank[user.diet]
      ? ctx.tightenedDiet
      : user.diet;
  return { diet, allergens };
}

function computeCartHash(params: {
  userId: string;
  restaurantId: string;
  items: Array<{ dish_id: string; unit_price: number; quantity: number }>;
  total: number;
  lat: number;
  lng: number;
}): string {
  const canonical = {
    userId: params.userId,
    restaurantId: params.restaurantId,
    items: params.items
      .slice()
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
      .map((i) => ({ dish_id: i.dish_id, unit_price: i.unit_price, quantity: i.quantity })),
    total: params.total,
    lat: params.lat,
    lng: params.lng
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function loadAndValidateCart(user: UserProfile, ctx?: OrderContext) {
  const clock = ctx?.clock ?? systemClock;
  const speedKmh = ctx?.speedKmh ?? env.DELIVERY_SPEED_KMH;
  const { diet, allergens } = effectiveRestrictions(user, ctx);

  const cartRes = await pool.query<{ restaurant_id: string | null }>(
    'SELECT restaurant_id FROM carts WHERE user_id = $1',
    [user.id]
  );
  const restaurantId = cartRes.rows[0]?.restaurant_id ?? null;
  if (!restaurantId) {
    throw new AppError(400, 'EMPTY_CART', 'Your cart is empty.', 'Add at least one dish before previewing or placing an order.');
  }

  const restRes = await pool.query<{
    id: string;
    name: string;
    city: string;
    lat: number;
    lng: number;
    open_hours: string;
    is_open: boolean;
  }>(
    'SELECT id, name, city, lat, lng, open_hours, is_open FROM restaurants WHERE id = $1',
    [restaurantId]
  );
  const rest = restRes.rows[0];
  if (!rest) {
    throw new AppError(404, 'NOT_FOUND', 'Restaurant not found.', 'Clear your cart and pick another restaurant.');
  }

  if (rest.city.toLowerCase() !== user.city.toLowerCase()) {
    throw new AppError(
      400,
      'CITY_MISMATCH',
      `Restaurant "${rest.name}" is in ${rest.city}, not your city (${user.city}).`,
      `Order from a restaurant in ${user.city}.`
    );
  }

  if (!isRestaurantOpen(rest.is_open, rest.open_hours, clock)) {
    throw new AppError(
      400,
      'RESTAURANT_CLOSED',
      `Restaurant "${rest.name}" is currently closed.`,
      'Choose an open restaurant.'
    );
  }

  const itemsRes = await pool.query<CartDishJoined>(
    `SELECT ci.dish_id, d.name, d.veg_type, d.jain_friendly, d.allergens, d.price, d.prep_minutes, ci.quantity
     FROM cart_items ci
     JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.user_id = $1
     ORDER BY ci.dish_id ASC`,
    [user.id]
  );

  if (itemsRes.rows.length === 0) {
    throw new AppError(400, 'EMPTY_CART', 'Your cart is empty.', 'Add at least one dish before ordering.');
  }

  for (const item of itemsRes.rows) {
    assertDishSafeForUser(diet, allergens, {
      id: item.dish_id,
      name: item.name,
      veg_type: item.veg_type,
      jain_friendly: item.jain_friendly,
      allergens: item.allergens
    });
  }

  const items = itemsRes.rows.map((r) => ({
    dish_id: r.dish_id,
    name: r.name,
    unit_price: r.price,
    quantity: r.quantity,
    line_total: r.price * r.quantity
  }));
  const total = items.reduce((s, i) => s + i.line_total, 0);
  if (ctx?.budgetLimit && total > ctx.budgetLimit) {
    throw new AppError(
      400,
      'BUDGET_EXCEEDED',
      `Order total ₹${total} is above your ₹${ctx.budgetLimit} budget.`,
      'Remove items or choose a cheaper dish.'
    );
  }
  const maxPrep = Math.max(...itemsRes.rows.map((r) => r.prep_minutes));
  const distKm = haversineKm(user.lat, user.lng, rest.lat, rest.lng);
  const etaMinutes = calculateEtaMinutes(maxPrep, distKm, speedKmh);

  const cartHash = computeCartHash({
    userId: user.id,
    restaurantId: rest.id,
    items,
    total,
    lat: user.lat,
    lng: user.lng
  });

  return { rest, items, total, etaMinutes, cartHash };
}

export async function previewOrder(user: UserProfile, ctx?: OrderContext) {
  const { rest, items, total, etaMinutes, cartHash } = await loadAndValidateCart(user, ctx);
  const highValue = total > 2000;
  const now = (ctx?.clock ?? systemClock)();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);

  const res = await pool.query<{ id: string; expires_at: Date }>(
    `INSERT INTO order_confirmations (user_id, restaurant_id, items_snapshot, cart_hash, total, high_value, eta_minutes, expires_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)
     RETURNING id, expires_at`,
    [user.id, rest.id, JSON.stringify(items), cartHash, total, highValue, etaMinutes, expiresAt]
  );

  const budgetWarning =
    user.default_budget !== null && total > user.default_budget
      ? `Order total (₹${total}) exceeds your default budget of ₹${user.default_budget}.`
      : null;

  return {
    confirmation_id: res.rows[0]!.id,
    expires_at: new Date(res.rows[0]!.expires_at).toISOString(),
    restaurant_id: rest.id,
    restaurant_name: rest.name,
    items,
    total,
    estimated_eta_minutes: etaMinutes,
    delivery_address: user.address_label,
    high_value: highValue,
    budget_warning: budgetWarning
  };
}

export async function placeOrder(user: UserProfile, rawInput: unknown, ctx?: OrderContext) {
  const parsed = PlaceOrderInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'CONFIRMATION_INVALID',
      'A valid confirmation_id (UUID) from preview_order is required.',
      'Call preview_order first and pass its confirmation_id.'
    );
  }
  const input = parsed.data;
  const now = (ctx?.clock ?? systemClock)();

  // Validate current cart + safety before claiming confirmation
  const { rest, items, total, etaMinutes, cartHash } = await loadAndValidateCart(user, ctx);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const confRes = await client.query<{
      id: string;
      user_id: string;
      cart_hash: string;
      high_value: boolean;
      expires_at: Date;
      used_at: Date | null;
    }>(
      `SELECT id, user_id, cart_hash, high_value, expires_at, used_at
       FROM order_confirmations
       WHERE id = $1
       FOR UPDATE`,
      [input.confirmation_id]
    );

    const conf = confRes.rows[0];
    if (!conf || conf.user_id !== user.id) {
      throw new AppError(
        400,
        'CONFIRMATION_INVALID',
        'Invalid confirmation_id.',
        'Call preview_order to obtain a fresh confirmation_id.'
      );
    }

    if (conf.used_at !== null) {
      throw new AppError(
        400,
        'CONFIRMATION_INVALID',
        'This confirmation_id has already been used.',
        'Call preview_order if you want to place a new order.'
      );
    }

    if (new Date(conf.expires_at).getTime() <= now.getTime()) {
      throw new AppError(
        400,
        'CONFIRMATION_INVALID',
        'This confirmation_id has expired.',
        'Call preview_order to generate a new confirmation_id.'
      );
    }

    if (conf.cart_hash !== cartHash) {
      throw new AppError(
        400,
        'CONFIRMATION_INVALID',
        'Cart or delivery address changed since preview_order.',
        'Call preview_order again to confirm the updated cart.'
      );
    }

    if (conf.high_value && input.confirm_high_value !== true) {
      // Do NOT consume confirmation_id
      throw new AppError(
        400,
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        `Order total ₹${total} exceeds ₹2,000 and requires explicit confirmation.`,
        'Ask the user to confirm the high-value order, then call place_order with confirm_high_value: true using the same confirmation_id.'
      );
    }

    const consumeRes = await client.query<{ id: string }>(
      `UPDATE order_confirmations
       SET used_at = $2
       WHERE id = $1 AND used_at IS NULL
       RETURNING id`,
      [conf.id, now]
    );
    if (consumeRes.rows.length === 0) {
      throw new AppError(
        400,
        'CONFIRMATION_INVALID',
        'Confirmation was already consumed concurrently.',
        'Check track_order or call preview_order for a new order.'
      );
    }

    const orderRes = await client.query<{ id: string; placed_at: Date }>(
      `INSERT INTO orders (user_id, restaurant_id, confirmation_id, status, total, eta_minutes, delivery_address, delivery_lat, delivery_lng, placed_at, updated_at)
       VALUES ($1, $2, $3, 'PLACED', $4, $5, $6, $7, $8, $9, $9)
       RETURNING id, placed_at`,
      [user.id, rest.id, conf.id, total, etaMinutes, user.address_label, user.lat, user.lng, now]
    );
    const orderId = orderRes.rows[0]!.id;

    for (const item of items) {
      await client.query(
        `INSERT INTO order_items (order_id, dish_id, dish_name, unit_price, quantity)
         VALUES ($1, $2, $3, $4, $5)`,
        [orderId, item.dish_id, item.name, item.unit_price, item.quantity]
      );
    }

    await client.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await client.query('UPDATE carts SET restaurant_id = NULL, updated_at = $2 WHERE user_id = $1', [
      user.id,
      now
    ]);

    await client.query('COMMIT');

    const result = {
      order_id: orderId,
      status: 'PLACED' as const,
      restaurant_id: rest.id,
      restaurant_name: rest.name,
      items,
      total,
      eta_minutes: etaMinutes,
      delivery_address: user.address_label,
      placed_at: new Date(orderRes.rows[0]!.placed_at).toISOString()
    };

    emitOrderEvent(user.id, orderId, 'PLACED', now);
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function trackOrder(user: UserProfile, orderId: string) {
  const orderRes = await pool.query<{
    id: string;
    user_id: string;
    restaurant_id: string;
    restaurant_name: string;
    status: OrderStatus;
    total: number;
    eta_minutes: number;
    placed_at: Date;
    updated_at: Date;
  }>(
    `SELECT o.id, o.user_id, o.restaurant_id, r.name AS restaurant_name,
            o.status, o.total, o.eta_minutes, o.placed_at, o.updated_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );
  const order = orderRes.rows[0];
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', `Order "${orderId}" not found.`, 'Check the order_id.');
  }
  if (order.user_id !== user.id) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order.', 'Only view your own orders.');
  }

  const itemsRes = await pool.query<{
    dish_id: string;
    dish_name: string;
    unit_price: number;
    quantity: number;
  }>(
    'SELECT dish_id, dish_name, unit_price, quantity FROM order_items WHERE order_id = $1 ORDER BY id ASC',
    [order.id]
  );

  return {
    order_id: order.id,
    status: order.status,
    restaurant_id: order.restaurant_id,
    restaurant_name: order.restaurant_name,
    total: order.total,
    eta_minutes: order.eta_minutes,
    placed_at: new Date(order.placed_at).toISOString(),
    updated_at: new Date(order.updated_at).toISOString(),
    items: itemsRes.rows.map((i) => ({
      dish_id: i.dish_id,
      name: i.dish_name,
      unit_price: i.unit_price,
      quantity: i.quantity
    }))
  };
}

export async function listOrders(user: UserProfile) {
  const res = await pool.query<{
    id: string;
    restaurant_id: string;
    restaurant_name: string;
    status: OrderStatus;
    total: number;
    eta_minutes: number;
    placed_at: Date;
    updated_at: Date;
  }>(
    `SELECT o.id, o.restaurant_id, r.name AS restaurant_name,
            o.status, o.total, o.eta_minutes, o.placed_at, o.updated_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1
     ORDER BY o.placed_at DESC
     LIMIT 20`,
    [user.id]
  );
  return res.rows.map((o) => ({
    order_id: o.id,
    restaurant_id: o.restaurant_id,
    restaurant_name: o.restaurant_name,
    status: o.status,
    total: o.total,
    eta_minutes: o.eta_minutes,
    placed_at: new Date(o.placed_at).toISOString(),
    updated_at: new Date(o.updated_at).toISOString()
  }));
}

export async function cancelOrder(user: UserProfile, orderId: string, clock: Clock = systemClock) {
  const now = clock();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderRes = await client.query<{
      id: string;
      user_id: string;
      status: OrderStatus;
    }>('SELECT id, user_id, status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);

    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', `Order "${orderId}" not found.`, 'Check the order_id.');
    }
    if (order.user_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'You cannot cancel another user’s order.', 'Only cancel your own orders.');
    }
    if (!CANCELLABLE_STATUSES.has(order.status)) {
      throw new AppError(
        400,
        'ORDER_NOT_CANCELLABLE',
        `Order cannot be cancelled because its status is ${order.status}.`,
        'Orders can only be cancelled while PLACED or ACCEPTED.'
      );
    }

    await client.query(
      `UPDATE orders SET status = 'CANCELLED', cancelled_at = $2, updated_at = $2 WHERE id = $1`,
      [order.id, now]
    );
    await client.query('COMMIT');

    emitOrderEvent(user.id, order.id, 'CANCELLED', now);
    return {
      order_id: order.id,
      status: 'CANCELLED' as const,
      cancelled_at: now.toISOString()
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
