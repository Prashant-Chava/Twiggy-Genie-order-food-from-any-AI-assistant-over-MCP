import { Router } from 'express';
import { loginUser, logoutToken, signupUser } from '../services/auth.service.js';
import { requireAuth } from './middleware/auth.js';

export const authRouter = Router();

authRouter.post('/signup', async (req, res, next) => {
  try {
    const result = await signupUser(req.body);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const result = await loginUser(req.body);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await logoutToken(req.bearerToken!);
    res.status(200).json({ ok: true });
  } catch (err) {
    next(err);
  }
});
