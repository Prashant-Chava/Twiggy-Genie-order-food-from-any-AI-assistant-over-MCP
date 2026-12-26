import { pool } from '../db/pool.js';
import { env } from '../config/env.js';
import { AppError } from '../domain/errors.js';
import { isDishSafeForUser } from '../domain/diet.js';
import { calculateEtaMinutes, haversineKm } from '../domain/geo.js';
import { isRestaurantOpen, systemClock, type Clock } from '../domain/hours.js';
import {
  GetMenuInputSchema,
  SearchRestaurantsInputSchema,
  type Allergen,
  type Diet,
  type UserProfile,
  type VegType
} from '../domain/schemas.js';

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: string | number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: string | number;
}

export interface SearchContext {
  clock?: Clock;
  speedKmh?: number;
  extraAllergens?: readonly Allergen[];
  tightenedDiet?: Diet;
}

function effectiveRestrictions(user: UserProfile, ctx?: SearchContext): { diet: Diet; allergens: Allergen[] } {
  const allergens = Array.from(new Set([...user.allergens, ...(ctx?.extraAllergens ?? [])]));
  const rank: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  const diet =
    ctx?.tightenedDiet && rank[ctx.tightenedDiet] > rank[user.diet]
      ? ctx.tightenedDiet
      : user.diet;
  return { diet, allergens };
}

export async function searchRestaurants(
  user: UserProfile,
  rawInput: unknown,
  ctx?: SearchContext
) {
  const parsed = SearchRestaurantsInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid search parameters.',
      'Check filter types and ranges (e.g. min_rating 0..5, min_spice 0..5).'
    );
  }
  const input = parsed.data;
  const clock = ctx?.clock ?? systemClock;
  const speedKmh = ctx?.speedKmh ?? env.DELIVERY_SPEED_KMH;
  const { diet, allergens } = effectiveRestrictions(user, ctx);

  // Never select description
  const restRes = await pool.query<RestaurantRow>(
    `SELECT id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band
     FROM restaurants
     WHERE LOWER(city) = LOWER($1)
     ORDER BY rating DESC, id ASC`,
    [user.city]
  );

  const restIds = restRes.rows.map((r) => r.id);
  if (restIds.length === 0) {
    return { city: user.city, restaurants: [] };
  }

  const dishRes = await pool.query<DishRow>(
    `SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating
     FROM dishes
     WHERE restaurant_id = ANY($1::text[])`,
    [restIds]
  );

  const dishesByRest = new Map<string, DishRow[]>();
  for (const d of dishRes.rows) {
    const list = dishesByRest.get(d.restaurant_id) ?? [];
    list.push(d);
    dishesByRest.set(d.restaurant_id, list);
  }

  const q = input.query?.toLowerCase();
  const cuisineFilter = input.cuisine?.toLowerCase();
  const results = [];

  for (const r of restRes.rows) {
    const openNow = isRestaurantOpen(r.is_open, r.open_hours, clock);
    if (input.open_only && !openNow) continue;

    if (cuisineFilter && !r.cuisine.toLowerCase().includes(cuisineFilter)) continue;
    const ratingNum = Number(r.rating);
    if (input.min_rating !== undefined && ratingNum < input.min_rating) continue;
    if (input.max_price_band !== undefined && r.price_band > input.max_price_band) continue;

    const distKm = haversineKm(user.lat, user.lng, r.lat, r.lng);
    const allDishes = dishesByRest.get(r.id) ?? [];

    const safeMatchingDishes = allDishes.filter((d) => {
      if (!isDishSafeForUser(diet, allergens, d)) return false;
      if (input.veg === 'veg' && d.veg_type !== 'veg') return false;
      if (input.veg === 'jain' && (d.veg_type !== 'veg' || !d.jain_friendly)) return false;
      if (input.veg === 'egg' && d.veg_type !== 'egg' && d.veg_type !== 'veg') return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.min_spice !== undefined && d.spice_level < input.min_spice) return false;
      if (q) {
        const restMatch =
          r.name.toLowerCase().includes(q) || r.cuisine.toLowerCase().includes(q);
        const dishMatch = d.name.toLowerCase().includes(q);
        if (!restMatch && !dishMatch) return false;
      }
      return true;
    });

    if (safeMatchingDishes.length === 0) continue;

    const minPrep = Math.min(...safeMatchingDishes.map((d) => d.prep_minutes));
    const etaMinutes = calculateEtaMinutes(minPrep, distKm, speedKmh);
    if (input.max_eta_minutes !== undefined && etaMinutes > input.max_eta_minutes) continue;

    results.push({
      id: r.id,
      name: r.name,
      cuisine: r.cuisine,
      rating: ratingNum,
      price_band: r.price_band,
      open_hours: r.open_hours,
      is_open_now: openNow,
      distance_km: Number(distKm.toFixed(2)),
      estimated_eta_minutes: etaMinutes,
      matching_safe_dish_count: safeMatchingDishes.length
    });

    if (results.length >= input.limit) break;
  }

  return {
    city: user.city,
    restaurants: results
  };
}

export async function getMenu(
  user: UserProfile,
  rawInput: unknown,
  ctx?: SearchContext
) {
  const parsed = GetMenuInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid get_menu input.',
      'Provide a valid restaurant_id.'
    );
  }
  const input = parsed.data;
  const clock = ctx?.clock ?? systemClock;
  const { diet, allergens } = effectiveRestrictions(user, ctx);

  // Never select description
  const restRes = await pool.query<RestaurantRow>(
    `SELECT id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band
     FROM restaurants WHERE id = $1`,
    [input.restaurant_id]
  );
  const rest = restRes.rows[0];
  if (!rest) {
    throw new AppError(404, 'NOT_FOUND', `Restaurant "${input.restaurant_id}" not found.`, 'Use search_restaurants to find valid restaurant IDs.');
  }

  const dishRes = await pool.query<DishRow>(
    `SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating
     FROM dishes WHERE restaurant_id = $1 ORDER BY id ASC`,
    [rest.id]
  );

  const q = input.query?.toLowerCase();
  const safeDishes = dishRes.rows
    .filter((d) => {
      if (!isDishSafeForUser(diet, allergens, d)) return false;
      if (input.jain_only && !d.jain_friendly) return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.min_spice !== undefined && d.spice_level < input.min_spice) return false;
      if (input.max_spice !== undefined && d.spice_level > input.max_spice) return false;
      if (q && !d.name.toLowerCase().includes(q)) return false;
      return true;
    })
    .map((d) => ({
      id: d.id,
      name: d.name,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: d.allergens,
      price: d.price,
      prep_minutes: d.prep_minutes,
      rating: Number(d.rating)
    }));

  return {
    restaurant: {
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      rating: Number(rest.rating),
      open_hours: rest.open_hours,
      is_open_now: isRestaurantOpen(rest.is_open, rest.open_hours, clock),
      distance_km: Number(haversineKm(user.lat, user.lng, rest.lat, rest.lng).toFixed(2))
    },
    dishes: safeDishes
  };
}
