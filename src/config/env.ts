import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

function intRangeField(fieldName: string, defaultValue: number, min: number, max: number) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return defaultValue;
      }
      const trimmed = val.trim();
      if (trimmed === '' || !/^\d+$/.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be a valid integer between ${String(min)} and ${String(max)}`,
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be between ${String(min)} and ${String(max)}`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function floatRangeField(
  fieldName: string,
  defaultValue: number,
  min: number,
  max: number,
  allowMin = false,
) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return defaultValue;
      }
      const trimmed = val.trim();
      if (trimmed === '') {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be a valid number`,
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      const validMin = allowMin ? parsed >= min : parsed > min;
      if (!Number.isFinite(parsed) || !validMin || parsed > max) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be between ${String(min)} and ${String(max)}`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function explicitBooleanField(fieldName: string, defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return defaultValue;
      }
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true') {
        return true;
      }
      if (normalized === 'false') {
        return false;
      }
      ctx.addIssue({
        code: 'custom',
        message: `${fieldName} must be explicitly "true" or "false"`,
      });
      return z.NEVER;
    });
}

function urlWithProtocols(fieldName: string, allowedProtocols: string[]) {
  return z
    .string({ error: `${fieldName} is required` })
    .trim()
    .min(1, `${fieldName} is required`)
    .refine(
      (val) => {
        try {
          const parsed = new URL(val);
          return allowedProtocols.includes(parsed.protocol) && parsed.hostname.length > 0;
        } catch {
          return false;
        }
      },
      {
        error: `${fieldName} must be a valid URL with protocol ${allowedProtocols.join(' or ')}`,
      },
    );
}

function optionalNonEmptyString(fieldName: string) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return undefined;
      }
      const trimmed = val.trim();
      if (trimmed.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} cannot be empty when provided`,
        });
        return z.NEVER;
      }
      return trimmed;
    });
}

const KNOWN_PLACEHOLDER_SECRET_RE =
  /replace_with|change_me|changeme|placeholder|example_secret|your_secret|dev_secret|local_secret|test_only_/i;

function isWeakOrPlaceholderSecret(secret: string): boolean {
  return KNOWN_PLACEHOLDER_SECRET_RE.test(secret) || /^(.)\1+$/.test(secret);
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: intRangeField('PORT', 3001, 1, 65535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  POSTGRES_USER: optionalNonEmptyString('POSTGRES_USER'),
  POSTGRES_PASSWORD: optionalNonEmptyString('POSTGRES_PASSWORD'),
  POSTGRES_DB: optionalNonEmptyString('POSTGRES_DB'),
  POSTGRES_HOST: z.string().trim().min(1, 'POSTGRES_HOST cannot be empty').default('127.0.0.1'),
  POSTGRES_PORT: intRangeField('POSTGRES_PORT', 5433, 1, 65535),
  DATABASE_URL: urlWithProtocols('DATABASE_URL', ['postgresql:', 'postgres:']),
  DATABASE_POOL_MAX: intRangeField('DATABASE_POOL_MAX', 10, 1, 50),

  REDIS_HOST: z.string().trim().min(1, 'REDIS_HOST cannot be empty').default('127.0.0.1'),
  REDIS_PORT: intRangeField('REDIS_PORT', 6380, 1, 65535),
  REDIS_PASSWORD: optionalNonEmptyString('REDIS_PASSWORD'),
  REDIS_URL: urlWithProtocols('REDIS_URL', ['redis:', 'rediss:']),

  JWT_SECRET: z
    .string({ error: 'JWT_SECRET is required' })
    .trim()
    .min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().trim().min(1, 'JWT_ISSUER cannot be empty').default('tomato-live'),
  JWT_AUDIENCE: z.string().trim().min(1, 'JWT_AUDIENCE cannot be empty').default('tomato-live-api'),
  JWT_EXPIRES_IN_SECONDS: intRangeField('JWT_EXPIRES_IN_SECONDS', 43_200, 60, 604_800),
  ENABLE_EVAL_ACTORS: explicitBooleanField('ENABLE_EVAL_ACTORS', false),

  EVAL_MAX_RIDERS: intRangeField('EVAL_MAX_RIDERS', 500, 1, 5000),
  EVAL_MAX_RESTAURANTS: intRangeField('EVAL_MAX_RESTAURANTS', 100, 1, 1000),
  EVAL_MAX_CUSTOMERS: intRangeField('EVAL_MAX_CUSTOMERS', 1000, 1, 10000),

  PAYMENT_WEBHOOK_SECRET: z
    .string({ error: 'PAYMENT_WEBHOOK_SECRET is required' })
    .trim()
    .min(1, 'PAYMENT_WEBHOOK_SECRET is required'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: intRangeField(
    'PAYMENT_WEBHOOK_TOLERANCE_SECONDS',
    300,
    1,
    86_400,
  ),
  PAYMENT_AMOUNT_UNIT: z.enum(['RUPEES', 'PAISE']).default('RUPEES'),

  RIDER_OFFLINE_AFTER_SECONDS: intRangeField('RIDER_OFFLINE_AFTER_SECONDS', 60, 5, 3600),
  RIDER_SEARCH_RADIUS_KM: z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return 5;
      }
      const parsed = Number(val.trim());
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
        ctx.addIssue({
          code: 'custom',
          message: 'RIDER_SEARCH_RADIUS_KM must be a positive number between 0 and 100',
        });
        return z.NEVER;
      }
      return parsed;
    }),
  RIDER_SEARCH_INITIAL_COUNT: intRangeField('RIDER_SEARCH_INITIAL_COUNT', 20, 1, 500),
  RIDER_SEARCH_MAX_SCAN_COUNT: intRangeField('RIDER_SEARCH_MAX_SCAN_COUNT', 10_000, 1, 100_000),
  RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS: intRangeField(
    'RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS',
    30,
    5,
    3600,
  ),
  RIDER_LOCATION_CLEANUP_BATCH_SIZE: intRangeField(
    'RIDER_LOCATION_CLEANUP_BATCH_SIZE',
    500,
    1,
    5000,
  ),
  REDIS_KEY_PREFIX: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,40}$/, 'REDIS_KEY_PREFIX must be 1-40 alphanumeric/_/- characters')
    .default('tomato-live'),

  DISPATCH_WORKER_CONCURRENCY: intRangeField('DISPATCH_WORKER_CONCURRENCY', 5, 1, 100),
  DISPATCH_RECONCILE_INTERVAL_MS: intRangeField(
    'DISPATCH_RECONCILE_INTERVAL_MS',
    1_000,
    100,
    60_000,
  ),
  DISPATCH_RECONCILE_BATCH_SIZE: intRangeField('DISPATCH_RECONCILE_BATCH_SIZE', 500, 1, 2_000),
  DISPATCH_JOB_ATTEMPTS: intRangeField('DISPATCH_JOB_ATTEMPTS', 3, 1, 10),
  DISPATCH_JOB_BACKOFF_MS: intRangeField('DISPATCH_JOB_BACKOFF_MS', 500, 50, 30_000),
  DISPATCH_OFFER_TTL_MS: intRangeField('DISPATCH_OFFER_TTL_MS', 30_000, 1_000, 300_000),
  DISPATCH_CANDIDATE_LIMIT: intRangeField('DISPATCH_CANDIDATE_LIMIT', 5, 1, 50),
  DISPATCH_NO_RIDER_RETRY_MS: intRangeField('DISPATCH_NO_RIDER_RETRY_MS', 2_000, 100, 60_000),
  DISPATCH_CONTENTION_RETRY_MS: intRangeField('DISPATCH_CONTENTION_RETRY_MS', 500, 50, 30_000),
  DISPATCH_LOCATION_FAILURE_RETRY_MS: intRangeField(
    'DISPATCH_LOCATION_FAILURE_RETRY_MS',
    5_000,
    100,
    60_000,
  ),

  ETA_ROAD_FACTOR: floatRangeField('ETA_ROAD_FACTOR', 1.3, 0.5, 5),
  ETA_DEFAULT_SPEED_KMH: floatRangeField('ETA_DEFAULT_SPEED_KMH', 18, 1, 120),
  ETA_MIN_SPEED_KMH: floatRangeField('ETA_MIN_SPEED_KMH', 8, 1, 120, true),
  ETA_MAX_SPEED_KMH: floatRangeField('ETA_MAX_SPEED_KMH', 40, 1, 120, true),
  ETA_SPEED_EWMA_ALPHA: floatRangeField('ETA_SPEED_EWMA_ALPHA', 0.3, 0, 1),
  ETA_DEFAULT_ASSIGNMENT_WAIT_SECONDS: intRangeField(
    'ETA_DEFAULT_ASSIGNMENT_WAIT_SECONDS',
    120,
    0,
    3_600,
  ),

  LLM_PROVIDER: z.enum(['gemini', 'disabled']).default('gemini'),
  GEMINI_API_KEY: z
    .string()
    .optional()
    .transform((val) => {
      const trimmed = val?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : undefined;
    }),
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.1-flash-lite'),
  AI_SUPPORT_TIMEOUT_MS: intRangeField('AI_SUPPORT_TIMEOUT_MS', 12_000, 1_000, 30_000),
  AI_SUPPORT_RATE_LIMIT_MAX: intRangeField('AI_SUPPORT_RATE_LIMIT_MAX', 20, 1, 1000),
  AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS: intRangeField(
    'AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS',
    60,
    1,
    3600,
  ),
});

export type Env = z.infer<typeof envSchema>;
export type LogLevel = Env['LOG_LEVEL'];

export function parseEnv(rawEnv: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse({
    NODE_ENV: rawEnv['NODE_ENV'],
    PORT: rawEnv['PORT'],
    LOG_LEVEL: rawEnv['LOG_LEVEL'],
    POSTGRES_USER: rawEnv['POSTGRES_USER'],
    POSTGRES_PASSWORD: rawEnv['POSTGRES_PASSWORD'],
    POSTGRES_DB: rawEnv['POSTGRES_DB'],
    POSTGRES_HOST: rawEnv['POSTGRES_HOST'],
    POSTGRES_PORT: rawEnv['POSTGRES_PORT'],
    DATABASE_URL: rawEnv['DATABASE_URL'],
    DATABASE_POOL_MAX: rawEnv['DATABASE_POOL_MAX'],
    REDIS_HOST: rawEnv['REDIS_HOST'],
    REDIS_PORT: rawEnv['REDIS_PORT'],
    REDIS_PASSWORD: rawEnv['REDIS_PASSWORD'],
    REDIS_URL: rawEnv['REDIS_URL'],
    JWT_SECRET: rawEnv['JWT_SECRET'],
    JWT_ISSUER: rawEnv['JWT_ISSUER'],
    JWT_AUDIENCE: rawEnv['JWT_AUDIENCE'],
    JWT_EXPIRES_IN_SECONDS: rawEnv['JWT_EXPIRES_IN_SECONDS'],
    ENABLE_EVAL_ACTORS: rawEnv['ENABLE_EVAL_ACTORS'],
    EVAL_MAX_RIDERS: rawEnv['EVAL_MAX_RIDERS'],
    EVAL_MAX_RESTAURANTS: rawEnv['EVAL_MAX_RESTAURANTS'],
    EVAL_MAX_CUSTOMERS: rawEnv['EVAL_MAX_CUSTOMERS'],
    PAYMENT_WEBHOOK_SECRET: rawEnv['PAYMENT_WEBHOOK_SECRET'],
    PAYMENT_WEBHOOK_TOLERANCE_SECONDS: rawEnv['PAYMENT_WEBHOOK_TOLERANCE_SECONDS'],
    PAYMENT_AMOUNT_UNIT: rawEnv['PAYMENT_AMOUNT_UNIT'],
    RIDER_OFFLINE_AFTER_SECONDS: rawEnv['RIDER_OFFLINE_AFTER_SECONDS'],
    RIDER_SEARCH_RADIUS_KM: rawEnv['RIDER_SEARCH_RADIUS_KM'],
    RIDER_SEARCH_INITIAL_COUNT: rawEnv['RIDER_SEARCH_INITIAL_COUNT'],
    RIDER_SEARCH_MAX_SCAN_COUNT: rawEnv['RIDER_SEARCH_MAX_SCAN_COUNT'],
    RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS: rawEnv['RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS'],
    RIDER_LOCATION_CLEANUP_BATCH_SIZE: rawEnv['RIDER_LOCATION_CLEANUP_BATCH_SIZE'],
    REDIS_KEY_PREFIX: rawEnv['REDIS_KEY_PREFIX'],
    DISPATCH_WORKER_CONCURRENCY: rawEnv['DISPATCH_WORKER_CONCURRENCY'],
    DISPATCH_RECONCILE_INTERVAL_MS: rawEnv['DISPATCH_RECONCILE_INTERVAL_MS'],
    DISPATCH_RECONCILE_BATCH_SIZE: rawEnv['DISPATCH_RECONCILE_BATCH_SIZE'],
    DISPATCH_JOB_ATTEMPTS: rawEnv['DISPATCH_JOB_ATTEMPTS'],
    DISPATCH_JOB_BACKOFF_MS: rawEnv['DISPATCH_JOB_BACKOFF_MS'],
    DISPATCH_OFFER_TTL_MS: rawEnv['DISPATCH_OFFER_TTL_MS'],
    DISPATCH_CANDIDATE_LIMIT: rawEnv['DISPATCH_CANDIDATE_LIMIT'],
    DISPATCH_NO_RIDER_RETRY_MS: rawEnv['DISPATCH_NO_RIDER_RETRY_MS'],
    DISPATCH_CONTENTION_RETRY_MS: rawEnv['DISPATCH_CONTENTION_RETRY_MS'],
    DISPATCH_LOCATION_FAILURE_RETRY_MS: rawEnv['DISPATCH_LOCATION_FAILURE_RETRY_MS'],
    ETA_ROAD_FACTOR: rawEnv['ETA_ROAD_FACTOR'],
    ETA_DEFAULT_SPEED_KMH: rawEnv['ETA_DEFAULT_SPEED_KMH'],
    ETA_MIN_SPEED_KMH: rawEnv['ETA_MIN_SPEED_KMH'],
    ETA_MAX_SPEED_KMH: rawEnv['ETA_MAX_SPEED_KMH'],
    ETA_SPEED_EWMA_ALPHA: rawEnv['ETA_SPEED_EWMA_ALPHA'],
    ETA_DEFAULT_ASSIGNMENT_WAIT_SECONDS: rawEnv['ETA_DEFAULT_ASSIGNMENT_WAIT_SECONDS'],
    LLM_PROVIDER: rawEnv['LLM_PROVIDER'],
    GEMINI_API_KEY: rawEnv['GEMINI_API_KEY'],
    GEMINI_MODEL: rawEnv['GEMINI_MODEL'],
    AI_SUPPORT_TIMEOUT_MS: rawEnv['AI_SUPPORT_TIMEOUT_MS'],
    AI_SUPPORT_RATE_LIMIT_MAX: rawEnv['AI_SUPPORT_RATE_LIMIT_MAX'],
    AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS: rawEnv['AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS'],
  });

  if (!result.success) {
    const formattedIssues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formattedIssues}`);
  }

  if (result.data.ETA_MIN_SPEED_KMH > result.data.ETA_MAX_SPEED_KMH) {
    throw new Error(
      'Invalid environment configuration: ETA_MIN_SPEED_KMH cannot exceed ETA_MAX_SPEED_KMH',
    );
  }

  if (result.data.NODE_ENV === 'production') {
    if (isWeakOrPlaceholderSecret(result.data.JWT_SECRET)) {
      throw new Error(
        'Invalid environment configuration: JWT_SECRET must not use a placeholder or repeated-character secret in production',
      );
    }
    if (isWeakOrPlaceholderSecret(result.data.PAYMENT_WEBHOOK_SECRET)) {
      throw new Error(
        'Invalid environment configuration: PAYMENT_WEBHOOK_SECRET must not use a placeholder or repeated-character secret in production',
      );
    }
  }

  return result.data;
}

export function loadDotEnvIfPresent(envFilePath: string = resolve(process.cwd(), '.env')): void {
  if (process.env['NODE_ENV'] !== 'test' && existsSync(envFilePath)) {
    process.loadEnvFile(envFilePath);
  }
}

loadDotEnvIfPresent();

export const env: Env = parseEnv(process.env);
