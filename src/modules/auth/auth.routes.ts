import { Router } from 'express';
import {
  createAuthenticateMiddleware,
  type AuthenticateOptions,
} from '../../middleware/authenticate.js';
import { getMe, postLogin } from './auth.controller.js';

export function createAuthRouter(authOptions?: AuthenticateOptions): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(authOptions);

  router.post('/login', postLogin);
  router.get('/me', authenticate, getMe);

  return router;
}
