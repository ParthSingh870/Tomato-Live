import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Client } from 'pg';
import { z } from 'zod';
import { getVerifiedTestDatabaseUrl } from '../../tests/database/helpers/test-database.js';
import { getVerifiedTestRedisConfig } from '../../tests/database/helpers/test-redis.js';

export type SimulatorScenarioId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'ALL';

export interface SimulatorCliConfig {
  scenario: SimulatorScenarioId;
  orders?: number;
  riders?: number;
  restaurants?: number;
  customers?: number;
  durationSec?: number;
  seed: number;
  workers?: number;
  concurrency?: number;
  smoke: boolean;
}

const cliSchema = z.object({
  scenario: z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'ALL']).default('ALL'),
  orders: z.number().int().min(1).max(1000).optional(),
  riders: z.number().int().min(1).max(500).optional(),
  restaurants: z.number().int().min(1).max(50).optional(),
  customers: z.number().int().min(1).max(1000).optional(),
  durationSec: z.number().int().min(1).max(600).optional(),
  seed: z.number().int().min(1).default(20261224),
  workers: z.number().int().min(1).max(8).optional(),
  concurrency: z.number().int().min(1).max(50).optional(),
  smoke: z.boolean().default(false),
});

export function parseSimulatorArgs(argv: ReadonlyArray<string>): SimulatorCliConfig {
  const raw: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || !arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (key === 'smoke') {
      raw['smoke'] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    i += 1;
    switch (key) {
      case 'scenario':
        raw['scenario'] = next.toUpperCase();
        break;
      case 'orders':
        raw['orders'] = Number(next);
        break;
      case 'riders':
        raw['riders'] = Number(next);
        break;
      case 'restaurants':
        raw['restaurants'] = Number(next);
        break;
      case 'customers':
        raw['customers'] = Number(next);
        break;
      case 'duration':
        raw['durationSec'] = Number(next);
        break;
      case 'seed':
        raw['seed'] = Number(next);
        break;
      case 'workers':
        raw['workers'] = Number(next);
        break;
      case 'concurrency':
        raw['concurrency'] = Number(next);
        break;
      default:
        throw new Error(`Unknown simulator argument --${key}`);
    }
  }

  const parsed = cliSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid simulator CLI arguments: ${parsed.error.message}`);
  }
  const d = parsed.data;
  return {
    scenario: d.scenario,
    seed: d.seed,
    smoke: d.smoke,
    ...(d.orders !== undefined ? { orders: d.orders } : {}),
    ...(d.riders !== undefined ? { riders: d.riders } : {}),
    ...(d.restaurants !== undefined ? { restaurants: d.restaurants } : {}),
    ...(d.customers !== undefined ? { customers: d.customers } : {}),
    ...(d.durationSec !== undefined ? { durationSec: d.durationSec } : {}),
    ...(d.workers !== undefined ? { workers: d.workers } : {}),
    ...(d.concurrency !== undefined ? { concurrency: d.concurrency } : {}),
  };
}

export function createSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function loadSimulatorTestEnv(): {
  testDbUrl: string;
  devDbUrl: string | undefined;
  testRedis: { url: string; host: string; port: number };
} {
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq === -1) continue;
      const k = t.slice(0, eq).trim();
      if (
        (k === 'TEST_DATABASE_URL' ||
          k === 'DATABASE_URL' ||
          k === 'REDIS_PASSWORD' ||
          k === 'REDIS_URL') &&
        process.env[k] === undefined
      ) {
        process.env[k] = t.slice(eq + 1).trim();
      }
    }
  }

  const testDbUrl = getVerifiedTestDatabaseUrl();
  const testRedis = getVerifiedTestRedisConfig();
  const devDbUrl = process.env['DATABASE_URL'];

  process.env['NODE_ENV'] = 'test';
  process.env['LOG_LEVEL'] = 'silent';
  process.env['DATABASE_URL'] = testDbUrl;
  process.env['POSTGRES_USER'] = 'tomato_test';
  process.env['POSTGRES_PASSWORD'] = 'tomato_test_password';
  process.env['POSTGRES_DB'] = 'tomato_live_test';
  process.env['POSTGRES_HOST'] = '127.0.0.1';
  process.env['POSTGRES_PORT'] = '5433';
  process.env['REDIS_URL'] = testRedis.url;
  process.env['REDIS_HOST'] = testRedis.host;
  process.env['REDIS_PORT'] = String(testRedis.port);
  process.env['REDIS_PASSWORD'] = process.env['REDIS_PASSWORD'] ?? 'tomato_test_redis_password';
  process.env['JWT_SECRET'] = 'phase7d_sim_jwt_secret_minimum_32_characters_long_12345';
  process.env['PAYMENT_WEBHOOK_SECRET'] = 'phase7d_sim_webhook_secret_12345';

  return { testDbUrl, devDbUrl, testRedis };
}

export async function readDevDbBusinessCounts(devDbUrl: string | undefined): Promise<{
  status: 'verified' | 'skipped';
  reason?: string;
  users: number;
  orders: number;
  offers: number;
}> {
  if (!devDbUrl || devDbUrl === process.env['TEST_DATABASE_URL']) {
    return {
      status: 'skipped',
      reason: 'Development DATABASE_URL unavailable or matches TEST_DATABASE_URL',
      users: 0,
      orders: 0,
      offers: 0,
    };
  }
  const { Client } = await import('pg');
  const client = new Client({ connectionString: devDbUrl });
  await client.connect();
  try {
    const dbRes = await client.query<{ db: string }>('SELECT current_database() AS db');
    if (dbRes.rows[0]?.db !== 'tomato_live') {
      return {
        status: 'skipped',
        reason: `Unexpected database "${String(dbRes.rows[0]?.db)}" (expected tomato_live)`,
        users: 0,
        orders: 0,
        offers: 0,
      };
    }
    const r = await client.query<{ u: number; o: number; d: number }>(
      `SELECT
         (SELECT count(*)::int FROM users) AS u,
         (SELECT count(*)::int FROM orders) AS o,
         (SELECT count(*)::int FROM dispatch_offers) AS d`,
    );
    return {
      status: 'verified',
      users: r.rows[0]?.u ?? 0,
      orders: r.rows[0]?.o ?? 0,
      offers: r.rows[0]?.d ?? 0,
    };
  } finally {
    await client.end();
  }
}

const SIMULATOR_ADVISORY_LOCK_ID = 7402026;

export async function acquireSimulatorAdvisoryLock(client: Client): Promise<void> {
  const dbRes = await client.query<{ db: string }>('SELECT current_database() AS db');
  if (dbRes.rows[0]?.db !== 'tomato_live_test') {
    throw new Error(
      `Refusing simulator advisory lock on database "${String(dbRes.rows[0]?.db)}" (expected tomato_live_test)`,
    );
  }
  const lockRes = await client.query<{ acquired: boolean }>(
    `SELECT pg_try_advisory_lock($1) AS acquired`,
    [SIMULATOR_ADVISORY_LOCK_ID],
  );
  if (!lockRes.rows[0]?.acquired) {
    throw new Error(
      `Another simulator process is already running on tomato_live_test (advisory lock ${String(SIMULATOR_ADVISORY_LOCK_ID)} held).`,
    );
  }
}

export async function releaseSimulatorAdvisoryLock(client: Client): Promise<void> {
  await client.query(`SELECT pg_advisory_unlock($1)`, [SIMULATOR_ADVISORY_LOCK_ID]);
}
