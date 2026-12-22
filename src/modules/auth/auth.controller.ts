import type { Request, Response } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import { loginBodySchema } from './auth.schemas.js';
import { loginWithCredentials } from './auth.service.js';

export async function postLogin(req: Request, res: Response): Promise<void> {
  const parsed = loginBodySchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid login request body',
      details: parsed.error.issues,
    });
  }

  const result = await loginWithCredentials(parsed.data);
  res.status(200).json(result);
}

export function getMe(req: Request, res: Response): void {
  if (!req.user) {
    throw new AppError({
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }

  res.status(200).json({
    id: req.user.id,
    role: req.user.role,
    display_name: req.user.displayName,
  });
}
