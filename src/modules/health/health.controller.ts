import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import type { HealthResponseBody, ServiceInfoResponseBody } from '../../shared/types/http.js';

export function getServiceInfo(_req: Request, res: Response): void {
  const payload: ServiceInfoResponseBody = {
    service: 'tomato-live-api',
    version: '0.1.0',
    status: 'running',
    environment: env.NODE_ENV,
    docs: null,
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
