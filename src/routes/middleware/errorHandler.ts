import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../domain/errors.js';

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.status).json(err.toJSON());
    return;
  }
  console.error('Unhandled error:', err);
  res.status(500).json({
    code: 'INTERNAL_ERROR',
    message: 'An unexpected error occurred.',
    suggestion: 'Retry the request or contact support.'
  });
}
