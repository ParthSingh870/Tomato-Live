import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Load .env only to pick up TEST_DATABASE_URL and local Redis test connection settings.
// Never inherit development DATABASE_URL or development JWT_SECRET into Vitest.
const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  const tempEnv: Record<string, string | undefined> = {};
  const raw = await import('node:fs').then((fs) => fs.readFileSync(envPath, 'utf8'));
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    tempEnv[key] = val;
  }
  if (process.env['TEST_DATABASE_URL'] === undefined && tempEnv['TEST_DATABASE_URL']) {
    process.env['TEST_DATABASE_URL'] = tempEnv['TEST_DATABASE_URL'];
  }
  if (process.env['REDIS_PASSWORD'] === undefined && tempEnv['REDIS_PASSWORD']) {
    process.env['REDIS_PASSWORD'] = tempEnv['REDIS_PASSWORD'];
  }
  if (process.env['REDIS_URL'] === undefined && tempEnv['REDIS_URL']) {
    process.env['REDIS_URL'] = tempEnv['REDIS_URL'];
  }
}

// Isolated test-only defaults (never inherited from development .env)
if (process.env['TEST_DATABASE_URL']) {
  process.env['DATABASE_URL'] = process.env['TEST_DATABASE_URL'];
} else {
  // Placeholder for pure unit tests that import env without connecting to PostgreSQL;
  // database-backed tests call getVerifiedTestDatabaseUrl() and fail closed if TEST_DATABASE_URL is absent.
  process.env['DATABASE_URL'] =
    'postgresql://tomato_test:tomato_test_password@127.0.0.1:5433/tomato_live_test';
}

process.env['POSTGRES_USER'] = 'tomato_test';
process.env['POSTGRES_PASSWORD'] = 'tomato_test_password';
process.env['POSTGRES_DB'] = 'tomato_live_test';
process.env['POSTGRES_HOST'] = '127.0.0.1';
process.env['POSTGRES_PORT'] = '5433';
process.env['REDIS_HOST'] = '127.0.0.1';
process.env['REDIS_PORT'] = '6380';
process.env['REDIS_PASSWORD'] = process.env['REDIS_PASSWORD'] ?? 'tomato_test_redis_password';
process.env['REDIS_URL'] =
  process.env['REDIS_URL'] ?? 'redis://:tomato_test_redis_password@127.0.0.1:6380';
process.env['JWT_SECRET'] = 'test_only_jwt_secret_minimum_32_characters_long_123456';
process.env['JWT_ISSUER'] = 'tomato-live';
process.env['JWT_AUDIENCE'] = 'tomato-live-api';
process.env['JWT_EXPIRES_IN_SECONDS'] = '43200';
process.env['ENABLE_EVAL_ACTORS'] = 'false';
process.env['PAYMENT_WEBHOOK_SECRET'] = 'test_only_payment_webhook_secret_not_eval';
process.env['PAYMENT_WEBHOOK_TOLERANCE_SECONDS'] = '300';
process.env['PAYMENT_AMOUNT_UNIT'] = 'RUPEES';
process.env['RIDER_OFFLINE_AFTER_SECONDS'] = '60';
process.env['RIDER_SEARCH_RADIUS_KM'] = '5';
process.env['RIDER_SEARCH_INITIAL_COUNT'] = '20';
process.env['RIDER_SEARCH_MAX_SCAN_COUNT'] = '10000';
process.env['RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS'] = '30';
process.env['RIDER_LOCATION_CLEANUP_BATCH_SIZE'] = '500';
process.env['REDIS_KEY_PREFIX'] = 'tomato-live-test';
process.env['DISPATCH_WORKER_CONCURRENCY'] = '5';
process.env['DISPATCH_RECONCILE_INTERVAL_MS'] = '1000';
process.env['DISPATCH_RECONCILE_BATCH_SIZE'] = '500';
process.env['DISPATCH_JOB_ATTEMPTS'] = '3';
process.env['DISPATCH_JOB_BACKOFF_MS'] = '500';
process.env['DISPATCH_OFFER_TTL_MS'] = '30000';
process.env['DISPATCH_CANDIDATE_LIMIT'] = '5';
process.env['DISPATCH_NO_RIDER_RETRY_MS'] = '2000';
process.env['DISPATCH_CONTENTION_RETRY_MS'] = '500';
process.env['DISPATCH_LOCATION_FAILURE_RETRY_MS'] = '5000';
