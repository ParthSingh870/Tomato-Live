import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

function portField(fieldName: string, defaultPort: number) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return defaultPort;
      }
      const trimmed = val.trim();
      if (trimmed === '' || !/^\d+$/.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be a valid integer between 1 and 65535`,
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be between 1 and 65535`,
        });
        return z.NEVER;
      }
      return parsed;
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

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: portField('PORT', 3001),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  POSTGRES_USER: z
    .string({ error: 'POSTGRES_USER is required' })
    .trim()
    .min(1, 'POSTGRES_USER is required'),
  POSTGRES_PASSWORD: z
    .string({ error: 'POSTGRES_PASSWORD is required' })
    .trim()
    .min(1, 'POSTGRES_PASSWORD is required'),
  POSTGRES_DB: z
    .string({ error: 'POSTGRES_DB is required' })
    .trim()
    .min(1, 'POSTGRES_DB is required'),
  POSTGRES_HOST: z.string().trim().min(1, 'POSTGRES_HOST cannot be empty').default('127.0.0.1'),
  POSTGRES_PORT: portField('POSTGRES_PORT', 5433),
  DATABASE_URL: urlWithProtocols('DATABASE_URL', ['postgresql:', 'postgres:']),

  REDIS_HOST: z.string().trim().min(1, 'REDIS_HOST cannot be empty').default('127.0.0.1'),
  REDIS_PORT: portField('REDIS_PORT', 6380),
  REDIS_PASSWORD: z
    .string({ error: 'REDIS_PASSWORD is required' })
    .trim()
    .min(1, 'REDIS_PASSWORD is required'),
  REDIS_URL: urlWithProtocols('REDIS_URL', ['redis:', 'rediss:']),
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
    REDIS_HOST: rawEnv['REDIS_HOST'],
    REDIS_PORT: rawEnv['REDIS_PORT'],
    REDIS_PASSWORD: rawEnv['REDIS_PASSWORD'],
    REDIS_URL: rawEnv['REDIS_URL'],
  });

  if (!result.success) {
    const formattedIssues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formattedIssues}`);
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
