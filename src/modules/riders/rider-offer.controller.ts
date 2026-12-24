import type { RequestHandler } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import { parseAcceptOfferBody, riderOfferParamsSchema } from './rider-offer.schemas.js';
import {
  riderOfferService as defaultRiderOfferService,
  type RiderOfferService,
} from './rider-offer.service.js';
import { riderIdParamSchema } from './rider.schemas.js';

export interface RiderOfferControllerOptions {
  riderOfferService?: RiderOfferService;
}

export function createGetRiderOffersHandler(
  options: RiderOfferControllerOptions = {},
): RequestHandler {
  const service = options.riderOfferService ?? defaultRiderOfferService;

  return async (req, res, next) => {
    try {
      const auth = req.user;
      if (!auth) {
        throw new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication is required',
        });
      }

      const parsedParams = riderIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid rider ID',
          details: parsedParams.error.issues,
        });
      }

      const riderId = parsedParams.data.id;
      if (auth.id.toLowerCase() !== riderId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Riders can only view their own offers',
        });
      }

      const result = await service.listPendingOffers(riderId);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}

export function createAcceptRiderOfferHandler(
  options: RiderOfferControllerOptions = {},
): RequestHandler {
  const service = options.riderOfferService ?? defaultRiderOfferService;

  return async (req, res, next) => {
    try {
      const auth = req.user;
      if (!auth) {
        throw new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication is required',
        });
      }

      const parsedParams = riderOfferParamsSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid rider or offer ID',
          details: parsedParams.error.issues,
        });
      }

      const { id: riderId, offerId } = parsedParams.data;
      if (auth.id.toLowerCase() !== riderId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Riders can only accept their own offers',
        });
      }

      parseAcceptOfferBody(req.body);

      const result = await service.acceptOffer(riderId, offerId);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}
