import crypto from 'node:crypto';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { assertDishSafeForUser, isDishSafeForUser, tightenDiet, validateAllergens } from '../domain/diet.js';
import { isRestaurantOpen, systemClock, type Clock } from '../domain/hours.js';
import {
  ALLERGENS,
  DietSchema,
  type Allergen,
  type Diet,
  type UserProfile,
  type VegType
} from '../domain/schemas.js';
import { getMenu, searchRestaurants } from './catalog.service.js';

const AddFriendItemSchema = z.object({
  friend_name: z.string().trim().min(1).max(60),
  friend_diet: DietSchema,
  friend_allergens: z.array(z.string()).default([]),
  dish_id: z.string().trim().min(1),
  quantity: z.number().int().min(1).max(20)
});

interface GroupOwnerRow {
  token: string;
  expires_at: Date;
  owner_id: string;
  owner_name: string;
  owner_diet: Diet;
  owner_allergens: Allergen[];
  owner_city: string;
  owner_lat: number;
  owner_lng: number;
  owner_address: string;
  owner_budget: number | null;
}

async function loadGroupOwner(token: string, clock: Clock = systemClock): Promise<GroupOwnerRow> {
  const res = await pool.query<GroupOwnerRow>(
    `SELECT g.token, g.expires_at, u.id AS owner_id, u.name AS owner_name,
            u.diet AS owner_diet, u.allergens AS owner_allergens,
            u.city AS owner_city, u.lat AS owner_lat, u.lng AS owner_lng,
            u.address_label AS owner_address, u.default_budget AS owner_budget
     FROM group_carts g
     JOIN users u ON u.id = g.owner_id
     WHERE g.token = $1`,
    [token]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'Group order link not found.', 'Ask the host for a new share link.');
  }
  if (new Date(row.expires_at).getTime() <= clock().getTime()) {
    throw new AppError(400, 'CONFIRMATION_INVALID', 'This group order link has expired.', 'Ask the host for a new share link.');
  }
  return row;
}

export async function createGroupShareLink(owner: UserProfile, clock: Clock = systemClock) {
  const token = crypto.randomBytes(18).toString('hex');
  const expiresAt = new Date(clock().getTime() + 2 * 60 * 60 * 1000);
  await pool.query(
    `INSERT INTO group_carts (token, owner_id, expires_at) VALUES ($1, $2, $3)`,
    [token, owner.id, expiresAt]
  );
  return {
    token,
    share_path: `/?group=${token}`,
    expires_at: expiresAt.toISOString(),
    owner_name: owner.name,
    city: owner.city,
    budget: owner.default_budget
  };
}

export async function getGroupCartState(token: string, clock: Clock = systemClock) {
  const group = await loadGroupOwner(token, clock);

  const cartRes = await pool.query<{ restaurant_id: string | null }>(
    'SELECT restaurant_id FROM carts WHERE user_id = $1',
    [group.owner_id]
  );
  const restaurantId = cartRes.rows[0]?.restaurant_id ?? null;

  let restaurantName: string | null = null;
  if (restaurantId) {
    const rRes = await pool.query<{ name: string }>('SELECT name FROM restaurants WHERE id = $1', [
      restaurantId
    ]);
    restaurantName = rRes.rows[0]?.name ?? null;
  }

  const itemsRes = await pool.query<{
    dish_id: string;
    name: string;
    price: number;
    quantity: number;
  }>(
    `SELECT ci.dish_id, d.name, d.price, ci.quantity
     FROM cart_items ci
     JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.user_id = $1
     ORDER BY ci.dish_id ASC`,
    [group.owner_id]
  );

  const items = itemsRes.rows.map((r) => ({
    dish_id: r.dish_id,
    name: r.name,
    unit_price: r.price,
    quantity: r.quantity,
    line_total: r.price * r.quantity
  }));
  const total = items.reduce((s, i) => s + i.line_total, 0);

  const contribRes = await pool.query<{
    friend_name: string;
    dish_id: string;
    dish_name: string;
    quantity: number;
  }>(
    `SELECT c.friend_name, c.dish_id, d.name AS dish_name, c.quantity
     FROM group_cart_contributions c
     JOIN dishes d ON d.id = c.dish_id
     WHERE c.group_token = $1
     ORDER BY c.created_at ASC`,
    [token]
  );

  return {
    token,
    owner_name: group.owner_name,
    city: group.owner_city,
    budget: group.owner_budget,
    restaurant_id: restaurantId,
    restaurant_name: restaurantName,
    items,
    total,
    contributions: contribRes.rows
  };
}

function buildSyntheticFriendUser(
  group: GroupOwnerRow,
  diet: Diet,
  allergens: Allergen[]
): UserProfile {
  return {
    id: group.owner_id,
    email: 'group-friend@local',
    name: 'Friend',
    diet: tightenDiet(group.owner_diet, diet),
    allergens: Array.from(new Set([...group.owner_allergens, ...allergens])),
    city: group.owner_city,
    address_label: group.owner_address,
    lat: group.owner_lat,
    lng: group.owner_lng,
    default_budget: group.owner_budget,
    is_eval: false
  };
}

export async function searchRestaurantsForGroupFriend(
  token: string,
  diet: Diet,
  rawAllergens: string[],
  query?: string,
  clock: Clock = systemClock
) {
  const group = await loadGroupOwner(token, clock);
  const allergens = validateAllergens(rawAllergens);
  const friendUser = buildSyntheticFriendUser(group, diet, allergens);
  return searchRestaurants(friendUser, { query, open_only: true, limit: 20 }, { clock });
}

export async function getMenuForGroupFriend(
  token: string,
  restaurantId: string,
  diet: Diet,
  rawAllergens: string[],
  clock: Clock = systemClock
) {
  const group = await loadGroupOwner(token, clock);
  const allergens = validateAllergens(rawAllergens);
  const friendUser = buildSyntheticFriendUser(group, diet, allergens);
  return getMenu(friendUser, { restaurant_id: restaurantId }, { clock });
}

export async function addFriendItemToGroupCart(
  token: string,
  rawInput: unknown,
  clock: Clock = systemClock
) {
  const parsed = AddFriendItemSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid group item input.',
      `Provide friend_name, friend_diet, friend_allergens (${ALLERGENS.join(', ')}), dish_id, and quantity >= 1.`
    );
  }
  const input = parsed.data;
  const friendAllergens = validateAllergens(input.friend_allergens);
  const group = await loadGroupOwner(token, clock);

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
    throw new AppError(404, 'NOT_FOUND', `Dish "${input.dish_id}" not found.`, 'Pick a valid dish from the menu.');
  }

  if (dish.rest_city.toLowerCase() !== group.owner_city.toLowerCase()) {
    throw new AppError(
      400,
      'CITY_MISMATCH',
      `Restaurant "${dish.rest_name}" is in ${dish.rest_city}, not the host's city (${group.owner_city}).`,
      `Pick a restaurant in ${group.owner_city}.`
    );
  }

  if (!isRestaurantOpen(dish.rest_is_open, dish.rest_open_hours, clock)) {
    throw new AppError(
      400,
      'RESTAURANT_CLOSED',
      `Restaurant "${dish.rest_name}" is currently closed.`,
      'Choose an open restaurant.'
    );
  }

  // Enforce friend's diet & allergies
  assertDishSafeForUser(input.friend_diet, friendAllergens, {
    id: dish.id,
    name: dish.name,
    veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly,
    allergens: dish.allergens
  });

  // Enforce host's diet & allergies without revealing host restrictions
  if (!isDishSafeForUser(group.owner_diet, group.owner_allergens, dish)) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'This dish isn’t allowed in this group order.',
      'Choose another dish from the menu.'
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO carts (user_id, restaurant_id) VALUES ($1, NULL) ON CONFLICT (user_id) DO NOTHING',
      [group.owner_id]
    );
    const cartRow = await client.query<{ restaurant_id: string | null }>(
      'SELECT restaurant_id FROM carts WHERE user_id = $1 FOR UPDATE',
      [group.owner_id]
    );
    const currentRestId = cartRow.rows[0]?.restaurant_id ?? null;
    if (currentRestId && currentRestId !== dish.restaurant_id) {
      throw new AppError(
        409,
        'CART_CONFLICT',
        `The group cart is already locked to restaurant ${currentRestId}.`,
        'Pick a dish from the same restaurant.'
      );
    }

    // Enforce owner's budget
    const totalRes = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(d.price * ci.quantity), 0)::text AS total
       FROM cart_items ci
       JOIN dishes d ON d.id = ci.dish_id
       WHERE ci.user_id = $1`,
      [group.owner_id]
    );
    const currentTotal = Number(totalRes.rows[0]?.total ?? '0');
    const addedCost = dish.price * input.quantity;
    if (group.owner_budget !== null && currentTotal + addedCost > group.owner_budget) {
      throw new AppError(
        400,
        'CONFLICT',
        `Adding ${input.quantity}× ${dish.name} (₹${addedCost}) would push the cart to ₹${currentTotal + addedCost}, exceeding the host's ₹${group.owner_budget} budget.`,
        `Choose a cheaper item within the remaining ₹${Math.max(0, group.owner_budget - currentTotal)} budget.`
      );
    }

    await client.query(
      'UPDATE carts SET restaurant_id = $2, updated_at = now() WHERE user_id = $1',
      [group.owner_id, dish.restaurant_id]
    );
    await client.query(
      `INSERT INTO cart_items (user_id, dish_id, quantity)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity`,
      [group.owner_id, dish.id, input.quantity]
    );
    await client.query(
      `INSERT INTO group_cart_contributions (group_token, friend_name, friend_diet, friend_allergens, dish_id, quantity)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [token, input.friend_name, input.friend_diet, friendAllergens, dish.id, input.quantity]
    );
    await client.query(
      'UPDATE order_confirmations SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()',
      [group.owner_id]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return getGroupCartState(token, clock);
}
