import { Router } from 'express';
import { getMenu, searchRestaurants } from '../services/catalog.service.js';
import { requireAuth } from './middleware/auth.js';

export const catalogRouter = Router();

catalogRouter.use(requireAuth);

function parseOptionalNumber(val: unknown): number | undefined {
  if (val === undefined || val === '') return undefined;
  const num = Number(val);
  return Number.isNaN(num) ? (val as unknown as number) : num;
}

function parseOptionalBoolean(val: unknown): boolean | undefined {
  if (val === undefined || val === '') return undefined;
  if (val === 'true') return true;
  if (val === 'false') return false;
  return val as unknown as boolean;
}

catalogRouter.get('/', async (req, res, next) => {
  try {
    const result = await searchRestaurants(req.user!, {
      query: req.query.query,
      cuisine: req.query.cuisine,
      veg: req.query.veg,
      max_eta_minutes: parseOptionalNumber(req.query.max_eta_minutes),
      min_rating: parseOptionalNumber(req.query.min_rating),
      max_price_band: parseOptionalNumber(req.query.max_price_band),
      min_spice: parseOptionalNumber(req.query.min_spice),
      max_price: parseOptionalNumber(req.query.max_price),
      exclude_allergens:
        typeof req.query.exclude_allergens === 'string' && req.query.exclude_allergens.trim().length > 0
          ? req.query.exclude_allergens.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined,
      open_only: parseOptionalBoolean(req.query.open_only),
      limit: parseOptionalNumber(req.query.limit)
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

catalogRouter.get('/:id/menu', async (req, res, next) => {
  try {
    const result = await getMenu(req.user!, {
      restaurant_id: req.params.id,
      query: req.query.query,
      max_price: parseOptionalNumber(req.query.max_price),
      min_spice: parseOptionalNumber(req.query.min_spice),
      max_spice: parseOptionalNumber(req.query.max_spice),
      jain_only: parseOptionalBoolean(req.query.jain_only)
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});
