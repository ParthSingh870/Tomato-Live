import { execSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getVerifiedTestDatabaseUrl,
  must,
  openTestClient,
  truncateTestTables,
} from '../tests/database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  removeIsolatedRedisNamespaceKeys,
} from '../tests/database/helpers/test-redis.js';

// Selectively load only test/redis coordinates from .env (never inherit development DATABASE_URL or JWT_SECRET)
const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (
      (key === 'TEST_DATABASE_URL' || key === 'REDIS_PASSWORD' || key === 'REDIS_URL') &&
      process.env[key] === undefined
    ) {
      process.env[key] = trimmed.slice(eqIdx + 1).trim();
    }
  }
}

const verifiedTestDbUrl = getVerifiedTestDatabaseUrl();
const verifiedTestRedis = getVerifiedTestRedisConfig();
const verifyPrefix = `tl-test-verify-${randomUUID().slice(0, 8)}`;

process.env['NODE_ENV'] = 'test';
process.env['LOG_LEVEL'] = 'silent';
process.env['DATABASE_URL'] = verifiedTestDbUrl;
process.env['POSTGRES_USER'] = 'tomato_test';
process.env['POSTGRES_PASSWORD'] = 'tomato_test_password';
process.env['POSTGRES_DB'] = 'tomato_live_test';
process.env['POSTGRES_HOST'] = '127.0.0.1';
process.env['POSTGRES_PORT'] = '5433';
process.env['REDIS_URL'] = verifiedTestRedis.url;
process.env['REDIS_HOST'] = verifiedTestRedis.host;
process.env['REDIS_PORT'] = String(verifiedTestRedis.port);
process.env['REDIS_PASSWORD'] = process.env['REDIS_PASSWORD'] ?? 'tomato_test_redis_password';
process.env['JWT_SECRET'] = 'phase6_live_verify_jwt_secret_minimum_32_bytes';
process.env['PAYMENT_WEBHOOK_SECRET'] = 'phase6_live_verify_webhook_secret';
process.env['REDIS_KEY_PREFIX'] = verifyPrefix;

const { RiderLocationRepository } =
  await import('../src/modules/riders/rider-location.repository.js');
const { RiderSearchService } = await import('../src/modules/riders/rider-search.service.js');
const { closePrismaClient } = await import('../src/infrastructure/database/prisma.js');
const { closeRedisClient, ensureRedisConnected, getRedisClient } =
  await import('../src/infrastructure/redis/redis-client.js');

async function waitHealth(baseUrl: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      await r.text();
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not become healthy');
}

async function main(): Promise<void> {
  const dbClient = await openTestClient();
  await truncateTestTables(dbClient);

  const PORT = '3098';
  const baseUrl = `http://127.0.0.1:${PORT}`;
  const serverChild = spawn(process.execPath, [resolve('dist/server.js')], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT,
      LOG_LEVEL: 'silent',
      DATABASE_URL: verifiedTestDbUrl,
      POSTGRES_USER: 'tomato_test',
      POSTGRES_PASSWORD: 'tomato_test_password',
      POSTGRES_DB: 'tomato_live_test',
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: '5433',
      REDIS_URL: verifiedTestRedis.url,
      REDIS_HOST: verifiedTestRedis.host,
      REDIS_PORT: String(verifiedTestRedis.port),
      REDIS_PASSWORD: process.env['REDIS_PASSWORD'] ?? 'tomato_test_redis_password',
      JWT_SECRET: 'phase6_live_verify_jwt_secret_minimum_32_bytes',
      ENABLE_EVAL_ACTORS: 'true',
      PAYMENT_WEBHOOK_SECRET: 'phase6_live_verify_webhook_secret',
      RIDER_OFFLINE_AFTER_SECONDS: '60',
      REDIS_KEY_PREFIX: verifyPrefix,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let redisStopped = false;

  try {
    await waitHealth(baseUrl);

    const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
      }),
    });
    const actors = (await evalRes.json()) as { riders: Array<{ id: string; token: string }> };
    const rider = must(actors.riders[0], 'rider');

    // 1. Real 60-second offline verification
    const ping1Res = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 25.61, lng: 85.12 }),
    });
    const ping1Body = (await ping1Res.json()) as { last_seen_at: string };

    const repo = new RiderLocationRepository({ keyPrefix: verifyPrefix });
    const search = new RiderSearchService({ locationRepository: repo });
    const eligibleBefore = await search.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
    });
    const latestBeforeExpiry = await repo.getLatestLocation(rider.id);
    const ageBeforeExpiryMs =
      latestBeforeExpiry.lastSeenMs !== null ? Date.now() - latestBeforeExpiry.lastSeenMs : -1;

    await new Promise((r) => setTimeout(r, 61_000));
    const eligibleAfter60s = await search.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
    });
    const latestAfter60s = await repo.getLatestLocation(rider.id);

    const ping2Res = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 25.6105, lng: 85.1205 }),
    });
    const ping2Body = (await ping2Res.json()) as { last_seen_at: string };
    const eligibleReactivated = await search.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
    });

    // 2. Real Redis outage & recovery verification (only tomato-live-redis)
    execSync('docker compose stop redis', { stdio: 'inherit' });
    redisStopped = true;

    const healthDuringOutage = (await (await fetch(`${baseUrl}/health`)).json()) as {
      status: string;
    };
    const readyDuringOutage = await fetch(`${baseUrl}/ready`);
    await readyDuringOutage.text();
    const pingDuringOutage = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 25.611, lng: 85.121 }),
    });
    const pingDuringOutageBody = (await pingDuringOutage.json()) as { error?: { code?: string } };

    let searchErrorCode: string | null = null;
    try {
      await search.findNearestEligibleRiders({ pickupLat: 25.61, pickupLng: 85.12 });
    } catch (err) {
      searchErrorCode = err instanceof Error && 'code' in err ? String(err.code) : String(err);
    }

    execSync('docker compose start redis', { stdio: 'inherit' });
    redisStopped = false;
    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${baseUrl}/ready`);
      await r.text();
      if (r.status === 200) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    const readyAfterRestore = await fetch(`${baseUrl}/ready`);
    await readyAfterRestore.text();

    const latestAfterRestore = await repo.getLatestLocation(rider.id);

    const pingAfterRestore = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 25.612, lng: 85.122 }),
    });
    const pingAfterRestoreBody = (await pingAfterRestore.json()) as {
      location: { lat: number; lng: number };
    };

    console.log(
      JSON.stringify(
        {
          redisNamespace: verifyPrefix,
          real60sOffline: {
            ping1Status: ping1Res.status,
            ping1LastSeenAt: ping1Body.last_seen_at,
            ageBeforeExpiryMs,
            eligibleBeforeCount: eligibleBefore.length,
            eligibleAfter60sCount: eligibleAfter60s.length,
            latestAfter60sOnline: latestAfter60s.online,
            ping2Status: ping2Res.status,
            ping2LastSeenAt: ping2Body.last_seen_at,
            eligibleReactivatedCount: eligibleReactivated.length,
          },
          redisOutageAndRecovery: {
            healthDuringOutageStatus: healthDuringOutage.status,
            readyDuringOutageStatus: readyDuringOutage.status,
            pingDuringOutageStatus: pingDuringOutage.status,
            pingDuringOutageCode: pingDuringOutageBody.error?.code,
            searchErrorCode,
            readyAfterRestoreStatus: readyAfterRestore.status,
            replayedOldLatAfterRestore: latestAfterRestore.lat === 25.611,
            pingAfterRestoreStatus: pingAfterRestore.status,
            pingAfterRestoreLocation: pingAfterRestoreBody.location,
          },
        },
        null,
        2,
      ),
    );

    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, verifyPrefix);
  } finally {
    if (redisStopped) {
      execSync('docker compose start redis', { stdio: 'inherit' });
    }
    serverChild.kill('SIGTERM');
    await closePrismaClient();
    await closeRedisClient();
    await truncateTestTables(dbClient);
    await dbClient.end();
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
