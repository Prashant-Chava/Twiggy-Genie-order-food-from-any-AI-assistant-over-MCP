import { pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { ALLERGENS, UpdateProfileInputSchema, type Allergen, type Diet, type UserProfile } from '../domain/schemas.js';

export async function getProfile(userId: string): Promise<UserProfile> {
  const res = await pool.query<{
    id: string;
    email: string;
    name: string;
    diet: Diet;
    allergens: Allergen[];
    city: string;
    address_label: string;
    lat: number;
    lng: number;
    default_budget: number | null;
    is_eval: boolean;
  }>(
    `SELECT id, email, name, diet, allergens, city, address_label, lat, lng, default_budget, is_eval
     FROM users WHERE id = $1`,
    [userId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'User not found.', 'Sign up or log in again.');
  }
  return row;
}

export async function updateProfile(userId: string, rawInput: unknown): Promise<UserProfile> {
  const parsed = UpdateProfileInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid profile update.',
      `Allowed allergens: ${ALLERGENS.join(', ')}.`
    );
  }
  const input = parsed.data;
  const current = await getProfile(userId);

  let city = current.city;
  if (input.city !== undefined) {
    const cityRes = await pool.query<{ city: string }>(
      'SELECT DISTINCT city FROM restaurants WHERE LOWER(city) = LOWER($1)',
      [input.city.trim()]
    );
    if (!cityRes.rows[0]) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        `Unknown city: "${input.city}".`,
        'Supported cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune.'
      );
    }
    city = cityRes.rows[0].city;
  }

  const res = await pool.query<{
    id: string;
    email: string;
    name: string;
    diet: Diet;
    allergens: Allergen[];
    city: string;
    address_label: string;
    lat: number;
    lng: number;
    default_budget: number | null;
    is_eval: boolean;
  }>(
    `UPDATE users SET
       name = $2,
       diet = $3,
       allergens = $4,
       city = $5,
       address_label = $6,
       lat = $7,
       lng = $8,
       default_budget = $9
     WHERE id = $1
     RETURNING id, email, name, diet, allergens, city, address_label, lat, lng, default_budget, is_eval`,
    [
      userId,
      input.name ?? current.name,
      input.diet ?? current.diet,
      input.allergens ?? current.allergens,
      city,
      input.address_label ?? current.address_label,
      input.lat ?? current.lat,
      input.lng ?? current.lng,
      input.default_budget !== undefined ? input.default_budget : current.default_budget
    ]
  );

  return res.rows[0]!;
}
