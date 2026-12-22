import { Router } from 'express';
import {
  createAuthenticateMiddleware,
  type AuthenticateOptions,
} from '../../middleware/authenticate.js';
import { requireRoles } from '../../middleware/authorize.js';
import {
  createGetRestaurantMenuHandler,
  type RestaurantControllerOptions,
} from './restaurant.controller.js';

export interface RestaurantRouterOptions extends RestaurantControllerOptions {
  authOptions?: AuthenticateOptions;
}

export function createRestaurantRouter(options: RestaurantRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(options.authOptions);

  router.get(
    '/:id/menu',
    authenticate,
    requireRoles('CUSTOMER', 'RESTAURANT', 'ADMIN'),
    createGetRestaurantMenuHandler(options),
  );

  return router;
}
