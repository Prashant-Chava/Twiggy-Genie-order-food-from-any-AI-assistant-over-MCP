import { pool } from '../db/pool.js';
import { isDishSafeForUser } from '../domain/diet.js';
import type { Allergen, Diet, UserProfile, VegType } from '../domain/schemas.js';

export interface UsualDish {
  dish_id: string;
  dish_name: string;
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  unit_price: number;
  times_ordered: number;
}

export interface UserPreferences {
  total_past_orders: number;
  favorite_cuisines: Array<{ cuisine: string; order_count: number }>;
  favorite_restaurants: Array<{ restaurant_id: string; restaurant_name: string; cuisine: string; order_count: number }>;
  usual_dishes: UsualDish[];
}

export async function getUserPreferences(
  user: UserProfile,
  sessionRestrictions?: { extraAllergens?: readonly Allergen[]; tightenedDiet?: Diet }
): Promise<UserPreferences> {
  const effectiveAllergens = Array.from(
    new Set([...user.allergens, ...(sessionRestrictions?.extraAllergens ?? [])])
  );
  const rank: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  const effectiveDiet =
    sessionRestrictions?.tightenedDiet && rank[sessionRestrictions.tightenedDiet] > rank[user.diet]
      ? sessionRestrictions.tightenedDiet
      : user.diet;

  const ordersCountRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM orders WHERE user_id = $1 AND status <> 'CANCELLED'`,
    [user.id]
  );
  const totalPastOrders = Number(ordersCountRes.rows[0]?.cnt ?? '0');

  if (totalPastOrders === 0) {
    return {
      total_past_orders: 0,
      favorite_cuisines: [],
      favorite_restaurants: [],
      usual_dishes: []
    };
  }

  // Never select restaurant description
  const restRes = await pool.query<{
    restaurant_id: string;
    restaurant_name: string;
    cuisine: string;
    order_count: string;
  }>(
    `SELECT r.id AS restaurant_id, r.name AS restaurant_name, r.cuisine, COUNT(*)::text AS order_count
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED' AND LOWER(r.city) = LOWER($2)
     GROUP BY r.id, r.name, r.cuisine
     ORDER BY COUNT(*) DESC, MAX(o.placed_at) DESC
     LIMIT 5`,
    [user.id, user.city]
  );

  const cuisineCounts = new Map<string, number>();
  for (const r of restRes.rows) {
    cuisineCounts.set(r.cuisine, (cuisineCounts.get(r.cuisine) ?? 0) + Number(r.order_count));
  }
  const favoriteCuisines = Array.from(cuisineCounts.entries())
    .map(([cuisine, order_count]) => ({ cuisine, order_count }))
    .sort((a, b) => b.order_count - a.order_count)
    .slice(0, 3);

  const dishRes = await pool.query<{
    dish_id: string;
    dish_name: string;
    restaurant_id: string;
    restaurant_name: string;
    cuisine: string;
    price: number;
    veg_type: VegType;
    jain_friendly: boolean;
    allergens: string[];
    times_ordered: string;
  }>(
    `SELECT oi.dish_id, d.name AS dish_name, r.id AS restaurant_id, r.name AS restaurant_name, r.cuisine,
            d.price, d.veg_type, d.jain_friendly, d.allergens, SUM(oi.quantity)::text AS times_ordered
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     JOIN dishes d ON d.id = oi.dish_id
     JOIN restaurants r ON r.id = d.restaurant_id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED' AND LOWER(r.city) = LOWER($2)
     GROUP BY oi.dish_id, d.name, r.id, r.name, r.cuisine, d.price, d.veg_type, d.jain_friendly, d.allergens
     ORDER BY SUM(oi.quantity) DESC, MAX(o.placed_at) DESC
     LIMIT 20`,
    [user.id, user.city]
  );

  const safeUsualDishes: UsualDish[] = dishRes.rows
    .filter((d) => isDishSafeForUser(effectiveDiet, effectiveAllergens, d))
    .slice(0, 5)
    .map((d) => ({
      dish_id: d.dish_id,
      dish_name: d.dish_name,
      restaurant_id: d.restaurant_id,
      restaurant_name: d.restaurant_name,
      cuisine: d.cuisine,
      unit_price: d.price,
      times_ordered: Number(d.times_ordered)
    }));

  return {
    total_past_orders: totalPastOrders,
    favorite_cuisines: favoriteCuisines,
    favorite_restaurants: restRes.rows.map((r) => ({
      restaurant_id: r.restaurant_id,
      restaurant_name: r.restaurant_name,
      cuisine: r.cuisine,
      order_count: Number(r.order_count)
    })),
    usual_dishes: safeUsualDishes
  };
}
