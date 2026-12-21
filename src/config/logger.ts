import pino, { type DestinationStream, type Logger } from 'pino';
import { env, type LogLevel } from './env.js';

export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-webhook-signature"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  'headers["x-webhook-signature"]',
  'password',
  'token',
  'secret',
  'apiKey',
  '*.password',
  '*.token',
  '*.secret',
  '*.authorization',
  '*.cookie',
  '*.apiKey',
];

export interface CreateLoggerOptions {
  level?: LogLevel;
  service?: string;
  destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? (env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL);

  const pinoOptions: pino.LoggerOptions = {
    level,
    base: {
      service: options.service ?? 'tomato-live-api',
    },
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  if (options.destination) {
    return pino(pinoOptions, options.destination);
  }

  return pino(pinoOptions);
}

export const logger: Logger = createLogger();
