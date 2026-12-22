import { Router } from 'express';
import {
  createAuthenticateMiddleware,
  type AuthenticateOptions,
} from '../../middleware/authenticate.js';
import { requireRoles } from '../../middleware/authorize.js';
import { createPostRiderLocationHandler, type RiderControllerOptions } from './rider.controller.js';

export interface RiderRouterOptions extends RiderControllerOptions {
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

  return router;
}
