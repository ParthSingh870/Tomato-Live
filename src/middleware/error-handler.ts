import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { env } from '../config/env.js';
import { logger as defaultLogger } from '../config/logger.js';
import { AppError } from '../shared/errors/app-error.js';
import type { ErrorResponseBody } from '../shared/types/http.js';

export interface ErrorHandlerOptions {
  isProduction?: boolean;
  logger?: Logger;
}

interface BodyParserError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
}

function isBodyParserError(err: unknown): err is BodyParserError {
  return err instanceof Error && ('type' in err || 'status' in err || 'statusCode' in err);
}

export function createErrorHandler(options: ErrorHandlerOptions = {}) {
  const isProduction = options.isProduction ?? env.NODE_ENV === 'production';
  const appLogger = options.logger ?? defaultLogger;

  return function errorHandlerMiddleware(
    err: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void {
    const requestId = req.requestId || 'unknown';

    if (err instanceof AppError) {
      const logLevel = err.statusCode >= 500 ? 'error' : 'warn';
      appLogger[logLevel](
        {
          request_id: requestId,
          code: err.code,
          status_code: err.statusCode,
          err: isProduction ? undefined : err,
        },
        err.message,
      );

      const body: ErrorResponseBody = {
        error: {
          code: err.code,
          message: err.message,
          request_id: requestId,
          ...(err.details !== undefined && !isProduction ? { details: err.details } : {}),
        },
      };

      if (err.headers) {
        for (const [headerName, headerValue] of Object.entries(err.headers)) {
          res.setHeader(headerName, headerValue);
        }
      }
      res.status(err.statusCode).json(body);
      return;
    }

    if (isBodyParserError(err)) {
      if (err.type === 'encoding.unsupported' || err.status === 415 || err.statusCode === 415) {
        appLogger.warn(
          { request_id: requestId, status_code: 415 },
          'Unsupported request content encoding',
        );
        const body: ErrorResponseBody = {
          error: {
            code: 'UNSUPPORTED_CONTENT_ENCODING',
            message: 'Unsupported Content-Encoding on request body',
            request_id: requestId,
          },
        };
        res.status(415).json(body);
        return;
      }

      if (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413) {
        appLogger.warn(
          { request_id: requestId, status_code: 413 },
          'Request payload exceeded size limit',
        );
        const body: ErrorResponseBody = {
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Request payload exceeds the maximum allowed size',
            request_id: requestId,
          },
        };
        res.status(413).json(body);
        return;
      }

      if (
        err.type === 'entity.parse.failed' ||
        (err instanceof SyntaxError && err.status === 400)
      ) {
        appLogger.warn({ request_id: requestId, status_code: 400 }, 'Malformed JSON request body');
        const body: ErrorResponseBody = {
          error: {
            code: 'INVALID_JSON',
            message: 'Malformed JSON request body',
            request_id: requestId,
          },
        };
        res.status(400).json(body);
        return;
      }
    }

    const message =
      !isProduction && err instanceof Error ? err.message : 'An unexpected error occurred';

    appLogger.error(
      {
        request_id: requestId,
        status_code: 500,
        err: err instanceof Error ? { name: err.name, message: err.message } : err,
      },
      'Unhandled internal server error',
    );

    const body: ErrorResponseBody = {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message,
        request_id: requestId,
      },
    };

    res.status(500).json(body);
  };
}
