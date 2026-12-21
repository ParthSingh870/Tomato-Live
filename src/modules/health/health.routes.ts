import { Router } from 'express';
import { createReadinessHandler, getHealth, getServiceInfo } from './health.controller.js';
import type { ReadinessDependencies } from './readiness.service.js';

export function createHealthRouter(deps?: ReadinessDependencies): Router {
  const router = Router();

  router.get('/', getServiceInfo);
  router.get('/health', getHealth);
  router.get('/ready', createReadinessHandler(deps));

  return router;
}
