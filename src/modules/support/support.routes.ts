import { Router } from 'express';
import {
  createAuthenticateMiddleware,
  type AuthenticateOptions,
} from '../../middleware/authenticate.js';
import { requireRoles } from '../../middleware/authorize.js';
import {
  createAdminDelaysHandler,
  createAskSupportHandler,
  type SupportControllerOptions,
} from './support.controller.js';

export interface SupportRouterOptions extends SupportControllerOptions {
  authOptions?: AuthenticateOptions;
}

export function createSupportRouter(options: SupportRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(options.authOptions);
  const askHandler = createAskSupportHandler(options);

  router.post('/ask', authenticate, askHandler);

  return router;
}

export function createAdminRouter(options: SupportRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(options.authOptions);
  const delaysHandler = createAdminDelaysHandler(options);

  router.get('/delays', authenticate, requireRoles('ADMIN'), delaysHandler);

  return router;
}
