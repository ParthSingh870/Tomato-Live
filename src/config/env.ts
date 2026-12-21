import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return 3001;
      }
      const trimmed = val.trim();
      if (trimmed === '' || !/^\d+$/.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: 'PORT must be a valid integer between 1 and 65535',
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        ctx.addIssue({
          code: 'custom',
          message: 'PORT must be between 1 and 65535',
        });
        return z.NEVER;
      }
      return parsed;
    }),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof envSchema>;
export type LogLevel = Env['LOG_LEVEL'];

export function parseEnv(rawEnv: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse({
    NODE_ENV: rawEnv['NODE_ENV'],
    PORT: rawEnv['PORT'],
    LOG_LEVEL: rawEnv['LOG_LEVEL'],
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
