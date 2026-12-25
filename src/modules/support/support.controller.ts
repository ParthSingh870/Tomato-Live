import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import { adminDelaysQuerySchema, supportAskRequestSchema } from './support.schemas.js';
import { supportService as defaultSupportService, type SupportService } from './support.service.js';

export interface SupportControllerOptions {
  supportService?: SupportService;
}

function getAuthenticatedActor(req: Request): AuthenticatedPrincipal {
  if (!req.user) {
    throw new AppError({
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }
  return req.user;
}

export function createAskSupportHandler(options: SupportControllerOptions = {}) {
  const service = options.supportService ?? defaultSupportService;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const actor = getAuthenticatedActor(req);
      const parsed = supportAskRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Invalid support request payload',
          details: parsed.error.issues,
        });
      }
      const result = await service.askSupport({
        orderId: parsed.data.order_id,
        question: parsed.data.question,
        actor,
        requestId: req.requestId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}

export function createAdminDelaysHandler(options: SupportControllerOptions = {}) {
  const service = options.supportService ?? defaultSupportService;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = adminDelaysQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Invalid pagination query',
          details: parsed.error.issues,
        });
      }
      const result = await service.getAdminDelays({
        page: parsed.data.page,
        pageSize: parsed.data.page_size,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}
