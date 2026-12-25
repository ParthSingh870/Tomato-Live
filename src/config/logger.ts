import pino, { type DestinationStream, type Logger } from 'pino';
import { env, type LogLevel } from './env.js';

export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-webhook-signature"]',
  'req.headers["x-signature"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  'headers["x-webhook-signature"]',
  'headers["x-signature"]',
  'password',
  'passwordHash',
  'token',
  'jwt',
  'secret',
  'jwtSecret',
  'signingSecret',
  'apiKey',
  'databaseUrl',
  'connectionString',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'JWT_SECRET',
  'GEMINI_API_KEY',
  'PAYMENT_WEBHOOK_SECRET',
  'webhookSecret',
  'signature',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.jwt',
  '*.secret',
  '*.jwtSecret',
  '*.signingSecret',
  '*.webhookSecret',
  '*.signature',
  '*.authorization',
  '*.cookie',
  '*.apiKey',
  '*.databaseUrl',
  '*.connectionString',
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
