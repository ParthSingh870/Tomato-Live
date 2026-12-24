import { Router } from 'express';
import {
  createAuthenticateMiddleware,
  type AuthenticateOptions,
} from '../../middleware/authenticate.js';
import { requireRoles } from '../../middleware/authorize.js';
import {
  createAcceptRiderOfferHandler,
  createGetRiderOffersHandler,
  type RiderOfferControllerOptions,
} from './rider-offer.controller.js';
import { createPostRiderLocationHandler, type RiderControllerOptions } from './rider.controller.js';

export interface RiderRouterOptions extends RiderControllerOptions, RiderOfferControllerOptions {
  authOptions?: AuthenticateOptions;
}

export function createRiderRouter(options: RiderRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(options.authOptions);

  router.post(
    '/:id/location',
    authenticate,
    requireRoles('RIDER'),
    createPostRiderLocationHandler(options),
  );

  router.get(
    '/:id/offers',
    authenticate,
    requireRoles('RIDER'),
    createGetRiderOffersHandler(options),
  );

  router.post(
    '/:id/offers/:offerId/accept',
    authenticate,
    requireRoles('RIDER'),
    createAcceptRiderOfferHandler(options),
  );

  return router;
}
