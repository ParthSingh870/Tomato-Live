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
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import { RiderSearchService } from '../../src/modules/riders/rider-search.service.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import { removeIsolatedRedisNamespaceKeys } from '../database/helpers/test-redis.js';

describe('Rider location concurrency L1-L6 (tomato_live_test)', () => {
  let dbClient: Client;
  const testPrefix = `tl-test-conc-${randomUUID().slice(0, 8)}`;
  const clientA = createRedisClient({
    connectionName: 'tl-conc-client-A',
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
  });
  const clientB = createRedisClient({
    connectionName: 'tl-conc-client-B',
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
  });
  let repoA: RiderLocationRepository;
  let repoB: RiderLocationRepository;
  let serviceA: RiderLocationService;
  let serviceB: RiderLocationService;
  let searchA: RiderSearchService;
  let searchB: RiderSearchService;

  beforeAll(async () => {
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    await Promise.all([ensureRedisConnected(clientA), ensureRedisConnected(clientB)]);
    repoA = new RiderLocationRepository({ redis: clientA, keyPrefix: testPrefix });
    repoB = new RiderLocationRepository({ redis: clientB, keyPrefix: testPrefix });
    serviceA = new RiderLocationService({ repository: repoA });
    serviceB = new RiderLocationService({ repository: repoB });
    searchA = new RiderSearchService({ locationRepository: repoA });
    searchB = new RiderSearchService({ locationRepository: repoB });
  });

  afterAll(async () => {
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, testPrefix);
    clientA.disconnect();
    clientB.disconnect();
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, testPrefix);
  });

  it('L1: 55 concurrent pings maintain 1 GEO member, matching score/hash timestamp, and consistent lat/lng', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: serviceA },
    });
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } });
    const rider = must((evalRes.body as EvalActorsResponse).riders[0], 'rider');

    const submittedPairs = Array.from({ length: 55 }, (_, i) => ({
      lat: Number((25.61 + i * 0.0001).toFixed(4)),
      lng: Number((85.12 + i * 0.0001).toFixed(4)),
    }));

    const responses = await Promise.all(
      submittedPairs.map((coords) =>
        request(app)
          .post(`/api/riders/${rider.id}/location`)
          .set('Authorization', `Bearer ${rider.token}`)
          .send(coords),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);

    const keys = repoA.getKeys();
    expect(await clientA.zcard(keys.geoKey)).toBe(1);
    expect(await clientA.zcard(keys.lastSeenKey)).toBe(1);

    const latest = await serviceA.getLatestRiderLocation(rider.id);
    expect(latest.online).toBe(true);
    expect(submittedPairs.some((p) => p.lat === latest.lat && p.lng === latest.lng)).toBe(true);

    const [geoPos, zscore, hash] = await Promise.all([
      clientA.geopos(keys.geoKey, rider.id),
      clientA.zscore(keys.lastSeenKey, rider.id),
      clientA.hgetall(keys.locationKey(rider.id)),
    ]);
    expect(Number(geoPos[0]?.[0])).toBeCloseTo(latest.lng ?? 0, 3);
    expect(Number(geoPos[0]?.[1])).toBeCloseTo(latest.lat ?? 0, 3);
    expect(Number(zscore)).toBe(latest.lastSeenMs);
    expect(Number(hash['last_seen_ms'])).toBe(latest.lastSeenMs);
    expect(new Date(Number(zscore)).toISOString()).toBe(latest.lastSeenAt);
  });

  it('L2 & L6: 100 concurrent moving riders across two distinct physical Redis connections', async () => {
    const [idA, idB] = await Promise.all([clientA.client('ID'), clientB.client('ID')]);
    expect(idA).not.toBe(idB);

    const appA = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: serviceA },
    });
    const appB = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: serviceB },
    });

    const evalRes = await request(appA)
      .post('/api/eval/actors')
      .send({ riders: 100, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } });
    const riders = (evalRes.body as EvalActorsResponse).riders;

    const expectedCoords = new Map<string, { lat: number; lng: number }>();
    const responses = await Promise.all(
      riders.map((r, idx) => {
        const coords = {
          lat: Number((25.61 + (idx % 10) * 0.0005).toFixed(4)),
          lng: Number((85.12 + Math.floor(idx / 10) * 0.0005).toFixed(4)),
        };
        expectedCoords.set(r.id.toLowerCase(), coords);
        return request(idx % 2 === 0 ? appA : appB)
          .post(`/api/riders/${r.id}/location`)
          .set('Authorization', `Bearer ${r.token}`)
          .send(coords);
      }),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(await clientB.zcard(repoB.getKeys().geoKey)).toBe(100);

    const foundFromB = await searchB.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 100,
    });
    expect(foundFromB).toHaveLength(100);
    expect(new Set(foundFromB.map((c) => c.riderId)).size).toBe(100);

    // Verify no cross-rider coordinate contamination across physical clients
    const batch = await repoB.getLatestLocationsBatch(riders.map((r) => r.id));
    for (const loc of batch) {
      const exp = must(expectedCoords.get(loc.riderId), loc.riderId);
      expect(loc.online).toBe(true);
      expect(loc.lat).toBe(exp.lat);
      expect(loc.lng).toBe(exp.lng);
    }
  });

  it('L3: cleanup vs fresh ping preserves fresh coordinates across both orderings and concurrency', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: serviceA },
    });
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 3, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } });
    const riders = (evalRes.body as EvalActorsResponse).riders;
    const r1 = must(riders[0], 'r1');
    const r2 = must(riders[1], 'r2');
    const r3 = must(riders[2], 'r3');

    const keys = repoA.getKeys();
    const makeStale = async (id: string) => {
      const staleMs = Date.now() - 65_000;
      await repoA.updateLocation(id, 25.61, 85.12);
      await clientA.zadd(keys.lastSeenKey, staleMs, id);
      await clientA.hset(keys.locationKey(id), 'last_seen_ms', String(staleMs));
    };

    // Ordering 1: Fresh ping then cleanup
    await makeStale(r1.id);
    const res1 = await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 25.614, lng: 85.124 });
    expect(res1.status).toBe(200);
    await repoA.cleanupStaleRiders(500);
    const loc1 = await serviceA.getLatestRiderLocation(r1.id);
    expect(loc1.online).toBe(true);
    expect(loc1.lat).toBe(25.614);

    // Ordering 2: Cleanup then fresh ping
    await makeStale(r2.id);
    await repoA.cleanupStaleRiders(500);
    const res2 = await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: 25.616, lng: 85.126 });
    expect(res2.status).toBe(200);
    const loc2 = await serviceA.getLatestRiderLocation(r2.id);
    expect(loc2.online).toBe(true);
    expect(loc2.lat).toBe(25.616);

    // Ordering 3: Concurrent ping and cleanup
    await makeStale(r3.id);
    const [res3] = await Promise.all([
      request(app)
        .post(`/api/riders/${r3.id}/location`)
        .set('Authorization', `Bearer ${r3.token}`)
        .send({ lat: 25.615, lng: 85.125 }),
      repoA.cleanupStaleRiders(500),
    ]);
    expect(res3.status).toBe(200);
    const loc3 = await serviceA.getLatestRiderLocation(r3.id);
    expect(loc3.online).toBe(true);
    expect(loc3.lat).toBe(25.615);
  });

  it('L4 & L5: concurrent movement, controlled GEO->metadata interleaving, and PostgreSQL capacity', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: { riderLocationService: serviceA },
    });
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 4,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 1,
      });
    const actors = evalRes.body as EvalActorsResponse;
    const [r0, r1, r2, r3] = [
      must(actors.riders[0], 'r0'),
      must(actors.riders[1], 'r1'),
      must(actors.riders[2], 'r2'),
      must(actors.riders[3], 'r3'),
    ];
    const customer = must(actors.customers[0], 'customer');
    const restaurant = must(actors.restaurants[0], 'restaurant');

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const itemId = must((menuRes.body as { items: Array<{ id: string }> }).items[0], 'item0').id;

    // Seed initial positions: r0 closest (25.6101), r1 (25.612), r2 (25.614), r3 (25.616)
    await Promise.all([
      repoA.updateLocation(r0.id, 25.6101, 85.12),
      repoA.updateLocation(r1.id, 25.612, 85.12),
      repoA.updateLocation(r2.id, 25.614, 85.12),
      repoA.updateLocation(r3.id, 25.616, 85.12),
    ]);

    // Controlled interleaving: r0 moves outside 5km radius AFTER GEOSEARCH returns, BEFORE getLatestLocationsBatch
    let movedDuringSearch = false;
    const interleavedRepo = Object.create(repoA) as RiderLocationRepository;
    interleavedRepo.getLatestLocationsBatch = async (ids) => {
      if (!movedDuringSearch) {
        movedDuringSearch = true;
        await repoA.updateLocation(r0.id, 26.61, 85.12); // ~111 km away (outside 5km)
        await repoA.updateLocation(r2.id, 25.6105, 85.12); // moves closer than r1!
      }
      return repoA.getLatestLocationsBatch(ids);
    };
    const interleavedSearch = new RiderSearchService({ locationRepository: interleavedRepo });
    const interleavedResults = await interleavedSearch.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      radiusKm: 5,
      limit: 4,
    });
    expect(interleavedResults.map((c) => c.riderId)).toEqual([r2.id, r1.id, r3.id]);
    expect(interleavedResults.every((c) => c.distanceMeters <= 5_000)).toBe(true);

    // Move r0 back inside as closest for L5 capacity race
    await repoA.updateLocation(r0.id, 25.6101, 85.12);

    // L5: Reserve & accept slot for r0 -> disappears; release -> reappears
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'l5-cap-order')
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }] });
    const oid = (orderRes.body as { id: string }).id;
    await dbClient.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = total_paise WHERE id = $1::uuid`,
      [oid],
    );
    await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [oid]);
    await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [oid]);

    const offRes = await dbClient.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
      [oid, r0.id],
    );
    const offerId = must(offRes.rows[0], 'off').id;

    let candidates = await searchA.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 4,
    });
    expect(candidates.some((c) => c.riderId === r0.id)).toBe(false);

    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      offerId,
    ]);
    candidates = await searchA.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 4,
    });
    expect(candidates.some((c) => c.riderId === r0.id)).toBe(false);

    await dbClient.query(
      `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED' WHERE id = $1::uuid`,
      [offerId],
    );
    candidates = await searchA.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 4,
    });
    expect(candidates[0]?.riderId).toBe(r0.id);
    expect(candidates[0]?.availableSlots).toBe(1);
  });
});
