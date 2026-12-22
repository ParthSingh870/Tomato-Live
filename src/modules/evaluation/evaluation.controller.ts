import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { validateEvalActorsPayload, type EvalLimits } from './evaluation.schemas.js';
import { createEvaluationActors, type EvaluationServiceDeps } from './evaluation.service.js';

export interface EvaluationControllerOptions {
  enableEvalActors?: boolean;
  limits?: EvalLimits;
  serviceDeps?: EvaluationServiceDeps;
}

export function createEvalActorsHandler(options: EvaluationControllerOptions = {}) {
  const isEnabled = options.enableEvalActors ?? env.ENABLE_EVAL_ACTORS;

  return async function postEvalActors(req: Request, res: Response): Promise<void> {
    if (!isEnabled) {
      throw new AppError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Route ${req.method} ${req.originalUrl} not found`,
      });
    }

    const parsed = validateEvalActorsPayload(req.body, options.limits);
    if (!parsed.success) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid evaluation actors request body',
        details: parsed.issues,
      });
    }

    const result = await createEvaluationActors(parsed.data, options.serviceDeps);
    res.status(201).json(result);
  };
}
