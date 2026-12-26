import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { buildBullMqPrefix } from '../../src/infrastructure/queue/dispatch-job.schemas.js';
import {
  closeRedisClient,
  ensureRedisConnected,
  getRedisClient,
} from '../../src/infrastructure/redis/redis-client.js';
import { createBusinessDispatchProcessor } from '../../src/modules/dispatch/dispatch.processor.js';
import { DispatchPublisher } from '../../src/modules/dispatch/dispatch.publisher.js';
import { DispatchRepository } from '../../src/modules/dispatch/dispatch.repository.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import { DispatchWorkerRunner } from '../../src/modules/dispatch/dispatch.worker.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderSearchService } from '../../src/modules/riders/rider-search.service.js';
import {
  createCustomer,
  createPendingOffer,
  createPlacedOrder,
  createRestaurant,
  createRider,
  markOrderPaid,
} from '../database/helpers/fixtures.js';
import { assertAllInvariantsHold } from '../database/helpers/invariants.js';
import {
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  obliterateIsolatedBullMqQueue,
  removeIsolatedRedisNamespaceKeys,
} from '../database/helpers/test-redis.js';

describe('Business Dispatch Concurrency & Stale Worker Races D9-D12, D20, D23-D26, D36, D39, D40 (tomato_live_test)', () => {
  let dbClient: Client;
  const redisPrefix = `tl-test-dconc-${randomUUID().slice(0, 8)}`;
  let locationRepo: RiderLocationRepository;
  let searchService: RiderSearchService;
  let dispatchRepo: DispatchRepository;
  let dispatchService: DispatchService;

  beforeAll(async () => {
    getVerifiedTestRedisConfig();
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    locationRepo = new RiderLocationRepository({ keyPrefix: redisPrefix });
    searchService = new RiderSearchService({ locationRepository: locationRepo });
    dispatchRepo = new DispatchRepository({ prisma: getPrismaClient() });
    dispatchService = new DispatchService({
      repository: dispatchRepo,
      riderSearchService: searchService,
    });
  });

  afterAll(async () => {
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, redisPrefix);
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, redisPrefix);
  });

  async function seedReadyOrder(customerId: string, restaurantId: string): Promise<string> {
    const orderId = await createPlacedOrder(dbClient, customerId, restaurantId, {
      totalPaise: 25_000,
    });
    await markOrderPaid(dbClient, orderId, 25_000);
    await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [orderId]);
    await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [orderId]);
    return orderId;
  }

  it('D9: 20 concurrent dispatch attempts for one order produce exactly 1 active claim and 1 OFFER_CREATED event', async () => {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const orderId = await seedReadyOrder(customerId, restaurantId);
    const riders = await Promise.all(
      Array.from({ length: 5 }, (_, i) => createRider(dbClient, 2, `R${String(i)}`)),
    );
    await Promise.all(
      riders.map((rid, idx) => locationRepo.updateLocation(rid, 12.972 + idx * 0.0005, 77.595)),
    );

    const results = await Promise.all(
      Array.from({ length: 20 }, () => dispatchService.dispatchOrder(orderId)),
    );
    const created = results.filter((r) => r.outcome === 'OFFER_CREATED');
    expect(created).toHaveLength(1);

    const offers = await dbClient.query(
      `SELECT id FROM dispatch_offers WHERE order_id = $1::uuid AND holds_slot IS TRUE`,
      [orderId],
    );
    expect(offers.rows).toHaveLength(1);

    const events = await dbClient.query(
      `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_CREATED'`,
      [orderId],
    );
    expect(events.rows).toHaveLength(1);
    await assertAllInvariantsHold(dbClient);
  });

  it('D10: 10 concurrent READY orders targeting 1 rider with capacity 2 produce at most 2 claims', async () => {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const riderId = await createRider(dbClient, 2, 'Cap2Single');
    await locationRepo.updateLocation(riderId, 12.9721, 77.595);

    const orderIds = await Promise.all(
      Array.from({ length: 10 }, () => seedReadyOrder(customerId, restaurantId)),
    );

    const results = await Promise.all(orderIds.map((oid) => dispatchService.dispatchOrder(oid)));
    const created = results.filter((r) => r.outcome === 'OFFER_CREATED');
    expect(created).toHaveLength(2);

    const riderRow = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [riderId],
    );
    expect(riderRow.rows[0]).toEqual({ reserved: 2, active_load: 0 });
    await assertAllInvariantsHold(dbClient);
  });

  it('D11, D12, D39: two concurrent BullMQ worker instances process distinct orders without double assignment', async () => {
    const keyPrefix = `tl-test-d11-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const riders = await Promise.all(
      Array.from({ length: 10 }, (_, i) => createRider(dbClient, 2, `WkrR${String(i)}`)),
    );
    await Promise.all(
      riders.map((rid, idx) => locationRepo.updateLocation(rid, 12.972 + idx * 0.0003, 77.595)),
    );

    const orderIds = await Promise.all(
      Array.from({ length: 10 }, () => seedReadyOrder(customerId, restaurantId)),
    );

    const pub = new DispatchPublisher({ prefix: bullPrefix });
    const baseProcessor = createBusinessDispatchProcessor({ dispatchService });
    const w1Orders: string[] = [];
    const w2Orders: string[] = [];
    let releaseFirstTwo!: () => void;
    let firstTwoCount = 0;
    const bothEntered = new Promise<void>((r) => {
      releaseFirstTwo = r;
    });

    const w1 = new DispatchWorkerRunner({
      prefix: bullPrefix,
      concurrency: 1,
      processor: async (data, ctx) => {
        w1Orders.push(data.orderId);
        if (firstTwoCount < 2) {
          firstTwoCount += 1;
          if (firstTwoCount === 2) releaseFirstTwo();
          await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 300))]);
        }
        return baseProcessor(data, ctx);
      },
    });
    const w2 = new DispatchWorkerRunner({
      prefix: bullPrefix,
      concurrency: 1,
      processor: async (data, ctx) => {
        w2Orders.push(data.orderId);
        if (firstTwoCount < 2) {
          firstTwoCount += 1;
          if (firstTwoCount === 2) releaseFirstTwo();
          await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 300))]);
        }
        return baseProcessor(data, ctx);
      },
    });
    await Promise.all([w1.start(), w2.start()]);

    try {
      // Publish duplicate jobs for each order across both workers
      await Promise.all(
        orderIds.flatMap((orderId) => [
          pub.publishDispatchJob({ orderId, source: 'ready' }),
          pub.publishDispatchJob({ orderId, source: 'reconcile' }),
        ]),
      );

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const res = await dbClient.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM dispatch_offers WHERE holds_slot IS TRUE`,
        );
        if (Number(res.rows[0]?.cnt ?? 0) === 10) break;
        await new Promise((r) => setTimeout(r, 40));
      }

      expect(w1Orders.length).toBeGreaterThanOrEqual(1);
      expect(w2Orders.length).toBeGreaterThanOrEqual(1);
      expect(new Set([...w1Orders, ...w2Orders]).size).toBe(10);

      const activeOffers = await dbClient.query<{ order_id: string }>(
        `SELECT order_id FROM dispatch_offers WHERE holds_slot IS TRUE`,
      );
      expect(activeOffers.rows).toHaveLength(10);
      expect(new Set(activeOffers.rows.map((r) => r.order_id)).size).toBe(10);
      await assertAllInvariantsHold(dbClient);
    } finally {
      await Promise.all([w1.stop(), w2.stop()]);
      await obliterateIsolatedBullMqQueue(pub.getQueue(), keyPrefix);
      await pub.close();
    }
  });

  it('Part 1 (7B.1): 6 concurrent expiry processors across 3 riders produce exactly 1 valid subsequent active offer', async () => {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const orderId = await seedReadyOrder(customerId, restaurantId);
    const r1 = await createRider(dbClient, 2, 'SixExp1');
    const r2 = await createRider(dbClient, 2, 'SixExp2');
    const r3 = await createRider(dbClient, 2, 'SixExp3');
    await Promise.all([
      locationRepo.updateLocation(r1, 12.9721, 77.595),
      locationRepo.updateLocation(r2, 12.9725, 77.595),
      locationRepo.updateLocation(r3, 12.973, 77.595),
    ]);

    await createPendingOffer(dbClient, orderId, r1, { ttlMs: 1_000 });
    await new Promise((r) => setTimeout(r, 1_100));

    const results = await Promise.all(
      Array.from({ length: 6 }, () => dispatchService.dispatchOrder(orderId)),
    );
    expect(results.filter((r) => r.outcome === 'OFFER_CREATED')).toHaveLength(1);
    const active = await dbClient.query<{ rider_id: string }>(
      `SELECT rider_id FROM dispatch_offers WHERE order_id = $1::uuid AND holds_slot IS TRUE`,
      [orderId],
    );
    expect(active.rows).toHaveLength(1);
    expect(active.rows[0]?.rider_id).toBe(r2);
    await assertAllInvariantsHold(dbClient);
  });

  it('D20: 10 concurrent expired-offer processors release capacity exactly once and advance round once', async () => {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const orderId = await seedReadyOrder(customerId, restaurantId);
    const riderId = await createRider(dbClient, 2, 'ExpConcurrent');
    await locationRepo.updateLocation(riderId, 12.9721, 77.595);

    await createPendingOffer(dbClient, orderId, riderId, { ttlMs: 1_000 });
    await new Promise((r) => setTimeout(r, 1_100));

    const results = await Promise.all(
      Array.from({ length: 10 }, () => dispatchService.dispatchOrder(orderId)),
    );
    const created = results.filter((r) => r.outcome === 'OFFER_CREATED');
    expect(created).toHaveLength(1);

    const expiredEvents = await dbClient.query(
      `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_EXPIRED'`,
      [orderId],
    );
    expect(expiredEvents.rows).toHaveLength(1);

    const orderRow = await dbClient.query<{ dispatch_round: number }>(
      `SELECT dispatch_round FROM orders WHERE id = $1::uuid`,
      [orderId],
    );
    expect(orderRow.rows[0]?.dispatch_round).toBe(1);
    await assertAllInvariantsHold(dbClient);
  });

  it('D23-D26, D36: handles capacity-full race between search & T2, cancellation race, stale round/version, and retry guard', async () => {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const r1 = await createRider(dbClient, 1, 'RaceR1');
    const r2 = await createRider(dbClient, 1, 'RaceR2');
    await locationRepo.updateLocation(r1, 12.9721, 77.595);
    await locationRepo.updateLocation(r2, 12.973, 77.595);

    // D23: r1 becomes full between search and T2 -> orchestrator falls back to r2!
    const blockerOrder = await seedReadyOrder(customerId, restaurantId);
    const raceOrder = await seedReadyOrder(customerId, restaurantId);

    let filledR1 = false;
    const raceRepo = Object.create(dispatchRepo) as DispatchRepository;
    raceRepo.reserveOfferForCandidate = async (input) => {
      if (!filledR1 && input.riderId === r1) {
        filledR1 = true;
        await createPendingOffer(dbClient, blockerOrder, r1, { ttlMs: 30_000 });
      }
      return dispatchRepo.reserveOfferForCandidate(input);
    };
    const raceDispatch = new DispatchService({
      repository: raceRepo,
      riderSearchService: searchService,
    });
    const d23Res = await raceDispatch.dispatchOrder(raceOrder);
    expect(d23Res.outcome).toBe('OFFER_CREATED');
    if (d23Res.outcome === 'OFFER_CREATED') {
      expect(d23Res.riderId).toBe(r2);
    }

    // D24: Cancellation between search and T2 -> NOT_DISPATCHABLE, no offer created
    const rRaceCanc = await createRider(dbClient, 2, 'RaceCanc');
    await locationRepo.updateLocation(rRaceCanc, 12.9722, 77.595);
    const cancOrder = await seedReadyOrder(customerId, restaurantId);
    const cancRepo = Object.create(dispatchRepo) as DispatchRepository;
    cancRepo.reserveOfferForCandidate = async (input) => {
      await dbClient.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'race', cancelled_by_role = 'CUSTOMER' WHERE id = $1::uuid`,
        [cancOrder],
      );
      return dispatchRepo.reserveOfferForCandidate(input);
    };
    const cancDispatch = new DispatchService({
      repository: cancRepo,
      riderSearchService: searchService,
    });
    expect((await cancDispatch.dispatchOrder(cancOrder)).outcome).toBe('NOT_DISPATCHABLE');

    // D25 & D26 & D36: Stale dispatch_round & same-round stale version rejected by T2 and T3
    const staleOrder = await seedReadyOrder(customerId, restaurantId);
    const r3 = await createRider(dbClient, 2, 'RaceR3');
    const prep = await dispatchRepo.prepareOrderForDispatch(staleOrder);
    expect(prep.kind).toBe('READY_FOR_SELECTION');
    if (prep.kind === 'READY_FOR_SELECTION') {
      // Stale round rejected
      const badRound = await dispatchRepo.reserveOfferForCandidate({
        orderId: staleOrder,
        riderId: r3,
        expectedDispatchRound: prep.dispatchRound + 1,
        expectedVersion: prep.version,
        candidateRank: 1,
        distanceMeters: 100,
        ttlMs: 30_000,
      });
      expect(badRound.kind).toBe('STALE_WORK');

      // Same-round T3 updates version -> stale T3 and stale T2 rejected
      const retry1 = await dispatchRepo.scheduleDispatchRetry({
        orderId: staleOrder,
        expectedDispatchRound: prep.dispatchRound,
        expectedVersion: prep.version,
        delayMs: 2_000,
        reason: 'NO_ELIGIBLE_RIDER',
        searchTruncated: false,
      });
      expect(retry1.kind).toBe('RETRY_SCHEDULED');

      const staleRetry = await dispatchRepo.scheduleDispatchRetry({
        orderId: staleOrder,
        expectedDispatchRound: prep.dispatchRound,
        expectedVersion: prep.version,
        delayMs: 5_000,
        reason: 'NO_ELIGIBLE_RIDER',
        searchTruncated: false,
      });
      expect(staleRetry.kind).toBe('STALE_OR_CLAIMED');

      const staleT2 = await dispatchRepo.reserveOfferForCandidate({
        orderId: staleOrder,
        riderId: r3,
        expectedDispatchRound: prep.dispatchRound,
        expectedVersion: prep.version,
        candidateRank: 1,
        distanceMeters: 100,
        ttlMs: 30_000,
      });
      expect(staleT2.kind).toBe('STALE_WORK');
    }

    await assertAllInvariantsHold(dbClient);
  });
});
