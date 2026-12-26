import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../domain/errors.js';
import type { UserProfile } from '../../domain/schemas.js';
import { authenticateBearerToken } from '../../services/auth.service.js';

declare global {
  namespace Express {
    interface Request {
      user?: UserProfile;
      bearerToken?: string;
    }
  }
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer token.', 'Include Authorization: Bearer <token>.');
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Empty Bearer token.', 'Include Authorization: Bearer <token>.');
    }
    req.user = await authenticateBearerToken(token);
    req.bearerToken = token;
    next();
  } catch (err) {
    next(err);
  }
}
