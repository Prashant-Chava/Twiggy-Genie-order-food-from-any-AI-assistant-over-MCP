import { Router } from 'express';
import { AppError } from '../domain/errors.js';
import type { Clock } from '../domain/hours.js';
import { DietSchema } from '../domain/schemas.js';
import {
  addFriendItemToGroupCart,
  createGroupShareLink,
  getGroupCartState,
  getMenuForGroupFriend,
  searchRestaurantsForGroupFriend
} from '../services/group.service.js';
import { requireAuth } from './middleware/auth.js';

function parseFriendFilters(query: Record<string, unknown>) {
  const dietParsed = DietSchema.safeParse(query.diet ?? 'veg');
  if (!dietParsed.success) {
    throw new AppError(400, 'INVALID_INPUT', 'Invalid diet.', 'Use veg, jain, eggetarian, or nonveg.');
  }
  const allergens =
    typeof query.allergens === 'string' && query.allergens
      ? query.allergens.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  return { diet: dietParsed.data, allergens };
}

export function createGroupRouter(clock?: Clock) {
  const router = Router();

  router.post('/', requireAuth, async (req, res, next) => {
    try {
      const link = await createGroupShareLink(req.user!, clock);
      res.status(201).json(link);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:token', async (req, res, next) => {
    try {
      const state = await getGroupCartState(req.params.token!, clock);
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:token/restaurants', async (req, res, next) => {
    try {
      const { diet, allergens } = parseFriendFilters(req.query);
      const query = typeof req.query.query === 'string' ? req.query.query : undefined;
      const result = await searchRestaurantsForGroupFriend(
        req.params.token!,
        diet,
        allergens,
        query,
        clock
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:token/restaurants/:id/menu', async (req, res, next) => {
    try {
      const { diet, allergens } = parseFriendFilters(req.query);
      const result = await getMenuForGroupFriend(
        req.params.token!,
        req.params.id!,
        diet,
        allergens,
        clock
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:token/items', async (req, res, next) => {
    try {
      const state = await addFriendItemToGroupCart(req.params.token!, req.body, clock);
      res.status(201).json(state);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
