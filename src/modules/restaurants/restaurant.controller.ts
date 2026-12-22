import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import { restaurantIdParamSchema } from './restaurant.schemas.js';
import { restaurantService, type RestaurantService } from './restaurant.service.js';

export interface RestaurantControllerOptions {
  restaurantService?: RestaurantService;
}

export function createGetRestaurantMenuHandler(options: RestaurantControllerOptions = {}) {
  const service = options.restaurantService ?? restaurantService;

  return async function getRestaurantMenuHandler(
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

    const parsedParams = restaurantIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      next(
        new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid restaurant ID',
          details: parsedParams.error.issues,
        }),
      );
      return;
    }

    try {
      const result = await service.getMenu(parsedParams.data.id, req.user);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}
