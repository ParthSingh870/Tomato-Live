import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import { orderIdParamSchema } from '../orders/order.schemas.js';
import {
  trackingService as defaultTrackingService,
  type TrackingService,
} from './tracking.service.js';

export interface TrackingControllerOptions {
  trackingService?: TrackingService;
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

export function createTrackOrderHandler(options: TrackingControllerOptions = {}) {
  const service = options.trackingService ?? defaultTrackingService;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = orderIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid order id',
        });
      }

      const actor = getAuthenticatedActor(req);
      const lastEventIdHeader = req.headers['last-event-id'];
      const lastEventId =
        typeof lastEventIdHeader === 'string' && lastEventIdHeader.trim() !== ''
          ? lastEventIdHeader.trim()
          : undefined;

      await service.openStream({
        orderId: parsed.data.id,
        actor,
        jwtExpMs: actor.expMs ?? null,
        ...(lastEventId ? { lastEventId } : {}),
        req,
        res,
      });
    } catch (err) {
      if (!res.headersSent) {
        next(err);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
}
