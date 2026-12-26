import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  PORT: z.coerce.number().int().positive().default(3000),
  DELIVERY_SPEED_KMH: z.coerce.number().positive().default(20),
  ORDER_STAGE_MS: z.coerce.number().int().positive().default(15000),
  EVAL_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  LLM_PROVIDER: z.string().optional(),
  LLM_MODEL: z.string().optional()
});

export const env = envSchema.parse(process.env);
