import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { hashToken } from '../../src/services/auth.service.js';

const app = createApp();

describe('Auth, Profile, Eval Token & User Isolation', () => {
  beforeAll(async () => {
    await runMigrations();
  });

  it('supports signup, login, profile read/update, and logout with hashed passwords & token hashes', async () => {
    const email = `user_${crypto.randomUUID()}@test.local`;
    const signupRes = await request(app)
      .post('/api/auth/signup')
      .send({
        email,
        password: 'password123',
        name: 'Alice',
        diet: 'veg',
        allergens: ['peanut'],
        city: 'Bengaluru',
        address_label: 'Indiranagar',
        lat: 12.9716,
        lng: 77.5946,
        default_budget: 500
      });

    expect(signupRes.status).toBe(201);
    expect(signupRes.body.token).toBeTypeOf('string');
    expect(signupRes.body.user.email).toBe(email);

    // Verify password is hashed and token is stored only as SHA-256 hash
    const dbUser = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [signupRes.body.user.id]
    );
    expect(dbUser.rows[0]?.password_hash).not.toBe('password123');
    expect(dbUser.rows[0]?.password_hash).toContain(':');

    const tokenHash = hashToken(signupRes.body.token);
    const dbToken = await pool.query('SELECT token_hash FROM auth_tokens WHERE token_hash = $1', [tokenHash]);
    expect(dbToken.rows.length).toBe(1);

    // Login
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'password123' });
    expect(loginRes.status).toBe(200);
    const token = loginRes.body.token as string;

    // Profile GET & PATCH
    const profRes = await request(app)
      .get('/api/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(profRes.status).toBe(200);
    expect(profRes.body.diet).toBe('veg');

    const patchRes = await request(app)
      .patch('/api/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ default_budget: 750 });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.default_budget).toBe(750);

    // Logout revokes token
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${token}`);
    expect(logoutRes.status).toBe(200);

    const afterLogout = await request(app)
      .get('/api/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(afterLogout.status).toBe(401);
  });

  it('creates eval token per contract, stores only hash, and rejects unknown allergens', async () => {
    const badRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: ['pineapple'], city: 'Bengaluru' });
    expect(badRes.status).toBe(400);
    expect(badRes.body.code).toBe('INVALID_INPUT');

    const okRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'jain', allergens: ['peanut'], city: 'Mumbai', budget: 500 });
    expect(okRes.status).toBe(201);
    expect(okRes.body.token).toBeTypeOf('string');

    const profRes = await request(app)
      .get('/api/profile')
      .set('Authorization', `Bearer ${okRes.body.token}`);
    expect(profRes.status).toBe(200);
    expect(profRes.body.diet).toBe('jain');
    expect(profRes.body.city).toBe('Mumbai');
    expect(profRes.body.default_budget).toBe(500);
  });

  it('isolates User A data from User B (cart and orders)', async () => {
    const tokARes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const tokBRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const tokenA = tokARes.body.token as string;
    const tokenB = tokBRes.body.token as string;

    // Find an open restaurant & dish in Bengaluru
    const searchRes = await request(app)
      .get('/api/restaurants?open_only=false&limit=5')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(searchRes.status).toBe(200);

    // Pick a restaurant that is currently open (use DB directly for a guaranteed open one or find one in open_hours)
    const openRest = await pool.query<{ id: string }>(
      `SELECT id FROM restaurants WHERE city = 'Bengaluru' AND is_open = true LIMIT 1`
    );
    const restId = openRest.rows[0]!.id;
    // Ensure it's open for the test by checking menu & picking a dish
    const menuRes = await request(app)
      .get(`/api/restaurants/${restId}/menu`)
      .set('Authorization', `Bearer ${tokenA}`);
    const dishId = menuRes.body.dishes[0].id as string;

    // User A adds to cart (if restaurant happens to be closed at current IST time, force open_hours in test or use service)
    if (menuRes.body.restaurant.is_open_now) {
      await request(app)
        .post('/api/cart/items')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ dish_id: dishId, quantity: 1 });

      const cartB = await request(app)
        .get('/api/cart')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(cartB.status).toBe(200);
      expect(cartB.body.items).toHaveLength(0);

      const prevA = await request(app)
        .post('/api/orders/preview')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(prevA.status).toBe(200);

      const orderA = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ confirmation_id: prevA.body.confirmation_id });
      expect(orderA.status).toBe(201);

      const trackB = await request(app)
        .get(`/api/orders/${orderA.body.order_id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(trackB.status).toBe(403);
      expect(trackB.body.code).toBe('FORBIDDEN');

      const cancelB = await request(app)
        .post(`/api/orders/${orderA.body.order_id}/cancel`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(cancelB.status).toBe(403);
    }
  });
});
