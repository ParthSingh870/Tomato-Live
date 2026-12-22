import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import {
  riderLocationService as defaultService,
  type RiderLocationService,
} from './rider-location.service.js';
import { parseRiderLocationBody, riderIdParamSchema } from './rider.schemas.js';

export interface RiderControllerOptions {
  riderLocationService?: RiderLocationService;
}

export function createPostRiderLocationHandler(options: RiderControllerOptions = {}) {
  const service = options.riderLocationService ?? defaultService;

  return async function postRiderLocationHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    const parsedParams = riderIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      next(
        new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid rider ID',
          details: parsedParams.error.issues,
        }),
      );
      return;
    }

    try {
      const coords = parseRiderLocationBody(req.body);
      const result = await service.updateRiderLocation({
        riderId: parsedParams.data.id,
        actor: req.user,
        lat: coords.lat,
        lng: coords.lng,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}
