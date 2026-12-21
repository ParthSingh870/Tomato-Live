import type { Request, Response } from 'express';
import type { ErrorResponseBody } from '../shared/types/http.js';

export function notFoundMiddleware(req: Request, res: Response): void {
  const body: ErrorResponseBody = {
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
      request_id: req.requestId,
    },
  };

  res.status(404).json(body);
}
