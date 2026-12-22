import { z } from 'zod';
import { env } from '../../config/env.js';

export interface EvalLimits {
  maxRiders: number;
  maxRestaurants: number;
  maxCustomers: number;
}

const FORBIDDEN_EVAL_KEYS = new Set([
  'admins',
  'admin',
  'isAdmin',
  'is_admin',
  'role',
  'roles',
  'passwordHash',
  'password_hash',
  'isEval',
  'is_eval',
  'permissions',
]);

export function createEvalActorsBodySchema(
  limits: EvalLimits = {
    maxRiders: env.EVAL_MAX_RIDERS,
    maxRestaurants: env.EVAL_MAX_RESTAURANTS,
    maxCustomers: env.EVAL_MAX_CUSTOMERS,
  },
) {
  return z.object({
    riders: z.number().int().min(0).max(limits.maxRiders),
    restaurants: z.number().int().min(0).max(limits.maxRestaurants),
    customers: z.number().int().min(0).max(limits.maxCustomers),
    near: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
    rider_capacity: z.number().int().min(1).max(10).default(2),
  });
}

export type EvalPayloadValidationResult =
  | { success: true; data: EvalActorsBody }
  | { success: false; issues: Array<{ path: Array<string | number>; message: string }> };

export function validateEvalActorsPayload(
  rawBody: unknown,
  limits?: EvalLimits,
): EvalPayloadValidationResult {
  if (rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
    const obj = rawBody as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_EVAL_KEYS.has(key)) {
        return {
          success: false,
          issues: [{ path: [key], message: `Protected field "${key}" is not permitted` }],
        };
      }
    }
  }

  const parsed = createEvalActorsBodySchema(limits).safeParse(rawBody);
  if (!parsed.success) {
    return {
      success: false,
      issues: parsed.error.issues.map((i) => ({
        path: i.path.filter(
          (p): p is string | number => typeof p === 'string' || typeof p === 'number',
        ),
        message: i.message,
      })),
    };
  }
  return { success: true, data: parsed.data };
}

export const evalActorsBodySchema = createEvalActorsBodySchema();

export const evalActorsResponseSchema = z.object({
  riders: z.array(
    z.object({
      id: z.uuid(),
      token: z.string().min(1),
      capacity: z.number().int().min(1).max(10),
    }),
  ),
  restaurants: z.array(
    z.object({
      id: z.uuid(),
      token: z.string().min(1),
    }),
  ),
  customers: z.array(
    z.object({
      id: z.uuid(),
      token: z.string().min(1),
    }),
  ),
});

export type EvalActorsBody = z.infer<typeof evalActorsBodySchema>;
export type EvalActorsResponse = z.infer<typeof evalActorsResponseSchema>;
