import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDotEnvIfPresent, parseEnv } from '../../src/config/env.js';

const validBaseEnv = {
  POSTGRES_USER: 'tomato_user',
  POSTGRES_PASSWORD: 'local_pg_password',
  POSTGRES_DB: 'tomato_live',
  DATABASE_URL: 'postgresql://tomato_user:local_pg_password@127.0.0.1:5433/tomato_live',
  REDIS_PASSWORD: 'local_redis_password',
  REDIS_URL: 'redis://:local_redis_password@127.0.0.1:6380',
  JWT_SECRET: '0123456789abcdef0123456789abcdef_prod_safe_secret',
  PAYMENT_WEBHOOK_SECRET: 'whsec_live_9876543210fedcba9876543210',
};

describe('parseEnv', () => {
  it('applies default environment values when optional variables are omitted', () => {
    const parsed = parseEnv(validBaseEnv);

    expect(parsed).toEqual({
      ...validBaseEnv,
      NODE_ENV: 'development',
      PORT: 3001,
      LOG_LEVEL: 'info',
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: 5433,
      DATABASE_POOL_MAX: 10,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: 6380,
      JWT_ISSUER: 'tomato-live',
      JWT_AUDIENCE: 'tomato-live-api',
      JWT_EXPIRES_IN_SECONDS: 43_200,
      ENABLE_EVAL_ACTORS: false,
      EVAL_MAX_RIDERS: 500,
      EVAL_MAX_RESTAURANTS: 100,
      EVAL_MAX_CUSTOMERS: 1000,
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: 300,
      PAYMENT_AMOUNT_UNIT: 'RUPEES',
      RIDER_OFFLINE_AFTER_SECONDS: 60,
      RIDER_SEARCH_RADIUS_KM: 5,
      RIDER_SEARCH_INITIAL_COUNT: 20,
      RIDER_SEARCH_MAX_SCAN_COUNT: 10_000,
      RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS: 30,
      RIDER_LOCATION_CLEANUP_BATCH_SIZE: 500,
      REDIS_KEY_PREFIX: 'tomato-live',
      DISPATCH_WORKER_CONCURRENCY: 5,
      DISPATCH_RECONCILE_INTERVAL_MS: 1_000,
      DISPATCH_RECONCILE_BATCH_SIZE: 500,
      DISPATCH_JOB_ATTEMPTS: 3,
      DISPATCH_JOB_BACKOFF_MS: 500,
      DISPATCH_OFFER_TTL_MS: 30_000,
      DISPATCH_CANDIDATE_LIMIT: 5,
      DISPATCH_NO_RIDER_RETRY_MS: 2_000,
      DISPATCH_CONTENTION_RETRY_MS: 500,
      DISPATCH_LOCATION_FAILURE_RETRY_MS: 5_000,
      ETA_ROAD_FACTOR: 1.3,
      ETA_DEFAULT_SPEED_KMH: 18,
      ETA_MIN_SPEED_KMH: 8,
      ETA_MAX_SPEED_KMH: 40,
      ETA_SPEED_EWMA_ALPHA: 0.3,
      ETA_DEFAULT_ASSIGNMENT_WAIT_SECONDS: 120,
      LLM_PROVIDER: 'gemini',
      GEMINI_API_KEY: undefined,
      GEMINI_MODEL: 'gemini-3.1-flash-lite',
      AI_SUPPORT_TIMEOUT_MS: 12_000,
      AI_SUPPORT_RATE_LIMIT_MAX: 20,
      AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS: 60,
    });
  });

  it('validates dispatch worker, reconciliation, and job retry bounds', () => {
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_WORKER_CONCURRENCY: '0' })).toThrow(
      /DISPATCH_WORKER_CONCURRENCY/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_WORKER_CONCURRENCY: '-1' })).toThrow(
      /DISPATCH_WORKER_CONCURRENCY/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_WORKER_CONCURRENCY: '2.5' })).toThrow(
      /DISPATCH_WORKER_CONCURRENCY/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_WORKER_CONCURRENCY: '101' })).toThrow(
      /DISPATCH_WORKER_CONCURRENCY/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_RECONCILE_INTERVAL_MS: '10' })).toThrow(
      /DISPATCH_RECONCILE_INTERVAL_MS/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_RECONCILE_BATCH_SIZE: '5000' })).toThrow(
      /DISPATCH_RECONCILE_BATCH_SIZE/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_JOB_ATTEMPTS: '0' })).toThrow(
      /DISPATCH_JOB_ATTEMPTS/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DISPATCH_JOB_BACKOFF_MS: 'abc' })).toThrow(
      /DISPATCH_JOB_BACKOFF_MS/,
    );
    expect(parseEnv({ ...validBaseEnv, DATABASE_POOL_MAX: '20' }).DATABASE_POOL_MAX).toBe(20);
    expect(() => parseEnv({ ...validBaseEnv, DATABASE_POOL_MAX: '0' })).toThrow(
      /DATABASE_POOL_MAX/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DATABASE_POOL_MAX: '51' })).toThrow(
      /DATABASE_POOL_MAX/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DATABASE_POOL_MAX: '-1' })).toThrow(
      /DATABASE_POOL_MAX/,
    );
    expect(() => parseEnv({ ...validBaseEnv, DATABASE_POOL_MAX: '2.5' })).toThrow(
      /DATABASE_POOL_MAX/,
    );
    expect(() => parseEnv({ ...validBaseEnv, ETA_ROAD_FACTOR: '0' })).toThrow(/ETA_ROAD_FACTOR/);
    expect(() => parseEnv({ ...validBaseEnv, ETA_SPEED_EWMA_ALPHA: '1.5' })).toThrow(
      /ETA_SPEED_EWMA_ALPHA/,
    );
    expect(() =>
      parseEnv({ ...validBaseEnv, ETA_MIN_SPEED_KMH: '50', ETA_MAX_SPEED_KMH: '30' }),
    ).toThrow(/ETA_MIN_SPEED_KMH/);
  });

  it('validates rider location and Redis key prefix configuration', () => {
    expect(
      parseEnv({
        ...validBaseEnv,
        RIDER_OFFLINE_AFTER_SECONDS: '60',
        REDIS_KEY_PREFIX: 'custom_pfx',
      }).REDIS_KEY_PREFIX,
    ).toBe('custom_pfx');
    expect(() => parseEnv({ ...validBaseEnv, RIDER_OFFLINE_AFTER_SECONDS: '1' })).toThrow(
      /RIDER_OFFLINE_AFTER_SECONDS/,
    );
    expect(() => parseEnv({ ...validBaseEnv, RIDER_SEARCH_RADIUS_KM: '0' })).toThrow(
      /RIDER_SEARCH_RADIUS_KM/,
    );
    expect(() => parseEnv({ ...validBaseEnv, REDIS_KEY_PREFIX: 'bad prefix!' })).toThrow(
      /REDIS_KEY_PREFIX/,
    );
  });

  it('validates PAYMENT_WEBHOOK_SECRET, tolerance seconds, and PAYMENT_AMOUNT_UNIT', () => {
    const { PAYMENT_WEBHOOK_SECRET: _omitted, ...missingSecret } = validBaseEnv;
    expect(() => parseEnv(missingSecret)).toThrow(/PAYMENT_WEBHOOK_SECRET/);
    expect(() => parseEnv({ ...validBaseEnv, PAYMENT_WEBHOOK_SECRET: '   ' })).toThrow(
      /PAYMENT_WEBHOOK_SECRET/,
    );
    expect(
      parseEnv({ ...validBaseEnv, PAYMENT_WEBHOOK_SECRET: 'whsec_test_19chars_' })
        .PAYMENT_WEBHOOK_SECRET,
    ).toBe('whsec_test_19chars_');
    expect(() => parseEnv({ ...validBaseEnv, PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '0' })).toThrow(
      /PAYMENT_WEBHOOK_TOLERANCE_SECONDS/,
    );
    expect(parseEnv({ ...validBaseEnv, PAYMENT_AMOUNT_UNIT: 'PAISE' }).PAYMENT_AMOUNT_UNIT).toBe(
      'PAISE',
    );
    expect(() => parseEnv({ ...validBaseEnv, PAYMENT_AMOUNT_UNIT: 'USD' })).toThrow();
  });

  it('validates JWT_SECRET and explicit boolean parsing for ENABLE_EVAL_ACTORS', () => {
    expect(() => parseEnv({ ...validBaseEnv, JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET/);
    expect(parseEnv({ ...validBaseEnv, ENABLE_EVAL_ACTORS: 'true' }).ENABLE_EVAL_ACTORS).toBe(true);
    expect(parseEnv({ ...validBaseEnv, ENABLE_EVAL_ACTORS: 'false' }).ENABLE_EVAL_ACTORS).toBe(
      false,
    );
    expect(() => parseEnv({ ...validBaseEnv, ENABLE_EVAL_ACTORS: 'yes' })).toThrow(
      /ENABLE_EVAL_ACTORS/,
    );
  });

  it('accepts valid explicit environment variables', () => {
    const parsed = parseEnv({
      ...validBaseEnv,
      NODE_ENV: 'production',
      PORT: '8080',
      LOG_LEVEL: 'warn',
      POSTGRES_HOST: 'db.internal',
      POSTGRES_PORT: '5434',
      REDIS_HOST: 'redis.internal',
      REDIS_PORT: '6381',
      REDIS_URL: 'rediss://:local_redis_password@redis.internal:6381',
    });

    expect(parsed.NODE_ENV).toBe('production');
    expect(parsed.PORT).toBe(8080);
    expect(parsed.LOG_LEVEL).toBe('warn');
    expect(parsed.POSTGRES_PORT).toBe(5434);
    expect(parsed.REDIS_PORT).toBe(6381);
  });

  it('rejects invalid NODE_ENV and LOG_LEVEL values', () => {
    expect(() => parseEnv({ ...validBaseEnv, NODE_ENV: 'staging' })).toThrow(
      /Invalid environment configuration/,
    );
    expect(() => parseEnv({ ...validBaseEnv, LOG_LEVEL: 'verbose' })).toThrow(
      /Invalid environment configuration/,
    );
  });

  it.each(['', 'abc', '0', '-1', '65536', '3001.5'])(
    'rejects invalid PORT, POSTGRES_PORT, and REDIS_PORT value: %s',
    (invalidPort) => {
      expect(() => parseEnv({ ...validBaseEnv, PORT: invalidPort })).toThrow(
        /Invalid environment configuration/,
      );
      expect(() => parseEnv({ ...validBaseEnv, POSTGRES_PORT: invalidPort })).toThrow(
        /Invalid environment configuration/,
      );
      expect(() => parseEnv({ ...validBaseEnv, REDIS_PORT: invalidPort })).toThrow(
        /Invalid environment configuration/,
      );
    },
  );

  it('rejects invalid DATABASE_URL and REDIS_URL values', () => {
    expect(() =>
      parseEnv({ ...validBaseEnv, DATABASE_URL: 'http://localhost:5433/tomato_live' }),
    ).toThrow(/DATABASE_URL/);
    expect(() => parseEnv({ ...validBaseEnv, DATABASE_URL: 'not-a-url' })).toThrow(/DATABASE_URL/);
    expect(() => parseEnv({ ...validBaseEnv, REDIS_URL: 'https://localhost:6380' })).toThrow(
      /REDIS_URL/,
    );
    expect(() => parseEnv({ ...validBaseEnv, REDIS_URL: 'not-a-url' })).toThrow(/REDIS_URL/);
  });

  it('rejects empty required credentials', () => {
    expect(() => parseEnv({ ...validBaseEnv, POSTGRES_USER: '' })).toThrow(/POSTGRES_USER/);
    expect(() => parseEnv({ ...validBaseEnv, POSTGRES_PASSWORD: '   ' })).toThrow(
      /POSTGRES_PASSWORD/,
    );
    expect(() => parseEnv({ ...validBaseEnv, POSTGRES_DB: '' })).toThrow(/POSTGRES_DB/);
    expect(() => parseEnv({ ...validBaseEnv, REDIS_PASSWORD: '' })).toThrow(/REDIS_PASSWORD/);
  });

  it('supports cloud URL-only config with encoded credentials and rejects placeholder production secrets', () => {
    const cloudEnv = parseEnv({
      NODE_ENV: 'production',
      PORT: '8080',
      DATABASE_URL:
        'postgresql://railway_user:p%40ss%3Aword%2F123@postgres.railway.internal:5432/railway?sslmode=require',
      REDIS_URL: 'rediss://default:r%40dis%23pass@redis.railway.internal:6379',
      JWT_SECRET: 'prod_jwt_signing_key_9f8e7d6c5b4a3210fedcba9876543210',
      PAYMENT_WEBHOOK_SECRET: 'prod_webhook_hmac_key_1234567890abcdef',
    });

    expect(cloudEnv.NODE_ENV).toBe('production');
    expect(cloudEnv.PORT).toBe(8080);
    expect(cloudEnv.POSTGRES_USER).toBeUndefined();
    expect(cloudEnv.REDIS_PASSWORD).toBeUndefined();
    expect(cloudEnv.ENABLE_EVAL_ACTORS).toBe(false);

    expect(() =>
      parseEnv({
        ...validBaseEnv,
        NODE_ENV: 'production',
        JWT_SECRET: 'replace_with_a_32_character_random_secret_value',
      }),
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      parseEnv({
        ...validBaseEnv,
        NODE_ENV: 'production',
        PAYMENT_WEBHOOK_SECRET: 'change_me_webhook_secret',
      }),
    ).toThrow(/PAYMENT_WEBHOOK_SECRET/);

    expect(() =>
      parseEnv({
        ...validBaseEnv,
        NODE_ENV: 'production',
        JWT_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toThrow(/JWT_SECRET/);
  });

  it('preserves existing process.env precedence when loading .env file', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tomato-env-test-'));
    const tempEnvPath = join(tempDir, '.env');
    writeFileSync(tempEnvPath, 'PORT=4999\nTOMATO_TEST_LOADED_FROM_FILE=yes\n', 'utf8');

    const prevNodeEnv = process.env['NODE_ENV'];
    const prevPort = process.env['PORT'];
    const prevLoaded = process.env['TOMATO_TEST_LOADED_FROM_FILE'];

    try {
      process.env['NODE_ENV'] = 'development';
      process.env['PORT'] = '3999';
      delete process.env['TOMATO_TEST_LOADED_FROM_FILE'];

      loadDotEnvIfPresent(tempEnvPath);

      expect(process.env['PORT']).toBe('3999');
      expect(process.env['TOMATO_TEST_LOADED_FROM_FILE']).toBe('yes');
    } finally {
      if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = prevNodeEnv;

      if (prevPort === undefined) delete process.env['PORT'];
      else process.env['PORT'] = prevPort;

      if (prevLoaded === undefined) delete process.env['TOMATO_TEST_LOADED_FROM_FILE'];
      else process.env['TOMATO_TEST_LOADED_FROM_FILE'] = prevLoaded;

      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
