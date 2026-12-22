import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  getVerifiedTestDatabaseUrl,
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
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
const benchPrefix = `tl-bench-loc-${randomUUID().slice(0, 8)}`;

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
process.env['JWT_SECRET'] = 'benchmark_only_jwt_secret_minimum_32_characters_long_12345';
process.env['PAYMENT_WEBHOOK_SECRET'] = 'benchmark_only_payment_webhook_secret';
process.env['ENABLE_EVAL_ACTORS'] = 'true';
process.env['REDIS_KEY_PREFIX'] = benchPrefix;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function summarizeLatencies(
  latencies: number[],
  totalMs: number,
  attempted: number,
  failed: number,
) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    attemptedRequests: attempted,
    successfulAcknowledgements: latencies.length,
    failedRequests: failed,
    actualElapsedMs: Number(totalMs.toFixed(2)),
    throughputRps: Number(((latencies.length / totalMs) * 1000).toFixed(2)),
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

async function main(): Promise<void> {
  const { env } = await import('../src/config/env.js');
  if (new URL(env.DATABASE_URL).pathname !== '/tomato_live_test') {
    throw new Error(
      `env.DATABASE_URL mismatch: env=${new URL(env.DATABASE_URL).pathname}, proc=${new URL(process.env['DATABASE_URL'] ?? 'http://invalid/none').pathname}, nodeEnv=${env.NODE_ENV}`,
    );
  }
  const { createApp } = await import('../src/app.js');
  const { closePrismaClient, getPrismaClient } =
    await import('../src/infrastructure/database/prisma.js');
  const { closeRedisClient, ensureRedisConnected, getRedisClient } =
    await import('../src/infrastructure/redis/redis-client.js');
  const { RiderLocationRepository } =
    await import('../src/modules/riders/rider-location.repository.js');
  const { RiderLocationService } = await import('../src/modules/riders/rider-location.service.js');
  const { RiderSearchService } = await import('../src/modules/riders/rider-search.service.js');

  const dbClient = await openTestClient();
  let redis: Awaited<ReturnType<typeof ensureRedisConnected>> | null = null;
  let sentinelKey: string | null = null;
  let server: http.Server | null = null;

  try {
    const prisma = getPrismaClient();
    await verifyPrismaAndPgUseSameTestDb(prisma, dbClient);
    await truncateTestTables(dbClient);

    redis = await ensureRedisConnected(getRedisClient());
    sentinelKey = `tl-bench-sentinel-${randomUUID().slice(0, 8)}`;
    await redis.set(sentinelKey, 'preserve-me', 'EX', 600);

    const locationRepo = new RiderLocationRepository({ keyPrefix: benchPrefix });
    await removeIsolatedRedisNamespaceKeys(redis, benchPrefix);
    const locationService = new RiderLocationService({ repository: locationRepo });
    const searchService = new RiderSearchService({
      locationRepository: locationRepo,
      initialCount: 20,
    });

    const app = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: locationService },
    });
    server = http.createServer(app);
    const listeningServer = server;
    await new Promise<void>((resolveListen) =>
      listeningServer.listen(0, '127.0.0.1', resolveListen),
    );
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP port');
    }
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 100,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 1,
      }),
    });
    const evalBody = (await evalRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const riders = evalBody.riders;
    const customer = must(evalBody.customers[0], 'customer');
    const restaurant = must(evalBody.restaurants[0], 'restaurant');

    // Warm-up (100 pings) - verify every response & consume body
    const warmupResults = await Promise.all(
      riders.map(async (r, i) => {
        const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${r.token}`,
          },
          body: JSON.stringify({ lat: 25.61 + i * 0.0002, lng: 85.12 }),
        });
        await res.text();
        return res.status === 200;
      }),
    );
    if (!warmupResults.every(Boolean)) {
      throw new Error('Warm-up ping failed');
    }

    // Scenario 1: 100 moving riders, 5-second ping interval over a full 30-second observation window
    const s1Latencies: number[] = [];
    let s1Failed = 0;
    let maxSchedulingDelayMs = 0;
    const s1Start = performance.now();
    for (let round = 0; round < 6; round += 1) {
      const targetStart = s1Start + round * 5_000;
      const delay = Math.max(0, performance.now() - targetStart);
      if (delay > maxSchedulingDelayMs) maxSchedulingDelayMs = delay;

      await Promise.all(
        riders.map(async (r, i) => {
          const t0 = performance.now();
          try {
            const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({
                lat: 25.61 + (i % 20) * 0.0003 + round * 0.0001,
                lng: 85.12 + Math.floor(i / 20) * 0.0003,
              }),
            });
            await res.text();
            if (res.status === 200) {
              s1Latencies.push(performance.now() - t0);
            } else {
              s1Failed += 1;
            }
          } catch {
            s1Failed += 1;
          }
        }),
      );

      const nextTarget = s1Start + (round + 1) * 5_000;
      const waitMs = Math.max(0, nextTarget - performance.now());
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const s1Total = performance.now() - s1Start;

    // Scenario 2: 1,000 acknowledged HTTP location updates (concurrency 25)
    const s2Latencies: number[] = [];
    let s2Failed = 0;
    const s2Start = performance.now();
    for (let offset = 0; offset < 1000; offset += 25) {
      await Promise.all(
        Array.from({ length: 25 }, async (_, j) => {
          const idx = (offset + j) % riders.length;
          const r = riders[idx];
          if (!r) return;
          const t0 = performance.now();
          try {
            const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({
                lat: 25.61 + (idx % 20) * 0.0002,
                lng: 85.12 + Math.floor(idx / 20) * 0.0002,
              }),
            });
            await res.text();
            if (res.status === 200) {
              s2Latencies.push(performance.now() - t0);
            } else {
              s2Failed += 1;
            }
          } catch {
            s2Failed += 1;
          }
        }),
      );
    }
    const s2Total = performance.now() - s2Start;

    // Scenario 3: 1,000 direct Redis repository location updates (concurrency 25)
    const s3Latencies: number[] = [];
    let s3Failed = 0;
    const s3Start = performance.now();
    for (let offset = 0; offset < 1000; offset += 25) {
      await Promise.all(
        Array.from({ length: 25 }, async (_, j) => {
          const idx = (offset + j) % riders.length;
          const r = riders[idx];
          if (!r) return;
          const t0 = performance.now();
          try {
            await locationRepo.updateLocation(
              r.id,
              25.61 + (idx % 20) * 0.0002,
              85.12 + Math.floor(idx / 20) * 0.0002,
            );
            s3Latencies.push(performance.now() - t0);
          } catch {
            s3Failed += 1;
          }
        }),
      );
    }
    const s3Total = performance.now() - s3Start;

    // Scenario 4A: 100 fresh eligible riders, 200 candidate searches
    const s4aLatencies: number[] = [];
    let s4aFailed = 0;
    const s4aCounts: number[] = [];
    const s4aExamined: number[] = [];
    const s4aExpansions: number[] = [];
    const s4aStart = performance.now();
    for (let i = 0; i < 200; i += 1) {
      const t0 = performance.now();
      try {
        const res = await searchService.findNearestEligibleRidersWithMeta({
          pickupLat: 25.61,
          pickupLng: 85.12,
          limit: 5,
        });
        s4aLatencies.push(performance.now() - t0);
        s4aCounts.push(res.candidates.length);
        s4aExamined.push(res.candidatesExamined);
        s4aExpansions.push(res.expansions);
      } catch {
        s4aFailed += 1;
      }
    }
    const s4aTotal = performance.now() - s4aStart;

    // Scenario 4B: Real mixed availability (40 fresh available, 20 stale, 20 reserved, 10 active, 10 partial)
    // Fetch menu item for real orders + trigger-maintained dispatch_offers
    const menuRes = await fetch(`${baseUrl}/api/restaurants/${restaurant.id}/menu`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    const menuBody = (await menuRes.json()) as { items: Array<{ id: string }> };
    const itemId = must(menuBody.items[0], 'item0').id;

    // Categories:
    // 0..19   (20): offline/stale (closest: ~100-200m)
    // 20..39  (20): fully reserved (capacity 1, PENDING offer) (~250m)
    // 40..49  (10): fully active (capacity 1, ACCEPTED offer) (~350m)
    // 50..59  (10): partially occupied (capacity 2, ACCEPTED offer) (~500m)
    // 60..99  (40): fresh available (capacity 1) (~800m-1.6km)
    for (let i = 0; i < 100; i += 1) {
      const r = must(riders[i], `r${String(i)}`);
      if (i < 20) {
        await locationRepo.updateLocation(r.id, 25.6105 + i * 0.00003, 85.12);
      } else if (i < 40) {
        await locationRepo.updateLocation(r.id, 25.612 + (i - 20) * 0.00003, 85.12);
      } else if (i < 50) {
        await locationRepo.updateLocation(r.id, 25.613 + (i - 40) * 0.00003, 85.12);
      } else if (i < 60) {
        await dbClient.query(`UPDATE riders SET capacity = 2 WHERE id = $1::uuid`, [r.id]);
        await locationRepo.updateLocation(r.id, 25.6145 + (i - 50) * 0.00005, 85.12);
      } else {
        await locationRepo.updateLocation(r.id, 25.618 + (i - 60) * 0.0002, 85.12);
      }
    }

    // Create 40 orders (for riders 20..59) and real dispatch_offers so PG triggers update reserved / active_load
    for (let i = 20; i < 60; i += 1) {
      const r = must(riders[i], `r${String(i)}`);
      const orderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': `bench-mixed-${String(i)}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ menu_item_id: itemId, quantity: 1 }],
        }),
      });
      const orderBody = (await orderRes.json()) as { id: string };
      await dbClient.query(
        `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = total_paise WHERE id = $1::uuid`,
        [orderBody.id],
      );
      await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
        orderBody.id,
      ]);
      await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [
        orderBody.id,
      ]);

      const offRes = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 250) RETURNING id`,
        [orderBody.id, r.id],
      );
      if (i >= 40) {
        await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
          must(offRes.rows[0], 'off').id,
        ]);
      }
    }

    // Mark riders 0..19 stale in Redis
    const keys = locationRepo.getKeys();
    const staleMs = Date.now() - 65_000;
    for (let i = 0; i < 20; i += 1) {
      const r = must(riders[i], `r${String(i)}`);
      await redis.zadd(keys.lastSeenKey, staleMs, r.id);
      await redis.hset(keys.locationKey(r.id), 'last_seen_ms', String(staleMs));
    }

    // Verify exact category counts before measuring 4B
    const capVerify = await dbClient.query<{
      fully_reserved: string;
      fully_active: string;
      partial: string;
      fresh_avail: string;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE capacity = 1 AND reserved = 1 AND active_load = 0) AS fully_reserved,
        COUNT(*) FILTER (WHERE capacity = 1 AND reserved = 0 AND active_load = 1) AS fully_active,
        COUNT(*) FILTER (WHERE capacity = 2 AND reserved = 0 AND active_load = 1) AS partial,
        COUNT(*) FILTER (WHERE capacity = 1 AND reserved = 0 AND active_load = 0) AS fresh_avail
      FROM riders
    `);
    const cv = must(capVerify.rows[0], 'capVerify');
    if (
      Number(cv.fully_reserved) !== 20 ||
      Number(cv.fully_active) !== 10 ||
      Number(cv.partial) !== 10 ||
      Number(cv.fresh_avail) !== 60
    ) {
      throw new Error(`Unexpected mixed rider counts: ${JSON.stringify(cv)}`);
    }

    const forbiddenIds = new Set(riders.slice(0, 50).map((r) => r.id.toLowerCase()));
    const s4bLatencies: number[] = [];
    let s4bFailed = 0;
    let offlineOrFullReturnedCount = 0;
    const s4bCounts: number[] = [];
    const s4bExamined: number[] = [];
    const s4bExpansions: number[] = [];
    const s4bStart = performance.now();
    for (let i = 0; i < 200; i += 1) {
      const t0 = performance.now();
      try {
        const res = await searchService.findNearestEligibleRidersWithMeta({
          pickupLat: 25.61,
          pickupLng: 85.12,
          limit: 5,
        });
        s4bLatencies.push(performance.now() - t0);
        s4bCounts.push(res.candidates.length);
        s4bExamined.push(res.candidatesExamined);
        s4bExpansions.push(res.expansions);
        for (const c of res.candidates) {
          if (forbiddenIds.has(c.riderId) || c.availableSlots <= 0) {
            offlineOrFullReturnedCount += 1;
          }
        }
      } catch {
        s4bFailed += 1;
      }
    }
    const s4bTotal = performance.now() - s4bStart;

    const avg = (arr: number[]) =>
      arr.length === 0 ? 0 : Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));

    console.log(
      JSON.stringify(
        {
          measurementEnvironment: 'windows_localhost_benchmark',
          redisNamespace: benchPrefix,
          riders: riders.length,
          scenario1_scheduled_30s_5s_interval: {
            scheduledRequests: 600,
            scheduledThroughputRps: 20,
            maxSchedulingDelayMs: Number(maxSchedulingDelayMs.toFixed(2)),
            ...summarizeLatencies(s1Latencies, s1Total, 600, s1Failed),
          },
          scenario2_http_1000_burst_c25: {
            concurrency: 25,
            ...summarizeLatencies(s2Latencies, s2Total, 1000, s2Failed),
          },
          scenario3_redis_only_1000_c25: {
            concurrency: 25,
            ...summarizeLatencies(s3Latencies, s3Total, 1000, s3Failed),
          },
          scenario4A_fresh_100_candidates_200_searches: {
            avgEligibleReturned: avg(s4aCounts),
            avgCandidatesExamined: avg(s4aExamined),
            avgExpansions: avg(s4aExpansions),
            ...summarizeLatencies(s4aLatencies, s4aTotal, 200, s4aFailed),
          },
          scenario4B_mixed_100_candidates_200_searches: {
            categories: {
              freshAvailable: 40,
              offlineStale: 20,
              fullyReserved: 20,
              fullyActive: 10,
              partiallyOccupied: 10,
            },
            offlineOrFullReturnedCount,
            avgEligibleReturned: avg(s4bCounts),
            avgCandidatesExamined: avg(s4bExamined),
            avgExpansions: avg(s4bExpansions),
            ...summarizeLatencies(s4bLatencies, s4bTotal, 200, s4bFailed),
          },
        },
        null,
        2,
      ),
    );
  } finally {
    if (redis) {
      await removeIsolatedRedisNamespaceKeys(redis, benchPrefix);
      if (sentinelKey) {
        const sentinel = await redis.get(sentinelKey);
        await redis.del(sentinelKey);
        if (sentinel !== 'preserve-me') {
          console.error('Sentinel key was unexpectedly modified during benchmark cleanup!');
          process.exitCode = 1;
        }
      }
    }
    await truncateTestTables(dbClient);
    if (server && server.listening) {
      const openServer = server;
      await new Promise<void>((resolveClose) => {
        openServer.close(() => {
          resolveClose();
        });
      });
    }
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
