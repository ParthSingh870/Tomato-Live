import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import {
  closeRedisClient,
  createRedisClient,
  ensureRedisConnected,
  getRedisClient,
} from '../../src/infrastructure/redis/redis-client.js';
import {
  UPDATE_LOCATION_LUA,
  UPDATE_LOCATION_LUA_SHA1,
} from '../../src/modules/riders/rider-location.lua.js';
import { jwtService } from '../../src/modules/auth/jwt.service.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import type { RiderLocationUpdateResult } from '../../src/modules/riders/rider-location.types.js';
import { RiderSearchService } from '../../src/modules/riders/rider-search.service.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import { removeIsolatedRedisNamespaceKeys } from '../database/helpers/test-redis.js';

describe('Rider location ingestion, offline detection & nearest search (tomato_live_test)', () => {
  let dbClient: Client;
  const testPrefix = `tl-test-loc-${randomUUID().slice(0, 8)}`;
  const sentinelKey = `tl-sentinel-${randomUUID().slice(0, 8)}`;
  let locationRepo: RiderLocationRepository;
  let locationService: RiderLocationService;
  let searchService: RiderSearchService;

  beforeAll(async () => {
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    const redis = await ensureRedisConnected(getRedisClient());
    await redis.set(sentinelKey, 'keep-me', 'EX', 300);
    locationRepo = new RiderLocationRepository({ keyPrefix: testPrefix });
    locationService = new RiderLocationService({ repository: locationRepo });
    searchService = new RiderSearchService({ locationRepository: locationRepo, initialCount: 10 });
  });

  afterAll(async () => {
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, testPrefix);
    const sentinel = await redis.get(sentinelKey);
    expect(sentinel).toBe('keep-me');
    await redis.del(sentinelKey);
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, testPrefix);
  });

  function makeTestApp() {
    return createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: locationService },
    });
  }

  it('A & Step 18: enforces rider-self RBAC, rejects admin impersonation, and tracks eval rider lifecycle', async () => {
    const app = makeTestApp();
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
      });
    expect(evalRes.status).toBe(201);
    const actors = evalRes.body as EvalActorsResponse;
    const rider1 = must(actors.riders[0], 'rider1');
    const rider2 = must(actors.riders[1], 'rider2');
    const customer = must(actors.customers[0], 'customer');
    const restaurant = must(actors.restaurants[0], 'restaurant');

    const adminId = randomUUID();
    await dbClient.query(
      `INSERT INTO users (id, role, display_name, is_eval) VALUES ($1, 'ADMIN', 'Admin', false)`,
      [adminId],
    );
    const adminToken = await jwtService.signToken({ sub: adminId, role: 'ADMIN' });

    // Eval rider has NO location initially and is absent from search
    const initialLatest = await locationService.getLatestRiderLocation(rider1.id);
    expect(initialLatest.online).toBe(false);
    expect(
      await searchService.findNearestEligibleRiders({ pickupLat: 25.61, pickupLng: 85.12 }),
    ).toEqual([]);

    // Auth / RBAC / validation checks
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', 'Bearer bad.tok')
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', `Bearer ${customer.token}`)
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', `Bearer ${rider2.token}`)
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/riders/not-a-uuid/location')
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ lat: 25.61, lng: 85.12 })
      ).status,
    ).toBe(400);

    // Rider1 sends valid location ping (with harmless extra metadata that cannot override identity)
    const pingRes = await request(app)
      .post(`/api/riders/${rider1.id.toUpperCase()}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 25.61, lng: 85.12, rider_id: rider2.id, capacity: 99 });
    expect(pingRes.status).toBe(200);
    const body = pingRes.body as RiderLocationUpdateResult;
    expect(body.rider_id).toBe(rider1.id);
    expect(body.online).toBe(true);
    expect(body.location).toEqual({ lat: 25.61, lng: 85.12 });

    const found1 = await searchService.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
    });
    expect(found1).toHaveLength(1);
    expect(found1[0]?.riderId).toBe(rider1.id);
    expect(found1[0]?.distanceMeters).toBeLessThan(10);

    // Move rider1 ~1.1km north -> distance changes
    await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 25.62, lng: 85.12 });
    const foundMoved = await searchService.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
    });
    expect(foundMoved[0]?.distanceMeters).toBeGreaterThan(900);

    // Simulate expiration by backdating last-seen score and hash by 61s
    const redis = getRedisClient();
    const keys = locationRepo.getKeys();
    const staleMs = Date.now() - 61_000;
    await redis.zadd(keys.lastSeenKey, staleMs, rider1.id);
    await redis.hset(keys.locationKey(rider1.id), 'last_seen_ms', String(staleMs));

    expect(
      await searchService.findNearestEligibleRiders({ pickupLat: 25.61, pickupLng: 85.12 }),
    ).toEqual([]);
    expect((await locationService.getLatestRiderLocation(rider1.id)).online).toBe(false);

    // Fresh ping restores eligibility immediately
    await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 25.61, lng: 85.12 });
    expect(
      await searchService.findNearestEligibleRiders({ pickupLat: 25.61, pickupLng: 85.12 }),
    ).toHaveLength(1);
  });

  it('B & C: verifies lng/lat GEO order, per-rider TTL, stationary refresh, and stale-only cleanup', async () => {
    const app = makeTestApp();
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } });
    const actors = evalRes.body as EvalActorsResponse;
    const r1 = must(actors.riders[0], 'r1');
    const r2 = must(actors.riders[1], 'r2');

    // Use asymmetric coordinates (lat=12.97, lng=77.59) to catch any lat/lng swap
    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.9716, lng: 77.5946 });
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: 12.98, lng: 77.6 });

    const redis = getRedisClient();
    const keys = locationRepo.getKeys();
    const geoPos = await redis.geopos(keys.geoKey, r1.id);
    expect(Number(geoPos[0]?.[0])).toBeCloseTo(77.5946, 3); // lng first in Redis
    expect(Number(geoPos[0]?.[1])).toBeCloseTo(12.9716, 3); // lat second in Redis

    const ttl = await redis.ttl(keys.locationKey(r1.id));
    expect(ttl).toBeGreaterThan(60);
    const geoTtl = await redis.ttl(keys.geoKey);
    expect(geoTtl).toBe(-1); // shared GEO key must NEVER have a 60s TTL

    // Stationary repeated ping refreshes eligibility; r2 made stale -> cleanup removes only r2
    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.9716, lng: 77.5946 });

    const staleMs = Date.now() - 65_000;
    await redis.zadd(keys.lastSeenKey, staleMs, r2.id);
    await redis.hset(keys.locationKey(r2.id), 'last_seen_ms', String(staleMs));

    const cleanupRes = await locationRepo.cleanupStaleRiders(100);
    expect(cleanupRes.removed).toBe(1);

    const remainingGeo = await redis.zrange(keys.geoKey, 0, -1);
    expect(remainingGeo).toEqual([r1.id]);

    // Missing location hash or missing last-seen score -> excluded
    await redis.del(keys.locationKey(r1.id));
    expect((await locationService.getLatestRiderLocation(r1.id)).online).toBe(false);
    expect(
      await searchService.findNearestEligibleRiders({ pickupLat: 12.9716, pickupLng: 77.5946 }),
    ).toEqual([]);
  });

  it('D: performs progressive candidate expansion past 20 offline/full/excluded riders and respects capacity & ties', async () => {
    const app = makeTestApp();
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 22,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'customer');
    const restaurant = must(actors.restaurants[0], 'restaurant');

    // Create 20 READY orders to fill riders 0..9 (2 each) and make riders 10..19 stale!
    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const itemId = must((menuRes.body as { items: Array<{ id: string }> }).items[0], 'item0').id;

    // Position riders 0..21 at increasing distances north of (25.61, 85.12)
    for (let i = 0; i < 22; i += 1) {
      const r = must(actors.riders[i], `r${String(i)}`);
      await request(app)
        .post(`/api/riders/${r.id}/location`)
        .set('Authorization', `Bearer ${r.token}`)
        .send({ lat: 25.61 + i * 0.001, lng: 85.12 });
    }

    // Fill riders 0..9 to capacity=2 (1 PENDING + 1 ACCEPTED each)
    for (let i = 0; i < 10; i += 1) {
      const r = must(actors.riders[i], `r${String(i)}`);
      for (let slot = 0; slot < 2; slot += 1) {
        const orderRes = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', `exp-fill-${String(i)}-${String(slot)}`)
          .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }] });
        const oid = (orderRes.body as { id: string }).id;
        await dbClient.query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = total_paise WHERE id = $1::uuid`,
          [oid],
        );
        await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [oid]);
        await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [oid]);
        const off = await dbClient.query<{ id: string }>(
          `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
           VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
          [oid, r.id],
        );
        if (slot === 0) {
          await dbClient.query(
            `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`,
            [must(off.rows[0], 'off').id],
          );
        }
      }
    }

    // Make riders 10..19 stale
    const redis = getRedisClient();
    const keys = locationRepo.getKeys();
    const staleMs = Date.now() - 65_000;
    for (let i = 10; i < 20; i += 1) {
      const r = must(actors.riders[i], `r${String(i)}`);
      await redis.zadd(keys.lastSeenKey, staleMs, r.id);
      await redis.hset(keys.locationKey(r.id), 'last_seen_ms', String(staleMs));
    }

    // Rider 20 is online & available, Rider 21 is online & available
    const r20 = must(actors.riders[20], 'r20');
    const r21 = must(actors.riders[21], 'r21');

    // Initial search count is 10, so it MUST progressively expand past 20 unavailable riders to find r20!
    const found = await searchService.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 1,
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.riderId).toBe(r20.id);
    expect(found[0]?.availableSlots).toBe(2);

    // Excluding r20 skips to r21
    const foundExcl = await searchService.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 1,
      excludeRiderIds: [r20.id],
    });
    expect(foundExcl).toHaveLength(1);
    expect(foundExcl[0]?.riderId).toBe(r21.id);

    // Missing PostgreSQL profile is excluded even if present in Redis
    const ghostId = randomUUID();
    await locationRepo.updateLocation(ghostId, 25.61, 85.12);
    const foundWithGhost = await searchService.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 1,
    });
    expect(foundWithGhost[0]?.riderId).toBe(r20.id);
  });

  it('Fix 2: 100 simultaneous first-use calls on a fresh lazy client connect once without listener leaks', async () => {
    const freshClient = createRedisClient({
      connectionName: 'tl-test-coldstart',
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
    });
    let connectCalls = 0;
    const origConnect = freshClient.connect.bind(freshClient);
    freshClient.connect = () => {
      connectCalls += 1;
      return origConnect();
    };

    try {
      expect(freshClient.status).toBe('wait');
      const results = await Promise.all(
        Array.from({ length: 100 }, async () => {
          const readyClient = await ensureRedisConnected(freshClient);
          expect(readyClient.status).toBe('ready');
          return readyClient.ping();
        }),
      );
      expect(results).toHaveLength(100);
      expect(connectCalls).toBe(1);
      expect(freshClient.listenerCount('ready')).toBeLessThanOrEqual(2);
      expect(freshClient.listenerCount('error')).toBeLessThanOrEqual(2);
    } finally {
      freshClient.disconnect();
    }

    // Bounded error on unreachable Redis and recovery with a healthy client
    const badClient = createRedisClient({
      url: 'redis://127.0.0.1:6399',
      connectionName: 'tl-test-unreachable',
      connectTimeoutMs: 250,
      commandTimeoutMs: 250,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
    });
    try {
      await expect(ensureRedisConnected(badClient)).rejects.toThrow();
      // Subsequent call does not reuse a stuck rejected promise
      await expect(ensureRedisConnected(badClient)).rejects.toThrow();
    } finally {
      badClient.disconnect();
    }
  });

  it('Fix 3 & 6: handles disconnection, in-flight drop without replay, NOSCRIPT fallback, and Lua validation', async () => {
    const isolatedClient = createRedisClient({
      connectionName: 'tl-test-replay',
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      commandTimeoutMs: 500,
    });
    const repo = new RiderLocationRepository({
      redis: isolatedClient,
      keyPrefix: testPrefix,
    });
    const riderId = randomUUID();

    try {
      // Initial healthy write + NOSCRIPT fallback after SCRIPT FLUSH
      await repo.updateLocation(riderId, 25.61, 85.12);
      await isolatedClient.script('FLUSH');
      await repo.updateLocation(riderId, 25.611, 85.121);
      expect((await repo.getLatestLocation(riderId)).lat).toBe(25.611);

      // Simulate connection drop with auto-reconnect -> 503 LOCATION_SERVICE_UNAVAILABLE
      const reconnected = new Promise<void>((resolve) => {
        isolatedClient.once('ready', () => {
          resolve();
        });
      });
      isolatedClient.disconnect(true);
      await expect(repo.updateLocation(riderId, 25.699, 85.199)).rejects.toMatchObject({
        statusCode: 503,
        code: 'LOCATION_SERVICE_UNAVAILABLE',
      });

      // Wait for automatic reconnect and verify stale failed write (25.699) was NOT replayed
      await reconnected;
      const afterReconnect = await repo.getLatestLocation(riderId);
      expect(afterReconnect.lat).toBe(25.611);

      // Fresh ping restores updated location
      await repo.updateLocation(riderId, 25.612, 85.122);
      expect((await repo.getLatestLocation(riderId)).lat).toBe(25.612);

      // Fix 6 Lua safety: invalid args and WRONGTYPE key fail before mutating geo/last-seen
      await expect(
        isolatedClient.eval(
          UPDATE_LOCATION_LUA,
          3,
          repo.getKeys().geoKey,
          repo.getKeys().lastSeenKey,
          repo.getKeys().locationKey(riderId),
          riderId,
          '85.12',
          '95.0',
          '120',
        ),
      ).rejects.toThrow();

      const badRiderId = randomUUID();
      await isolatedClient.set(repo.getKeys().locationKey(badRiderId), 'wrong-type');
      await expect(repo.updateLocation(badRiderId, 25.61, 85.12)).rejects.toMatchObject({
        statusCode: 503,
        code: 'LOCATION_SERVICE_UNAVAILABLE',
      });
      expect(await isolatedClient.zscore(repo.getKeys().lastSeenKey, badRiderId)).toBeNull();
      expect(UPDATE_LOCATION_LUA_SHA1).toHaveLength(40);
    } finally {
      isolatedClient.disconnect();
    }
  });
});
