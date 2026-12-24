import { Router } from 'express';
import {
  createAuthenticateMiddleware,
  type AuthenticateOptions,
} from '../../middleware/authenticate.js';
import { requireRoles } from '../../middleware/authorize.js';
import {
  createTrackOrderHandler,
  type TrackingControllerOptions,
} from '../tracking/tracking.controller.js';
import {
  createGetOrderHandler,
  createPostOrderHandler,
  createPostOrderStatusHandler,
  type OrderControllerOptions,
} from './order.controller.js';

export interface OrderRouterOptions extends OrderControllerOptions, TrackingControllerOptions {
  authOptions?: AuthenticateOptions;
}

export function createOrderRouter(options: OrderRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(options.authOptions);

  router.post('/', authenticate, requireRoles('CUSTOMER'), createPostOrderHandler(options));
  router.get(
    '/:id/track',
    authenticate,
    requireRoles('CUSTOMER', 'ADMIN'),
    createTrackOrderHandler(options),
  );
  router.get(
    '/:id',
    authenticate,
    requireRoles('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'),
    createGetOrderHandler(options),
  );
  router.post(
    '/:id/status',
    authenticate,
    requireRoles('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'),
    createPostOrderStatusHandler(options),
  );

  return router;
}
