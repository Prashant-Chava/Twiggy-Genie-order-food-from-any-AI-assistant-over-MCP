import { Router } from 'express';
import { pool } from '../db/pool.js';
import type { Allergen, Diet } from '../domain/schemas.js';
import { getUserPreferences } from '../services/preferences.service.js';
import { getProfile, updateProfile } from '../services/profile.service.js';
import { requireAuth } from './middleware/auth.js';

export const profileRouter = Router();

profileRouter.use(requireAuth);

profileRouter.get('/', async (req, res, next) => {
  try {
    const profile = await getProfile(req.user!.id);
    res.json(profile);
  } catch (err) {
    next(err);
  }
});

profileRouter.patch('/', async (req, res, next) => {
  try {
    const profile = await updateProfile(req.user!.id, req.body);
    res.json(profile);
  } catch (err) {
    next(err);
  }
});

profileRouter.get('/preferences', async (req, res, next) => {
  try {
    let sessionRestrictions: { extraAllergens?: Allergen[]; tightenedDiet?: Diet } | undefined;
    const sessionId = req.headers['x-session-id'];
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const sRes = await pool.query<{ extra_allergens: Allergen[]; tightened_diet: Diet | null }>(
        'SELECT extra_allergens, tightened_diet FROM chat_sessions WHERE id = $1 AND user_id = $2',
        [sessionId, req.user!.id]
      );
      if (sRes.rows[0]) {
        sessionRestrictions = {
          extraAllergens: sRes.rows[0].extra_allergens,
          tightenedDiet: sRes.rows[0].tightened_diet ?? undefined
        };
      }
    }
    const prefs = await getUserPreferences(req.user!, sessionRestrictions);
    res.json(prefs);
  } catch (err) {
    next(err);
  }
});
