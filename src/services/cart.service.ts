import { pool } from '../db/pool.js';
import { env } from '../config/env.js';
import { AppError } from '../domain/errors.js';
import { assertDishSafeForUser } from '../domain/diet.js';
import { calculateEtaMinutes, haversineKm } from '../domain/geo.js';
import { isRestaurantOpen, systemClock, type Clock } from '../domain/hours.js';
import {
  AddToCartInputSchema,
  type Allergen,
  type Diet,
  type UserProfile,
  type VegType
} from '../domain/schemas.js';

export interface CartContext {
  clock?: Clock;
  speedKmh?: number;
  extraAllergens?: readonly Allergen[];
  tightenedDiet?: Diet;
  budgetLimit?: number;
}

function effectiveRestrictions(user: UserProfile, ctx?: CartContext): { diet: Diet; allergens: Allergen[] } {
  const allergens = Array.from(new Set([...user.allergens, ...(ctx?.extraAllergens ?? [])]));
  const rank: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  const diet =
    ctx?.tightenedDiet && rank[ctx.tightenedDiet] > rank[user.diet]
      ? ctx.tightenedDiet
      : user.diet;
  return { diet, allergens };
}

export async function viewCart(user: UserProfile, ctx?: CartContext) {
  const speedKmh = ctx?.speedKmh ?? env.DELIVERY_SPEED_KMH;

  const cartRes = await pool.query<{ restaurant_id: string | null }>(
    'SELECT restaurant_id FROM carts WHERE user_id = $1',
    [user.id]
  );
  const restaurantId = cartRes.rows[0]?.restaurant_id ?? null;
  if (!restaurantId) {
    return {
      restaurant_id: null,
      restaurant_name: null,
      items: [],
      total: 0,
      estimated_eta_minutes: null,
      budget_warning: null
    };
  }

  const restRes = await pool.query<{ id: string; name: string; lat: number; lng: number }>(
    'SELECT id, name, lat, lng FROM restaurants WHERE id = $1',
    [restaurantId]
  );
  const rest = restRes.rows[0];
  if (!rest) {
    return {
      restaurant_id: null,
      restaurant_name: null,
      items: [],
      total: 0,
      estimated_eta_minutes: null,
      budget_warning: null
    };
  }

  const itemsRes = await pool.query<{
    dish_id: string;
    name: string;
    price: number;
    quantity: number;
    prep_minutes: number;
  }>(
    `SELECT ci.dish_id, d.name, d.price, ci.quantity, d.prep_minutes
     FROM cart_items ci
     JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.user_id = $1
     ORDER BY ci.dish_id ASC`,
    [user.id]
  );

  if (itemsRes.rows.length === 0) {
    return {
      restaurant_id: null,
      restaurant_name: null,
      items: [],
      total: 0,
      estimated_eta_minutes: null,
      budget_warning: null
    };
  }

  const items = itemsRes.rows.map((r) => ({
    dish_id: r.dish_id,
    name: r.name,
    unit_price: r.price,
    quantity: r.quantity,
    line_total: r.price * r.quantity,
    prep_minutes: r.prep_minutes
  }));

  const total = items.reduce((sum, it) => sum + it.line_total, 0);
  const maxPrep = Math.max(...items.map((it) => it.prep_minutes));
  const distKm = haversineKm(user.lat, user.lng, rest.lat, rest.lng);
  const eta = calculateEtaMinutes(maxPrep, distKm, speedKmh);

  const budgetWarning =
    user.default_budget !== null && total > user.default_budget
      ? `Cart total (₹${total}) exceeds your default budget of ₹${user.default_budget}.`
      : null;

  return {
    restaurant_id: rest.id,
    restaurant_name: rest.name,
    items,
    total,
    estimated_eta_minutes: eta,
    budget_warning: budgetWarning
  };
}

export async function addToCart(user: UserProfile, rawInput: unknown, ctx?: CartContext) {
  const parsed = AddToCartInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid add_to_cart input.',
      'Provide dish_id (string) and quantity (integer >= 0).'
    );
  }
  const input = parsed.data;
  const clock = ctx?.clock ?? systemClock;
  const { diet, allergens } = effectiveRestrictions(user, ctx);

  const dishRes = await pool.query<{
    id: string;
    restaurant_id: string;
    name: string;
    veg_type: VegType;
    jain_friendly: boolean;
    allergens: string[];
    price: number;
    rest_name: string;
    rest_city: string;
    rest_open_hours: string;
    rest_is_open: boolean;
  }>(
    `SELECT d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.allergens, d.price,
            r.name AS rest_name, r.city AS rest_city, r.open_hours AS rest_open_hours, r.is_open AS rest_is_open
     FROM dishes d
     JOIN restaurants r ON r.id = d.restaurant_id
     WHERE d.id = $1`,
    [input.dish_id]
  );

  const dish = dishRes.rows[0];
  if (!dish) {
    throw new AppError(404, 'NOT_FOUND', `Dish "${input.dish_id}" not found.`, 'Use get_menu to find valid dish IDs.');
  }

  if (input.quantity > 0) {
    if (dish.rest_city.toLowerCase() !== user.city.toLowerCase()) {
      throw new AppError(
        400,
        'CITY_MISMATCH',
        `Restaurant "${dish.rest_name}" is in ${dish.rest_city}, not your city (${user.city}).`,
        `Search for restaurants in ${user.city}.`
      );
    }

    if (!isRestaurantOpen(dish.rest_is_open, dish.rest_open_hours, clock)) {
      throw new AppError(
        400,
        'RESTAURANT_CLOSED',
        `Restaurant "${dish.rest_name}" is currently closed.`,
        'Choose an open restaurant in your city.'
      );
    }

    assertDishSafeForUser(diet, allergens, {
      id: dish.id,
      name: dish.name,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      allergens: dish.allergens
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      'INSERT INTO carts (user_id, restaurant_id) VALUES ($1, NULL) ON CONFLICT (user_id) DO NOTHING',
      [user.id]
    );
    const cartRowRes = await client.query<{ restaurant_id: string | null }>(
      'SELECT restaurant_id FROM carts WHERE user_id = $1 FOR UPDATE',
      [user.id]
    );
    const currentRestId = cartRowRes.rows[0]?.restaurant_id ?? null;

    if (input.quantity === 0) {
      await client.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2', [
        user.id,
        dish.id
      ]);
      const rem = await client.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM cart_items WHERE user_id = $1',
        [user.id]
      );
      if (Number(rem.rows[0]?.cnt ?? '0') === 0) {
        await client.query('UPDATE carts SET restaurant_id = NULL, updated_at = now() WHERE user_id = $1', [
          user.id
        ]);
      }
    } else {
      if (currentRestId && currentRestId !== dish.restaurant_id) {
        if (!input.replace_cart) {
          throw new AppError(
            409,
            'CART_CONFLICT',
            `Your cart already contains items from restaurant ${currentRestId}.`,
            'Pass replace_cart: true to clear the current cart and add this item.'
          );
        }
        await client.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
      }

      const cartTotal = async () => {
        const t = await client.query<{ total: string }>(
          `SELECT COALESCE(SUM(d.price * ci.quantity), 0)::text AS total
           FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id WHERE ci.user_id = $1`,
          [user.id]
        );
        return Number(t.rows[0]?.total ?? '0');
      };
      const totalBefore = await cartTotal();

      await client.query(
        'UPDATE carts SET restaurant_id = $2, updated_at = now() WHERE user_id = $1',
        [user.id, dish.restaurant_id]
      );

      await client.query(
        `INSERT INTO cart_items (user_id, dish_id, quantity)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
        [user.id, dish.id, input.quantity]
      );

      // Reductions are always allowed, so an over-budget cart can be fixed.
      const totalAfter = await cartTotal();
      if (ctx?.budgetLimit && totalAfter > ctx.budgetLimit && totalAfter > totalBefore) {
        throw new AppError(
          400,
          'BUDGET_EXCEEDED',
          `That would make the cart ₹${totalAfter}, above your ₹${ctx.budgetLimit} budget. Nothing was changed.`,
          'Pick a cheaper dish or fewer items, or ask the user for a new budget.'
        );
      }
    }

    // Any cart modification voids active confirmations
    await client.query(
      'UPDATE order_confirmations SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()',
      [user.id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return viewCart(user, ctx);
}

export async function clearCart(user: UserProfile): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await client.query('UPDATE carts SET restaurant_id = NULL, updated_at = now() WHERE user_id = $1', [
      user.id
    ]);
    await client.query(
      'UPDATE order_confirmations SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()',
      [user.id]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
