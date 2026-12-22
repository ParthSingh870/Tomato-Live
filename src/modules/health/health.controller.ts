import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import type { HealthResponseBody, ServiceInfoResponseBody } from '../../shared/types/http.js';
import { checkReadiness, type ReadinessDependencies } from './readiness.service.js';

export function getServiceInfo(_req: Request, res: Response): void {
  const payload: ServiceInfoResponseBody = {
    service: 'tomato-live-api',
    version: '0.1.0',
    status: 'running',
    environment: env.NODE_ENV,
    docs: '/docs',
  };

  res.status(200).json(payload);
}

export function getHealth(_req: Request, res: Response): void {
  const payload: HealthResponseBody = {
    status: 'ok',
    service: 'tomato-live-api',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
  };

  res.status(200).json(payload);
}

export function createReadinessHandler(deps?: ReadinessDependencies) {
  return async function getReady(_req: Request, res: Response): Promise<void> {
    const payload = await checkReadiness(deps);
    const statusCode = payload.status === 'ready' ? 200 : 503;
    res.status(statusCode).json(payload);
  };
}
