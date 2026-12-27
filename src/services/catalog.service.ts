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
import { matchesAllTokens, queryTokens } from '../domain/text.js';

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

type VegFilter = 'veg' | 'jain' | 'egg' | 'nonveg';

function passesVegFilter(filter: VegFilter | undefined, d: DishRow): boolean {
  if (filter === 'veg') return d.veg_type === 'veg';
  if (filter === 'jain') return d.veg_type === 'veg' && d.jain_friendly;
  if (filter === 'egg') return d.veg_type !== 'nonveg';
  if (filter === 'nonveg') return d.veg_type === 'nonveg';
  return true;
}

export type NoMatchCode =
  | 'NOT_SERVED_IN_CITY'
  | 'DIET_OR_ALLERGEN'
  | 'CLOSED_NOW'
  | 'OVER_BUDGET'
  | 'OTHER_FILTERS';

export interface NoMatch {
  code: NoMatchCode;
  message: string;
  cheapest_price?: number;
  available_in_cities?: string[];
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

  // A query that names a food (any dish or cuisine in the catalogue) must never match a
  // restaurant just because of its name ("Biryani Express 31" serves only desserts).
  const tokens = queryTokens(input.query ?? '');
  let isFoodQuery = false;
  if (tokens.length > 0) {
    const names = await pool.query<{ label: string }>(
      'SELECT DISTINCT name AS label FROM dishes UNION SELECT DISTINCT cuisine FROM restaurants'
    );
    isFoodQuery = names.rows.some((n) => matchesAllTokens(n.label, tokens));
  }
  const matchesQuery = (r: RestaurantRow, d: DishRow): boolean => {
    if (tokens.length === 0) return true;
    if (matchesAllTokens(`${d.name} ${r.cuisine}`, tokens)) return true;
    return !isFoodQuery && matchesAllTokens(r.name, tokens);
  };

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
      if (!passesVegFilter(input.veg, d)) return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.min_spice !== undefined && d.spice_level < input.min_spice) return false;
      return matchesQuery(r, d);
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
      matching_safe_dish_count: safeMatchingDishes.length,
      matched_dishes: safeMatchingDishes
        .slice()
        .sort((a, b) => Number(b.rating) - Number(a.rating) || a.price - b.price)
        .slice(0, 3)
        .map((d) => ({ id: d.id, name: d.name, veg_type: d.veg_type, price: d.price }))
    });

    if (results.length >= input.limit) break;
  }

  if (results.length > 0) return { city: user.city, restaurants: results };

  // Nothing matched: work out the real reason so the agent never has to guess.
  const city = user.city;
  const wanted = [input.query, input.cuisine].filter(Boolean).join(' / ') || 'that';
  const pairs = restRes.rows.flatMap((r) =>
    (dishesByRest.get(r.id) ?? []).map((d) => ({ r, d }))
  );
  const food = pairs.filter(
    ({ r, d }) =>
      matchesQuery(r, d) && (!cuisineFilter || r.cuisine.toLowerCase().includes(cuisineFilter))
  );
  const safe = food.filter(
    ({ d }) => isDishSafeForUser(diet, allergens, d) && passesVegFilter(input.veg, d)
  );
  const open = safe.filter(({ r }) => isRestaurantOpen(r.is_open, r.open_hours, clock));

  let noMatch: NoMatch;
  if (food.length === 0) {
    const elsewhere = await pool.query<{ city: string; cuisine: string; name: string; rname: string }>(
      `SELECT r.city, r.cuisine, d.name, r.name AS rname FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id`
    );
    const cities = Array.from(
      new Set(
        elsewhere.rows
          .filter(
            (x) =>
              (tokens.length === 0 || matchesAllTokens(`${x.name} ${x.cuisine}`, tokens)) &&
              (!cuisineFilter || x.cuisine.toLowerCase().includes(cuisineFilter))
          )
          .map((x) => x.city)
      )
    )
      .filter((c) => c.toLowerCase() !== city.toLowerCase())
      .sort();
    noMatch = {
      code: 'NOT_SERVED_IN_CITY',
      message:
        `No restaurant in ${city} serves "${wanted}" at any price.` +
        (cities.length ? ` It is served in ${cities.join(', ')}, which cannot deliver to ${city}.` : ''),
      available_in_cities: cities
    };
  } else if (safe.length === 0) {
    noMatch = {
      code: 'DIET_OR_ALLERGEN',
      message: `"${wanted}" is served in ${city}, but no option fits the diet, allergen and veg/non-veg filters.`
    };
  } else if (open.length === 0) {
    noMatch = { code: 'CLOSED_NOW', message: `Every restaurant in ${city} with "${wanted}" is closed right now.` };
  } else if (input.max_price !== undefined && open.every(({ d }) => d.price > input.max_price!)) {
    const cheapest = Math.min(...open.map(({ d }) => d.price));
    noMatch = {
      code: 'OVER_BUDGET',
      message: `The cheapest matching "${wanted}" in ${city} costs ₹${cheapest}, above the ₹${input.max_price} limit.`,
      cheapest_price: cheapest
    };
  } else {
    noMatch = {
      code: 'OTHER_FILTERS',
      message: `"${wanted}" exists in ${city}, but the rating, delivery time, spice or price band filters removed every option.`
    };
  }

  return { city, restaurants: results, no_match: noMatch };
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

  const menuTokens = queryTokens(input.query ?? '');
  const safeDishes = dishRes.rows
    .filter((d) => {
      if (!isDishSafeForUser(diet, allergens, d)) return false;
      if (input.jain_only && !d.jain_friendly) return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.min_spice !== undefined && d.spice_level < input.min_spice) return false;
      if (input.max_spice !== undefined && d.spice_level > input.max_spice) return false;
      if (!passesVegFilter(input.veg, d)) return false;
      if (menuTokens.length && !matchesAllTokens(d.name, menuTokens)) return false;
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
