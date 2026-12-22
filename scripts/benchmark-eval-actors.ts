import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  getVerifiedTestDatabaseUrl,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../tests/database/helpers/test-database.js';

const envPath = resolve(process.cwd(), '.env');
if (process.env['TEST_DATABASE_URL'] === undefined && existsSync(envPath)) {
  const raw = await import('node:fs').then((fs) => fs.readFileSync(envPath, 'utf8'));
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key === 'TEST_DATABASE_URL' || key === 'REDIS_PASSWORD' || key === 'REDIS_URL') {
      process.env[key] = trimmed.slice(eqIdx + 1).trim();
    }
  }
}

// Fail closed before loading app or Prisma
const verifiedTestDbUrl = getVerifiedTestDatabaseUrl();
process.env['DATABASE_URL'] = verifiedTestDbUrl;
process.env['POSTGRES_USER'] = 'tomato_test';
process.env['POSTGRES_PASSWORD'] = 'tomato_test_password';
process.env['POSTGRES_DB'] = 'tomato_live_test';
process.env['POSTGRES_HOST'] = '127.0.0.1';
process.env['POSTGRES_PORT'] = '5433';
process.env['JWT_SECRET'] = 'benchmark_only_jwt_secret_minimum_32_characters_long_1234';
process.env['JWT_ISSUER'] = 'tomato-live';
process.env['JWT_AUDIENCE'] = 'tomato-live-api';
process.env['JWT_EXPIRES_IN_SECONDS'] = '43200';
process.env['ENABLE_EVAL_ACTORS'] = 'true';
process.env['LOG_LEVEL'] = 'silent';

const { createApp } = await import('../src/app.js');
const { closePrismaClient, getPrismaClient } =
  await import('../src/infrastructure/database/prisma.js');

const pgClient = await openTestClient();
const prisma = getPrismaClient();
await verifyPrismaAndPgUseSameTestDb(prisma, pgClient);

const app = createApp({ evalOptions: { enableEvalActors: true } });
const server = app.listen(0);
const address = server.address();
if (!address || typeof address === 'string') {
  throw new Error('Failed to bind ephemeral benchmark port');
}
const baseUrl = `http://127.0.0.1:${String(address.port)}`;

interface EvalResponseShape {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

async function runOnce(): Promise<{ durationMs: number; ok: boolean }> {
  const start = performance.now();
  const res = await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: 100,
      restaurants: 10,
      customers: 300,
      near: { lat: 25.61, lng: 85.12 },
      rider_capacity: 2,
    }),
  });
  const body = (await res.json()) as EvalResponseShape;
  const durationMs = performance.now() - start;

  if (res.status !== 201) {
    return { durationMs, ok: false };
  }

  const menuCount = await prisma.menuItem.count();
  const countsValid =
    body.riders.length === 100 &&
    body.restaurants.length === 10 &&
    body.customers.length === 300 &&
    menuCount === 30;

  return { durationMs, ok: countsValid };
}

try {
  await truncateTestTables(pgClient);
  // 1 warm-up run
  const warmup = await runOnce();
  if (!warmup.ok) {
    throw new Error('Warm-up run failed validation');
  }
  await truncateTestTables(pgClient);

  const successfulLatencies: number[] = [];
  let failed = 0;
  const targetMeasuredRuns = 20;

  for (let i = 0; i < targetMeasuredRuns; i++) {
    const result = await runOnce();
    if (result.ok) {
      successfulLatencies.push(result.durationMs);
    } else {
      failed += 1;
    }
    if (i < targetMeasuredRuns - 1) {
      await truncateTestTables(pgClient);
    }
  }

  const [usersCnt, ridersCnt, restCnt, custCnt, menuCnt] = await Promise.all([
    prisma.user.count(),
    prisma.rider.count(),
    prisma.restaurant.count(),
    prisma.customer.count(),
    prisma.menuItem.count(),
  ]);

  const sorted = [...successfulLatencies].sort((a, b) => a - b);
  const min = sorted[0] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length === 0
      ? 0
      : sorted.length % 2 === 0
        ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
        : (sorted[mid] ?? 0);
  // Nearest-rank P95: sorted[ceil(0.95 * N) - 1]
  const p95Idx =
    sorted.length === 0 ? 0 : Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  const p95 = sorted[p95Idx] ?? 0;

  console.log(
    JSON.stringify(
      {
        measurementType: 'local_loopback_integration_benchmark',
        percentileMethod: 'nearest_rank_ceil_0.95_N',
        warmupRuns: 1,
        samples: sorted.length,
        failed,
        minMs: Number(min.toFixed(2)),
        medianMs: Number(median.toFixed(2)),
        p95Ms: Number(p95.toFixed(2)),
        maxMs: Number(max.toFixed(2)),
        lastRunCounts: {
          users: usersCnt,
          riders: ridersCnt,
          restaurants: restCnt,
          customers: custCnt,
          menuItems: menuCnt,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await truncateTestTables(pgClient);
  server.close();
  await closePrismaClient();
  await pgClient.end();
}
