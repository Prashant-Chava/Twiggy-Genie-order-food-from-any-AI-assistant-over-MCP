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
      const dietParsed = DietSchema.safeParse(req.query.diet ?? 'veg');
      if (!dietParsed.success) {
        throw new AppError(400, 'INVALID_INPUT', 'Invalid diet.', 'Use veg, jain, eggetarian, or nonveg.');
      }
      const allergensParam = typeof req.query.allergens === 'string' && req.query.allergens
        ? req.query.allergens.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const query = typeof req.query.query === 'string' ? req.query.query : undefined;
      const result = await searchRestaurantsForGroupFriend(
        req.params.token!,
        dietParsed.data,
        allergensParam,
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
      const dietParsed = DietSchema.safeParse(req.query.diet ?? 'veg');
      if (!dietParsed.success) {
        throw new AppError(400, 'INVALID_INPUT', 'Invalid diet.', 'Use veg, jain, eggetarian, or nonveg.');
      }
      const allergensParam = typeof req.query.allergens === 'string' && req.query.allergens
        ? req.query.allergens.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const result = await getMenuForGroupFriend(
        req.params.token!,
        req.params.id!,
        dietParsed.data,
        allergensParam,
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
