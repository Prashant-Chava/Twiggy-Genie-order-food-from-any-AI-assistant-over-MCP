import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';
import { createEvalToken } from '../services/auth.service.js';

export const evalRouter = Router();

const evalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: env.EVAL_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    code: 'CONFLICT',
    message: 'Too many eval token requests.',
    suggestion: 'Wait a minute before requesting another eval token.'
  }
});

evalRouter.post('/token', evalLimiter, async (req, res, next) => {
  try {
    const result = await createEvalToken(req.body);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});
