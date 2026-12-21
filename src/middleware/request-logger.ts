import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../config/logger.js';

export function createRequestLogger(appLogger: Logger = defaultLogger) {
  return function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction): void {
    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const logPayload = {
        request_id: req.requestId,
        method: req.method,
        path: req.originalUrl,
        status_code: res.statusCode,
        duration_ms: Number(durationMs.toFixed(2)),
        headers: {
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
          'x-api-key': req.headers['x-api-key'],
          'x-webhook-signature': req.headers['x-webhook-signature'],
          'user-agent': req.headers['user-agent'],
        },
      };

      if (res.statusCode >= 500) {
        appLogger.error(logPayload, 'HTTP request failed');
      } else if (res.statusCode >= 400) {
        appLogger.warn(logPayload, 'HTTP request completed with client error');
      } else {
        appLogger.info(logPayload, 'HTTP request completed');
      }
    });

    next();
  };
}
