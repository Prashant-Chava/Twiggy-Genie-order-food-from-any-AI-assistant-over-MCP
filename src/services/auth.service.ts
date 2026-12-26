import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import {
  ALLERGENS,
  EvalTokenInputSchema,
  LoginInputSchema,
  SignupInputSchema,
  type Allergen,
  type Diet,
  type UserProfile
} from '../domain/schemas.js';

const scryptAsync = promisify(crypto.scrypt);

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hexHash] = stored.split(':');
  if (!salt || !hexHash) return false;
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

async function issueTokenForUser(userId: string): Promise<string> {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  await pool.query(
    'INSERT INTO auth_tokens (token_hash, user_id) VALUES ($1, $2)',
    [tokenHash, userId]
  );
  return rawToken;
}

function mapUserRow(row: {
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
}): UserProfile {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    diet: row.diet,
    allergens: row.allergens,
    city: row.city,
    address_label: row.address_label,
    lat: row.lat,
    lng: row.lng,
    default_budget: row.default_budget,
    is_eval: row.is_eval
  };
}

async function resolveCityAndCentroid(cityInput: string): Promise<{ city: string; lat: number; lng: number }> {
  const res = await pool.query<{ city: string; lat: number; lng: number }>(
    `SELECT MIN(city) AS city, AVG(lat) AS lat, AVG(lng) AS lng
     FROM restaurants
     WHERE LOWER(city) = LOWER($1)`,
    [cityInput.trim()]
  );
  const row = res.rows[0];
  if (!row || !row.city || row.lat === null || row.lng === null) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      `Unknown city: "${cityInput}".`,
      'Supported cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune.'
    );
  }
  return { city: row.city, lat: Number(row.lat), lng: Number(row.lng) };
}

export async function signupUser(rawInput: unknown): Promise<{ token: string; user: UserProfile }> {
  const parsed = SignupInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid signup input.',
      `Provide valid email, password (>=6 chars), diet, allergens (${ALLERGENS.join(', ')}), city, address_label, lat, lng.`
    );
  }
  const input = parsed.data;
  const resolved = await resolveCityAndCentroid(input.city);
  const passwordHash = await hashPassword(input.password);

  try {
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
      `INSERT INTO users (email, password_hash, name, diet, allergens, city, address_label, lat, lng, default_budget, is_eval)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE)
       RETURNING id, email, name, diet, allergens, city, address_label, lat, lng, default_budget, is_eval`,
      [
        input.email.toLowerCase(),
        passwordHash,
        input.name,
        input.diet,
        input.allergens,
        resolved.city,
        input.address_label,
        input.lat,
        input.lng,
        input.default_budget ?? null
      ]
    );
    const user = mapUserRow(res.rows[0]!);
    const token = await issueTokenForUser(user.id);
    return { token, user };
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505') {
      throw new AppError(409, 'CONFLICT', 'An account with this email already exists.', 'Log in instead or use another email.');
    }
    throw err;
  }
}

export async function loginUser(rawInput: unknown): Promise<{ token: string; user: UserProfile }> {
  const parsed = LoginInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(400, 'INVALID_INPUT', 'Email and password are required.', 'Provide valid login credentials.');
  }
  const { email, password } = parsed.data;

  const res = await pool.query<{
    id: string;
    email: string;
    password_hash: string | null;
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
    `SELECT id, email, password_hash, name, diet, allergens, city, address_label, lat, lng, default_budget, is_eval
     FROM users WHERE email = $1`,
    [email.toLowerCase()]
  );

  const row = res.rows[0];
  if (!row || !row.password_hash || !(await verifyPassword(password, row.password_hash))) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password.', 'Check your email and password.');
  }

  const user = mapUserRow(row);
  const token = await issueTokenForUser(user.id);
  return { token, user };
}

export async function logoutToken(rawToken: string): Promise<void> {
  await pool.query('DELETE FROM auth_tokens WHERE token_hash = $1', [hashToken(rawToken)]);
}

export async function authenticateBearerToken(rawToken: string): Promise<UserProfile> {
  const tokenHash = hashToken(rawToken);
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
    `SELECT u.id, u.email, u.name, u.diet, u.allergens, u.city, u.address_label, u.lat, u.lng, u.default_budget, u.is_eval
     FROM auth_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = $1 AND (t.expires_at IS NULL OR t.expires_at > now())`,
    [tokenHash]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired bearer token.', 'Log in or request a new eval token.');
  }
  return mapUserRow(row);
}

export async function createEvalToken(rawInput: unknown): Promise<{ token: string }> {
  const parsed = EvalTokenInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ?? 'Invalid eval token profile.',
      `Provide diet (veg|jain|eggetarian|nonveg), allergens (subset of ${ALLERGENS.join(', ')}), city, and optional positive integer budget.`
    );
  }
  const input = parsed.data;
  const centroid = await resolveCityAndCentroid(input.city);
  const evalEmail = `eval_${crypto.randomUUID()}@eval.local`;

  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, diet, allergens, city, address_label, lat, lng, default_budget, is_eval)
     VALUES ($1, NULL, 'Eval User', $2, $3, $4, $5, $6, $7, $8, TRUE)
     RETURNING id`,
    [
      evalEmail,
      input.diet,
      input.allergens,
      centroid.city,
      `${centroid.city} Center`,
      centroid.lat,
      centroid.lng,
      input.budget ?? null
    ]
  );

  const token = await issueTokenForUser(res.rows[0]!.id);
  return { token };
}
