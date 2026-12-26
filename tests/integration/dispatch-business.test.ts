import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { buildBullMqPrefix } from '../../src/infrastructure/queue/dispatch-job.schemas.js';
import {
  closeRedisClient,
  ensureRedisConnected,
  getRedisClient,
} from '../../src/infrastructure/redis/redis-client.js';
import { DispatchScheduleRepository } from '../../src/modules/dispatch/dispatch-schedule.repository.js';
import { DispatchPublisher } from '../../src/modules/dispatch/dispatch.publisher.js';
import { DispatchReconciler } from '../../src/modules/dispatch/dispatch.reconciler.js';
import { DispatchRepository } from '../../src/modules/dispatch/dispatch.repository.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import { DispatchWorkerRunner } from '../../src/modules/dispatch/dispatch.worker.js';
import { createBusinessDispatchProcessor } from '../../src/modules/dispatch/dispatch.processor.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { OrderRepository } from '../../src/modules/orders/order.repository.js';
import { OrderService } from '../../src/modules/orders/order.service.js';
import { createRiderRedisKeys } from '../../src/infrastructure/redis/redis-keys.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderSearchService } from '../../src/modules/riders/rider-search.service.js';
import { AppError } from '../../src/shared/errors/app-error.js';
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
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  obliterateIsolatedBullMqQueue,
  removeIsolatedRedisNamespaceKeys,
} from '../database/helpers/test-redis.js';

describe('Business Dispatch Engine D1-D8, D13-D22, D27-D35, D37-D38, Recovery & READY Publication (tomato_live_test)', () => {
  let dbClient: Client;
  const redisPrefix = `tl-test-dbiz-${randomUUID().slice(0, 8)}`;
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
      policy: {
        offerTtlMs: 30_000,
        candidateLimit: 5,
        noRiderRetryMs: 2_000,
        contentionRetryMs: 500,
        locationFailureRetryMs: 5_000,
      },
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

  async function seedReadyOrder(options: { totalPaise?: number } = {}) {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const orderId = await createPlacedOrder(dbClient, customerId, restaurantId, {
      totalPaise: options.totalPaise ?? 20_000,
    });
    await markOrderPaid(dbClient, orderId, options.totalPaise ?? 20_000);
    await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [orderId]);
    await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [orderId]);
    return { customerId, restaurantId, orderId };
  }

  it('D1-D5: selects nearest eligible rider, skips full/offline/out-of-radius riders, and enforces invariants', async () => {
    const { orderId } = await seedReadyOrder();

    // Restaurant fixture is at (12.972, 77.595)
    const riderFull = await createRider(dbClient, 1, 'RiderFull');
    const riderOffline = await createRider(dbClient, 2, 'RiderOffline');
    const riderFarOutside = await createRider(dbClient, 2, 'RiderOutOfRadius');
    const riderNearEligible = await createRider(dbClient, 2, 'RiderNear');
    const riderFurtherEligible = await createRider(dbClient, 2, 'RiderFurther');

    // Fill riderFull capacity using a separate READY order + offer
    const blockerOrder = await seedReadyOrder();
    await createPendingOffer(dbClient, blockerOrder.orderId, riderFull, { ttlMs: 30_000 });

    // Place riderFull closest (12.9721, 77.595), riderOffline next (12.9722, 77.595),
    // riderNearEligible at (12.973, 77.595), riderFurtherEligible at (12.978, 77.595),
    // riderFarOutside > 5km away at (13.07, 77.595)
    await Promise.all([
      locationRepo.updateLocation(riderFull, 12.9721, 77.595),
      locationRepo.updateLocation(riderOffline, 12.9722, 77.595),
      locationRepo.updateLocation(riderNearEligible, 12.973, 77.595),
      locationRepo.updateLocation(riderFurtherEligible, 12.978, 77.595),
      locationRepo.updateLocation(riderFarOutside, 13.07, 77.595),
    ]);

    // Make riderOffline stale (>= 60s)
    const redis = await ensureRedisConnected(getRedisClient());
    const keys = locationRepo.getKeys();
    const staleMs = Date.now() - 65_000;
    await redis.zadd(keys.lastSeenKey, staleMs, riderOffline);
    await redis.hset(keys.locationKey(riderOffline), 'last_seen_ms', String(staleMs));

    const res = await dispatchService.dispatchOrder(orderId);
    expect(res.outcome).toBe('OFFER_CREATED');
    if (res.outcome === 'OFFER_CREATED') {
      expect(res.riderId).toBe(riderNearEligible);
      expect(res.dispatchRound).toBe(0);
    }

    const offerRows = await dbClient.query<{
      rider_id: string;
      status: string;
      holds_slot: boolean | null;
      ttl_ms: number;
    }>(
      `SELECT rider_id, status, holds_slot, ttl_ms FROM dispatch_offers WHERE order_id = $1::uuid`,
      [orderId],
    );
    expect(offerRows.rows).toHaveLength(1);
    expect(offerRows.rows[0]?.rider_id).toBe(riderNearEligible);
    expect(offerRows.rows[0]?.status).toBe('PENDING');
    expect(offerRows.rows[0]?.holds_slot).toBe(true);
    expect(offerRows.rows[0]?.ttl_ms).toBe(30_000);

    const riderRow = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [riderNearEligible],
    );
    expect(riderRow.rows[0]).toEqual({ reserved: 1, active_load: 0 });

    const events = await dbClient.query<{ type: string }>(
      `SELECT type FROM order_events WHERE order_id = $1::uuid`,
      [orderId],
    );
    expect(events.rows.map((e) => e.type)).toEqual(['OFFER_CREATED']);

    await assertAllInvariantsHold(dbClient);
  });

  it('D6-D8, D37-D38: schedules retry when no rider is available, dispatches once online/free, and shares rider capacity', async () => {
    const o1 = await seedReadyOrder();
    const o2 = await seedReadyOrder();
    const riderId = await createRider(dbClient, 2, 'Cap2Rider');

    // D6: No rider online -> READY with future next_dispatch_at, no repetitive OrderEvent
    const rNoRider = await dispatchService.dispatchOrder(o1.orderId);
    expect(rNoRider.outcome).toBe('RETRY_SCHEDULED');
    if (rNoRider.outcome === 'RETRY_SCHEDULED') {
      expect(rNoRider.reason).toBe('NO_ELIGIBLE_RIDER');
      expect(rNoRider.nextDispatchAt).not.toBeNull();
    }
    const orderRow = await dbClient.query<{ status: string; next_dispatch_at: Date | null }>(
      `SELECT status, next_dispatch_at FROM orders WHERE id = $1::uuid`,
      [o1.orderId],
    );
    expect(orderRow.rows[0]?.status).toBe('READY');
    expect(orderRow.rows[0]?.next_dispatch_at).not.toBeNull();
    const eventsAfterRetry = await dbClient.query<{ type: string; data: unknown }>(
      `SELECT type, data FROM order_events WHERE order_id = $1::uuid`,
      [o1.orderId],
    );
    expect(eventsAfterRetry.rows).toHaveLength(1);
    expect(eventsAfterRetry.rows[0]?.type).toBe('DISPATCH_WAITING');
    expect(eventsAfterRetry.rows[0]?.data).toEqual({
      reason: 'NO_ELIGIBLE_RIDER',
      search_truncated: false,
    });

    // Clear schedule and bring rider online -> D7 & D38: both orders share rider up to capacity 2
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1::uuid`,
      [o1.orderId],
    );
    await locationRepo.updateLocation(riderId, 12.9721, 77.595);

    const d1 = await dispatchService.dispatchOrder(o1.orderId);
    const d2 = await dispatchService.dispatchOrder(o2.orderId);
    expect(d1.outcome).toBe('OFFER_CREATED');
    expect(d2.outcome).toBe('OFFER_CREATED');

    // D8 & D37: Third order sees rider full -> RETRY_SCHEDULED; once o1 offer expires/cancels, o3 dispatches
    const o3 = await seedReadyOrder();
    const d3Full = await dispatchService.dispatchOrder(o3.orderId);
    expect(d3Full.outcome).toBe('RETRY_SCHEDULED');

    await dbClient.query(
      `UPDATE dispatch_offers SET status = 'REJECTED' WHERE order_id = $1::uuid AND holds_slot IS TRUE`,
      [o1.orderId],
    );
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1::uuid`,
      [o3.orderId],
    );
    const d3Free = await dispatchService.dispatchOrder(o3.orderId);
    expect(d3Free.outcome).toBe('OFFER_CREATED');
    await assertAllInvariantsHold(dbClient);
  });

  it('Part 1 (7B.1): enforces fair A->B->C->A->B->C rotation, offline/full transitions, newly online rider, and >candidateLimit rotation', async () => {
    const shortService = new DispatchService({
      repository: dispatchRepo,
      riderSearchService: searchService,
      policy: { offerTtlMs: 1_000, candidateLimit: 5 },
    });

    // 1. Three continuously eligible riders -> A, B, C, A, B, C across 6 offers
    const { orderId: rotOrder } = await seedReadyOrder();
    const rA = await createRider(dbClient, 2, 'RotA');
    const rB = await createRider(dbClient, 2, 'RotB');
    const rC = await createRider(dbClient, 2, 'RotC');
    await locationRepo.updateLocation(rA, 12.9721, 77.595); // nearest
    await locationRepo.updateLocation(rB, 12.9725, 77.595); // 2nd
    await locationRepo.updateLocation(rC, 12.973, 77.595); // 3rd

    const pickedSeq: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 1_100));
      }
      const res = await shortService.dispatchOrder(rotOrder);
      expect(res.outcome).toBe('OFFER_CREATED');
      if (res.outcome === 'OFFER_CREATED') {
        pickedSeq.push(res.riderId);
      }
    }
    expect(pickedSeq).toEqual([rA, rB, rC, rA, rB, rC]);

    // 2. Rider B goes offline mid-rotation -> skipped (next after C is A; after A is C)
    await new Promise((r) => setTimeout(r, 1_100));
    // Make rB stale (>60s) using exact RiderRedisKeys
    const staleMs = Date.now() - 65_000;
    const rKeys = createRiderRedisKeys(redisPrefix);
    const redisConn = await ensureRedisConnected(getRedisClient());
    await redisConn.zadd(rKeys.lastSeenKey, staleMs, rB);
    await redisConn.hset(rKeys.locationKey(rB), 'updated_at_ms', String(staleMs));

    const afterOffline = await shortService.dispatchOrder(rotOrder);
    expect(afterOffline.outcome).toBe('OFFER_CREATED');
    if (afterOffline.outcome === 'OFFER_CREATED') {
      expect(afterOffline.riderId).toBe(rA);
    }

    // 3. Rider C becomes full (capacity 1 occupied) mid-rotation -> skipped
    const rCFullOrder = await seedReadyOrder();
    await dbClient.query(`UPDATE riders SET capacity = 1 WHERE id = $1::uuid`, [rC]);
    await createPendingOffer(dbClient, rCFullOrder.orderId, rC);
    await new Promise((r) => setTimeout(r, 1_100));
    const afterFull = await shortService.dispatchOrder(rotOrder);
    expect(afterFull.outcome).toBe('OFFER_CREATED');
    // Only rA is eligible now (single eligible rider fallback -> no starvation)
    if (afterFull.outcome === 'OFFER_CREATED') {
      expect(afterFull.riderId).toBe(rA);
    }

    // 4. Newly online & previously unattempted rider D -> picked immediately
    const rD = await createRider(dbClient, 2, 'RotD');
    await locationRepo.updateLocation(rD, 12.974, 77.595);
    await new Promise((r) => setTimeout(r, 1_100));
    const newlyOnline = await shortService.dispatchOrder(rotOrder);
    expect(newlyOnline.outcome).toBe('OFFER_CREATED');
    if (newlyOnline.outcome === 'OFFER_CREATED') {
      expect(newlyOnline.riderId).toBe(rD);
    }

    await assertAllInvariantsHold(dbClient);
  });

  it('Part 1b (7B.1): rotates fairly across > candidateLimit attempted riders outside the first page', async () => {
    const shortService = new DispatchService({
      repository: dispatchRepo,
      riderSearchService: searchService,
      policy: { offerTtlMs: 1_000, candidateLimit: 5 },
    });

    // Attempted riders > candidateLimit (5): 7 riders all attempted, 7th (farthest) offered longest ago -> selected
    const { orderId: pageRotOrder } = await seedReadyOrder();
    const sevenRiders = await Promise.all(
      Array.from({ length: 7 }, (_, idx) => createRider(dbClient, 2, `PageRot${String(idx)}`)),
    );
    await Promise.all(
      sevenRiders.map((rid, idx) =>
        locationRepo.updateLocation(rid, 12.97201 + idx * 0.0002, 77.595),
      ),
    );
    // Insert PENDING offers with sevenRiders[6] (farthest) first so DB clock_timestamp() is genuinely oldest
    const insertOrder = [6, 0, 1, 2, 3, 4, 5];
    for (let round = 0; round < insertOrder.length; round += 1) {
      const idx = must(insertOrder[round]);
      const rid = must(sevenRiders[idx]);
      const inserted = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms)
         VALUES ($1::uuid, $2::uuid, $3, 1, 100, 1000)
         RETURNING id`,
        [pageRotOrder, rid, round],
      );
      await dbClient.query(`UPDATE dispatch_offers SET status = 'REJECTED' WHERE id = $1::uuid`, [
        must(inserted.rows[0]).id,
      ]);
      if (round === 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    await dbClient.query(`UPDATE orders SET dispatch_round = 7 WHERE id = $1::uuid`, [
      pageRotOrder,
    ]);
    const pageRotRes = await shortService.dispatchOrder(pageRotOrder);
    expect(pageRotRes.outcome).toBe('OFFER_CREATED');
    if (pageRotRes.outcome === 'OFFER_CREATED') {
      expect(pageRotRes.riderId).toBe(sevenRiders[6]);
    }

    await assertAllInvariantsHold(dbClient);
  });

  it('Part 2 (F10/F11): classifies fallback Redis failure as LOCATION_UNAVAILABLE and returns STALE_OR_CLAIMED when T3 is stale', async () => {
    const { orderId: f10Order } = await seedReadyOrder();
    const f10R1 = await createRider(dbClient, 1, 'F10R1');
    const f10R2 = await createRider(dbClient, 1, 'F10R2');
    await locationRepo.updateLocation(f10R1, 12.9721, 77.595);
    await locationRepo.updateLocation(f10R2, 12.9725, 77.595);

    // Fill f10R1 concurrently between search and T2, and throw LOCATION_SERVICE_UNAVAILABLE on revalidation of f10R2
    const blockerOrder = await seedReadyOrder();
    const f10Repo = Object.create(dispatchRepo) as DispatchRepository;
    f10Repo.reserveOfferForCandidate = async (input) => {
      if (input.riderId === f10R1) {
        await createPendingOffer(dbClient, blockerOrder.orderId, f10R1);
      }
      return dispatchRepo.reserveOfferForCandidate(input);
    };
    const f10Search = Object.create(searchService) as RiderSearchService;
    f10Search.revalidateCandidateForPickup = () =>
      Promise.reject(
        new AppError({
          statusCode: 503,
          code: 'LOCATION_SERVICE_UNAVAILABLE',
          message: 'Simulated Redis outage during fallback revalidation',
        }),
      );

    const f10Service = new DispatchService({
      repository: f10Repo,
      riderSearchService: f10Search,
    });
    const f10Res = await f10Service.dispatchOrder(f10Order);
    expect(f10Res.outcome).toBe('RETRY_SCHEDULED');
    if (f10Res.outcome === 'RETRY_SCHEDULED') {
      expect(f10Res.reason).toBe('LOCATION_UNAVAILABLE');
      expect(f10Res.nextDispatchAt).toBeInstanceOf(Date);
    }

    // F11: Initial search fails with LOCATION_SERVICE_UNAVAILABLE, but order is cancelled/claimed/version-bumped before T3
    const makeDownSearch = () => {
      const s = Object.create(searchService) as RiderSearchService;
      s.findNearestEligibleRidersWithMeta = () =>
        Promise.reject(
          new AppError({
            statusCode: 503,
            code: 'LOCATION_SERVICE_UNAVAILABLE',
            message: 'Simulated Redis outage',
          }),
        );
      return s;
    };

    // Case 1: Cancelled before T3
    const { orderId: cancT3 } = await seedReadyOrder();
    const cancRepo = Object.create(dispatchRepo) as DispatchRepository;
    cancRepo.scheduleDispatchRetry = async (input) => {
      await dbClient.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'f11', cancelled_by_role = 'CUSTOMER' WHERE id = $1::uuid`,
        [cancT3],
      );
      return dispatchRepo.scheduleDispatchRetry(input);
    };
    const cancT3Res = await new DispatchService({
      repository: cancRepo,
      riderSearchService: makeDownSearch(),
    }).dispatchOrder(cancT3);
    expect(cancT3Res.outcome).toBe('STALE_OR_CLAIMED');

    // Case 2: Claimed before T3
    const { orderId: claimedT3 } = await seedReadyOrder();
    const claimRider = await createRider(dbClient, 2, 'ClaimT3');
    const claimRepo = Object.create(dispatchRepo) as DispatchRepository;
    claimRepo.scheduleDispatchRetry = async (input) => {
      await createPendingOffer(dbClient, claimedT3, claimRider);
      return dispatchRepo.scheduleDispatchRetry(input);
    };
    const claimT3Res = await new DispatchService({
      repository: claimRepo,
      riderSearchService: makeDownSearch(),
    }).dispatchOrder(claimedT3);
    expect(claimT3Res.outcome).toBe('STALE_OR_CLAIMED');

    // Case 3: Version bumped before T3
    const { orderId: verT3 } = await seedReadyOrder();
    const verRepo = Object.create(dispatchRepo) as DispatchRepository;
    verRepo.scheduleDispatchRetry = async (input) => {
      await dbClient.query(`UPDATE orders SET version = version + 1 WHERE id = $1::uuid`, [verT3]);
      return dispatchRepo.scheduleDispatchRetry(input);
    };
    const verT3Res = await new DispatchService({
      repository: verRepo,
      riderSearchService: makeDownSearch(),
    }).dispatchOrder(verT3);
    expect(verT3Res.outcome).toBe('STALE_OR_CLAIMED');

    await assertAllInvariantsHold(dbClient);
  });

  it('D13-D22, D27-D31, D35: handles existing claims, terminal statuses, expiry rotation, single-rider fallback, orphan recovery, rollbacks, and Redis failure', async () => {
    const { orderId } = await seedReadyOrder();
    const riderA = await createRider(dbClient, 2, 'RiderA');
    const riderB = await createRider(dbClient, 2, 'RiderB');
    await locationRepo.updateLocation(riderA, 12.9721, 77.595); // closer
    await locationRepo.updateLocation(riderB, 12.974, 77.595); // farther

    // First offer goes to RiderA
    const first = await dispatchService.dispatchOrder(orderId);
    expect(first.outcome).toBe('OFFER_CREATED');
    if (first.outcome === 'OFFER_CREATED') {
      expect(first.riderId).toBe(riderA);
    }

    // D13: Unexpired pending offer prevents redispatch
    const dup = await dispatchService.dispatchOrder(orderId);
    expect(dup.outcome).toBe('ACTIVE_OFFER_EXISTS');

    // Simulate RiderA offer expired by inserting a 1s-TTL offer on another order or using short TTL service
    const shortService = new DispatchService({
      repository: dispatchRepo,
      riderSearchService: searchService,
      policy: { offerTtlMs: 1_000 },
    });
    const expOrder = await seedReadyOrder();
    const rExp1 = await shortService.dispatchOrder(expOrder.orderId);
    expect(rExp1.outcome).toBe('OFFER_CREATED');
    await new Promise((r) => setTimeout(r, 1_100));

    // D18 & D19: Expiry releases RiderA capacity once, advances dispatch_round, and rotates to RiderB
    const rExp2 = await shortService.dispatchOrder(expOrder.orderId);
    expect(rExp2.outcome).toBe('OFFER_CREATED');
    if (rExp2.outcome === 'OFFER_CREATED') {
      expect(rExp2.riderId).toBe(riderB);
      expect(rExp2.dispatchRound).toBe(1);
      expect(rExp2.expiredPreviousOfferId).toBeTruthy();
    }

    // D21 & D22: If RiderB also expires and both A & B were attempted, rotation still succeeds without permanent starvation
    await new Promise((r) => setTimeout(r, 1_100));
    const rExp3 = await shortService.dispatchOrder(expOrder.orderId);
    expect(rExp3.outcome).toBe('OFFER_CREATED');
    if (rExp3.outcome === 'OFFER_CREATED') {
      // Avoids immediate repeat of RiderB -> picks RiderA
      expect(rExp3.riderId).toBe(riderA);
      expect(rExp3.dispatchRound).toBe(2);
    }

    // D35: Exclude > page size: mark 6 closest fresh riders as attempted -> 7th rider is still found
    const pageOrder = await seedReadyOrder();
    const extraRiders = await Promise.all(
      Array.from({ length: 7 }, (_, i) => createRider(dbClient, 2, `PageRider${String(i)}`)),
    );
    for (let i = 0; i < extraRiders.length; i += 1) {
      const rid = must(extraRiders[i]);
      await locationRepo.updateLocation(rid, 12.97201 + i * 0.0001, 77.595);
    }
    // Mark first 6 extraRiders as REJECTED on pageOrder (6 > candidateLimit=5)
    for (const rid of extraRiders.slice(0, 6)) {
      await dbClient.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms)
         VALUES ($1::uuid, $2::uuid, 0, 1, 100, 1000)`,
        [pageOrder.orderId, rid],
      );
      await dbClient.query(
        `UPDATE dispatch_offers SET status = 'REJECTED' WHERE order_id = $1::uuid AND rider_id = $2::uuid AND holds_slot IS TRUE`,
        [pageOrder.orderId, rid],
      );
    }
    const resPage = await dispatchService.dispatchOrder(pageOrder.orderId);
    expect(resPage.outcome).toBe('OFFER_CREATED');
    if (resPage.outcome === 'OFFER_CREATED') {
      expect(resPage.riderId).toBe(extraRiders[6]);
    }

    // D14: ACCEPTED assignment prevents redispatch
    const acceptedOrder = await seedReadyOrder();
    const accOff = await createPendingOffer(dbClient, acceptedOrder.orderId, must(extraRiders[0]));
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      accOff.offerId,
    ]);
    expect((await dispatchService.dispatchOrder(acceptedOrder.orderId)).outcome).toBe(
      'ALREADY_ASSIGNED',
    );

    // D15-D17: Cancelled, Picked-up, Delivered orders cannot receive an offer
    const cancOrder = await seedReadyOrder();
    await dbClient.query(
      `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'test', cancelled_by_role = 'CUSTOMER' WHERE id = $1::uuid`,
      [cancOrder.orderId],
    );
    expect((await dispatchService.dispatchOrder(cancOrder.orderId)).outcome).toBe(
      'NOT_DISPATCHABLE',
    );

    await dbClient.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1::uuid`, [
      acceptedOrder.orderId,
    ]);
    expect((await dispatchService.dispatchOrder(acceptedOrder.orderId)).outcome).toBe(
      'NOT_DISPATCHABLE',
    );

    await dbClient.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1::uuid`, [
      accOff.offerId,
    ]);
    await dbClient.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1::uuid`, [
      acceptedOrder.orderId,
    ]);
    expect((await dispatchService.dispatchOrder(acceptedOrder.orderId)).outcome).toBe(
      'NOT_DISPATCHABLE',
    );

    // D27: Missing order handled safely
    expect((await dispatchService.dispatchOrder(randomUUID())).outcome).toBe('NOT_FOUND');

    // D28: Orphan READY order (next_dispatch_at IS NULL, no active claim) is recovered
    const orphanOrder = await seedReadyOrder();
    await dbClient.query(`UPDATE orders SET next_dispatch_at = NULL WHERE id = $1::uuid`, [
      orphanOrder.orderId,
    ]);
    expect((await dispatchService.dispatchOrder(orphanOrder.orderId)).outcome).toBe(
      'OFFER_CREATED',
    );

    // D29 & D30: Event insertion failure rolls back T2 (offer creation) and T1 (offer expiration) completely
    let failMode: 'none' | 'create' | 'expire' = 'create';
    const faultyRepo = new DispatchRepository({
      prisma: getPrismaClient(),
      faultHooks: {
        onBeforeOfferCreateEvent: () => {
          if (failMode === 'create') {
            return Promise.reject(new Error('Injected T2 event failure'));
          }
          return Promise.resolve();
        },
        onBeforeOfferExpireEvent: () => {
          if (failMode === 'expire') {
            return Promise.reject(new Error('Injected T1 expire event failure'));
          }
          return Promise.resolve();
        },
      },
    });
    const faultyService = new DispatchService({
      repository: faultyRepo,
      riderSearchService: searchService,
      policy: { offerTtlMs: 1_000 },
    });
    const rbOrder = await seedReadyOrder();
    await expect(faultyService.dispatchOrder(rbOrder.orderId)).rejects.toThrow(
      'Injected T2 event failure',
    );
    const rbOffers = await dbClient.query(
      `SELECT id FROM dispatch_offers WHERE order_id = $1::uuid`,
      [rbOrder.orderId],
    );
    expect(rbOffers.rows).toHaveLength(0);

    failMode = 'none';
    expect((await faultyService.dispatchOrder(rbOrder.orderId)).outcome).toBe('OFFER_CREATED');
    await new Promise((r) => setTimeout(r, 1_100));
    failMode = 'expire';
    await expect(faultyService.dispatchOrder(rbOrder.orderId)).rejects.toThrow(
      'Injected T1 expire event failure',
    );
    const stillPending = await dbClient.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE order_id = $1::uuid`,
      [rbOrder.orderId],
    );
    expect(stillPending.rows[0]?.status).toBe('PENDING');

    // D31: Redis outage during search does not create invalid offer and schedules retry
    const downRepo = new RiderLocationRepository({
      keyPrefix: redisPrefix,
      redis: {
        status: 'ready',
        call: () => Promise.reject(new Error('Simulated Redis outage')),
      } as never,
    });
    const downDispatch = new DispatchService({
      repository: dispatchRepo,
      riderSearchService: new RiderSearchService({ locationRepository: downRepo }),
    });
    const redisDownOrder = await seedReadyOrder();
    const downRes = await downDispatch.dispatchOrder(redisDownOrder.orderId);
    expect(downRes.outcome).toBe('RETRY_SCHEDULED');
    if (downRes.outcome === 'RETRY_SCHEDULED') {
      expect(downRes.reason).toBe('LOCATION_UNAVAILABLE');
    }

    await assertAllInvariantsHold(dbClient);
  });

  it('Part 5 & D32-D34 + Recovery Scenarios A-D: READY post-commit publication, idempotency, worker restart & crash recovery', async () => {
    const keyPrefix = `tl-test-recov-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);

    // Create actors via HTTP
    const appNoPub = createApp({
      evalOptions: { enableEvalActors: true },
      orderOptions: { orderService: new OrderService({ dispatchPublisher: null }) },
    });
    const evalRes = await request(appNoPub)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.972, lng: 77.595 },
        rider_capacity: 2,
      });
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);
    const rider1 = must(actors.riders[0]);
    const rider2 = must(actors.riders[1]);

    await Promise.all([
      locationRepo.updateLocation(rider1.id, 12.9721, 77.595),
      locationRepo.updateLocation(rider2.id, 12.973, 77.595),
    ]);

    const menuRes = await request(appNoPub)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const itemId = must((menuRes.body as { items: Array<{ id: string }> }).items[0]).id;

    // Helper to create & pay & accept order via HTTP
    async function createAcceptedOrder(key: string): Promise<string> {
      const oRes = await request(appNoPub)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', key)
        .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }] });
      const oid = (oRes.body as { id: string }).id;
      const totRes = await dbClient.query<{ total_paise: number }>(
        `SELECT total_paise FROM orders WHERE id = $1::uuid`,
        [oid],
      );
      await markOrderPaid(dbClient, oid, must(totRes.rows[0]).total_paise);
      await request(appNoPub)
        .post(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' });
      return oid;
    }

    // Scenario A & D33: Worker stopped when READY commits -> no inline dispatch; starting worker + reconciler dispatches it
    const orderA = await createAcceptedOrder('scen-a');
    const readyARes = await request(appNoPub)
      .post(`/api/orders/${orderA}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyARes.status).toBe(200);
    expect(
      (await dbClient.query(`SELECT id FROM dispatch_offers WHERE order_id = $1::uuid`, [orderA]))
        .rows,
    ).toHaveLength(0);

    // D34: Repeated READY request does not duplicate READY OrderEvent
    const readyARepeat = await request(appNoPub)
      .post(`/api/orders/${orderA}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyARepeat.status).toBe(200);
    expect(
      (
        await dbClient.query(
          `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'ORDER_READY'`,
          [orderA],
        )
      ).rows,
    ).toHaveLength(1);

    // Scenario B & D32: Immediate publication failure does not fail committed READY; reconciler recovers it
    const failingPub = {
      publishDispatchJobBestEffort: () =>
        Promise.resolve({
          accepted: false,
          queueName: 'tl-dispatch',
          deduplicationId: 'order-x',
          errorName: 'RedisDown',
          message: 'down',
        }),
    } as unknown as DispatchPublisher;
    const appFailingPub = createApp({
      orderOptions: { orderService: new OrderService({ dispatchPublisher: failingPub }) },
    });
    const orderB = await createAcceptedOrder('scen-b');
    const readyBRes = await request(appFailingPub)
      .post(`/api/orders/${orderB}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyBRes.status).toBe(200);

    // Rollback on status update does NOT publish
    let publishCallsOnRollback = 0;
    const spyPub = {
      publishDispatchJobBestEffort: () => {
        publishCallsOnRollback += 1;
        return Promise.resolve({
          accepted: true,
          queueName: 'tl-dispatch',
          jobId: '1',
          deduplicationId: 'order-x',
        });
      },
    } as unknown as DispatchPublisher;
    const rollbackOrderSvc = new OrderService({
      repository: new OrderRepository({
        faultHooks: {
          onBeforeLifecycleEventInsert: () =>
            Promise.reject(new Error('Injected lifecycle rollback')),
        },
      }),
      dispatchPublisher: spyPub,
    });
    const orderRollback = await createAcceptedOrder('scen-rb');
    await expect(
      rollbackOrderSvc.updateOrderStatus(
        orderRollback,
        { status: 'READY' },
        {
          id: restaurant.id,
          role: 'RESTAURANT',
          displayName: 'Eval Restaurant',
          jti: randomUUID(),
        },
      ),
    ).rejects.toThrow('Injected lifecycle rollback');
    expect(publishCallsOnRollback).toBe(0);

    // Start real publisher, worker, and reconciler -> recovers orderA and orderB
    const realPub = new DispatchPublisher({ prefix: bullPrefix });
    const worker = new DispatchWorkerRunner({
      prefix: bullPrefix,
      processor: createBusinessDispatchProcessor({ dispatchService }),
    });
    const reconciler = new DispatchReconciler({
      publisher: realPub,
      scheduleRepository: new DispatchScheduleRepository({ prisma: getPrismaClient() }),
      intervalMs: 250,
    });

    try {
      await worker.start();
      await reconciler.tick();

      const waitOffers = async (oid: string, minCount = 1) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const r = await dbClient.query(
            `SELECT id FROM dispatch_offers WHERE order_id = $1::uuid`,
            [oid],
          );
          if (r.rows.length >= minCount) return;
          await new Promise((res) => setTimeout(res, 40));
        }
        throw new Error(`Timed out waiting for offer on ${oid}`);
      };

      await Promise.all([waitOffers(orderA), waitOffers(orderB)]);

      // Free rider1/rider2 capacity from orderA & orderB cleanly before Scenario C
      await dbClient.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED' WHERE order_id IN ($1::uuid, $2::uuid) AND holds_slot IS TRUE`,
        [orderA, orderB],
      );
      await dbClient.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'cleanup', cancelled_by_role = 'ADMIN' WHERE id IN ($1::uuid, $2::uuid)`,
        [orderA, orderB],
      );

      // Scenario C (Part 11): Offer expires while worker and reconciler are stopped -> startup reconciliation recovers it
      const orderC = await createAcceptedOrder('scen-c');
      const shortDispatchService = new DispatchService({
        repository: new DispatchRepository({ prisma: getPrismaClient() }),
        riderSearchService: searchService,
        policy: { offerTtlMs: 1_000 },
      });
      await request(appNoPub)
        .post(`/api/orders/${orderC}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' });

      const cFirst = await shortDispatchService.dispatchOrder(orderC);
      expect(cFirst.outcome).toBe('OFFER_CREATED');
      if (cFirst.outcome !== 'OFFER_CREATED') throw new Error('Expected OFFER_CREATED');
      const cFirstOfferId = cFirst.offerId;
      const cFirstRiderId = cFirst.riderId;

      // Stop worker & reconciler, wait for 1s offer to expire while offline, then restart
      await reconciler.stop();
      await worker.stop();
      await new Promise((res) => setTimeout(res, 1_200));

      const worker2 = new DispatchWorkerRunner({
        prefix: bullPrefix,
        processor: createBusinessDispatchProcessor({ dispatchService: shortDispatchService }),
      });
      const reconciler2 = new DispatchReconciler({
        publisher: realPub,
        scheduleRepository: new DispatchScheduleRepository({ prisma: getPrismaClient() }),
        intervalMs: 250,
      });
      try {
        await worker2.start();
        await reconciler2.tick();
        reconciler2.start();
        await waitOffers(orderC, 2);

        const cExpired = await dbClient.query<{ status: string }>(
          `SELECT status FROM dispatch_offers WHERE id = $1::uuid`,
          [cFirstOfferId],
        );
        expect(cExpired.rows[0]?.status).toBe('EXPIRED');

        const cSecond = await dbClient.query<{ rider_id: string; dispatch_round: number }>(
          `SELECT rider_id, dispatch_round FROM dispatch_offers WHERE order_id = $1::uuid AND status = 'PENDING'`,
          [orderC],
        );
        expect(cSecond.rows).toHaveLength(1);
        expect(cSecond.rows[0]?.rider_id).not.toBe(cFirstRiderId);
        expect(cSecond.rows[0]?.dispatch_round).toBe(1);

        const r1Check = await dbClient.query<{ reserved: number }>(
          `SELECT reserved FROM riders WHERE id = $1::uuid`,
          [cFirstRiderId],
        );
        expect(r1Check.rows[0]?.reserved).toBe(0);
      } finally {
        await reconciler2.stop();
        await worker2.stop();
      }

      // Scenario D: Service-level replay and idempotency verification (not an OS-level process crash test)
      const orderD = await createAcceptedOrder('scen-d');
      await request(appNoPub)
        .post(`/api/orders/${orderD}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' });
      const d1 = await dispatchService.dispatchOrder(orderD);
      const d2Replay = await dispatchService.dispatchOrder(orderD);
      expect(d1.outcome).toBe('OFFER_CREATED');
      expect(d2Replay.outcome).toBe('ACTIVE_OFFER_EXISTS');

      await assertAllInvariantsHold(dbClient);
    } finally {
      await reconciler.stop();
      await worker.stop();
      await obliterateIsolatedBullMqQueue(realPub.getQueue(), keyPrefix);
      await realPub.close();
    }
  });

  it('Phase 15B.3 (1-9): persists deduplicated DISPATCH_WAITING events, handles concurrency/rollback, and hides from customer timeline', async () => {
    // 1. Five identical no-rider retries -> exactly 1 DISPATCH_WAITING event
    const o1 = await seedReadyOrder();
    for (let i = 0; i < 5; i += 1) {
      await dbClient.query(
        `UPDATE orders SET next_dispatch_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
        [o1.orderId],
      );
      const r = await dispatchService.dispatchOrder(o1.orderId);
      expect(r.outcome).toBe('RETRY_SCHEDULED');
    }
    const ev1 = await dbClient.query<{ type: string; data: unknown }>(
      `SELECT type, data FROM order_events WHERE order_id = $1::uuid ORDER BY id ASC`,
      [o1.orderId],
    );
    expect(ev1.rows).toHaveLength(1);
    expect(ev1.rows[0]?.data).toEqual({ reason: 'NO_ELIGIBLE_RIDER', search_truncated: false });

    // 2 & 6. Reason & searchTruncated changes -> distinct ordered events
    const o2 = await seedReadyOrder();
    const prep2 = await dispatchRepo.prepareOrderForDispatch(o2.orderId);
    expect(prep2.kind).toBe('READY_FOR_SELECTION');
    if (prep2.kind === 'READY_FOR_SELECTION') {
      await dispatchRepo.scheduleDispatchRetry({
        orderId: o2.orderId,
        expectedDispatchRound: prep2.dispatchRound,
        expectedVersion: prep2.version,
        delayMs: 2000,
        reason: 'NO_ELIGIBLE_RIDER',
        searchTruncated: false,
      });
      const prep2b = await dispatchRepo.prepareOrderForDispatch(o2.orderId);
      if (prep2b.kind === 'SCHEDULED_IN_FUTURE') {
        await dispatchRepo.scheduleDispatchRetry({
          orderId: o2.orderId,
          expectedDispatchRound: prep2b.dispatchRound,
          expectedVersion: prep2b.version,
          delayMs: 5000,
          reason: 'LOCATION_UNAVAILABLE',
          searchTruncated: false,
        });
        const prep2c = await dispatchRepo.prepareOrderForDispatch(o2.orderId);
        if (prep2c.kind === 'SCHEDULED_IN_FUTURE') {
          await dispatchRepo.scheduleDispatchRetry({
            orderId: o2.orderId,
            expectedDispatchRound: prep2c.dispatchRound,
            expectedVersion: prep2c.version,
            delayMs: 2000,
            reason: 'NO_ELIGIBLE_RIDER',
            searchTruncated: false,
          });
          const prep2d = await dispatchRepo.prepareOrderForDispatch(o2.orderId);
          if (prep2d.kind === 'SCHEDULED_IN_FUTURE') {
            await dispatchRepo.scheduleDispatchRetry({
              orderId: o2.orderId,
              expectedDispatchRound: prep2d.dispatchRound,
              expectedVersion: prep2d.version,
              delayMs: 2000,
              reason: 'NO_ELIGIBLE_RIDER',
              searchTruncated: true,
            });
          }
        }
      }
    }
    const ev2 = await dbClient.query<{ data: { reason: string; search_truncated: boolean } }>(
      `SELECT data FROM order_events WHERE order_id = $1::uuid AND type = 'DISPATCH_WAITING' ORDER BY id ASC`,
      [o2.orderId],
    );
    expect(ev2.rows.map((r) => r.data)).toEqual([
      { reason: 'NO_ELIGIBLE_RIDER', search_truncated: false },
      { reason: 'LOCATION_UNAVAILABLE', search_truncated: false },
      { reason: 'NO_ELIGIBLE_RIDER', search_truncated: false },
      { reason: 'NO_ELIGIBLE_RIDER', search_truncated: true },
    ]);

    // 3. Twenty concurrent dispatch attempts on one waiting order -> 1 DISPATCH_WAITING event
    const o3 = await seedReadyOrder();
    const concurrentRetries = await Promise.all(
      Array.from({ length: 20 }, () => dispatchService.dispatchOrder(o3.orderId)),
    );
    expect(concurrentRetries.some((r) => r.outcome === 'RETRY_SCHEDULED')).toBe(true);
    const ev3 = await dbClient.query(
      `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'DISPATCH_WAITING'`,
      [o3.orderId],
    );
    expect(ev3.rows).toHaveLength(1);

    // 4. Stale / claimed order produces no waiting event
    const staleRes = await dispatchRepo.scheduleDispatchRetry({
      orderId: o3.orderId,
      expectedDispatchRound: 99,
      expectedVersion: 99,
      delayMs: 2000,
      reason: 'RIDER_CONTENTION',
      searchTruncated: false,
    });
    expect(staleRes.kind).toBe('STALE_OR_CLAIMED');

    // 5. Offer expires -> new no-rider search -> new DISPATCH_WAITING event
    const o5 = await seedReadyOrder();
    const r5 = await createRider(dbClient, 1, 'ExpireWaitRider');
    const prep5 = await dispatchRepo.prepareOrderForDispatch(o5.orderId);
    expect(prep5.kind).toBe('READY_FOR_SELECTION');
    if (prep5.kind === 'READY_FOR_SELECTION') {
      const shortOffer = await dispatchRepo.reserveOfferForCandidate({
        orderId: o5.orderId,
        riderId: r5,
        expectedDispatchRound: prep5.dispatchRound,
        expectedVersion: prep5.version,
        candidateRank: 1,
        distanceMeters: 100,
        ttlMs: 1_000,
      });
      expect(shortOffer.kind).toBe('OFFER_CREATED');
    }
    await new Promise((r) => setTimeout(r, 1_100));
    await getRedisClient().del(
      locationRepo.getKeys().lastSeenKey,
      locationRepo.getKeys().locationKey(r5),
    );
    const afterExpire = await dispatchService.dispatchOrder(o5.orderId);
    expect(afterExpire.outcome).toBe('RETRY_SCHEDULED');
    const ev5 = await dbClient.query<{ type: string }>(
      `SELECT type FROM order_events WHERE order_id = $1::uuid ORDER BY id ASC`,
      [o5.orderId],
    );
    expect(ev5.rows.map((r) => r.type)).toEqual([
      'OFFER_CREATED',
      'OFFER_EXPIRED',
      'DISPATCH_WAITING',
    ]);

    // 8. DISPATCH_WAITING never leaks to customer timeline
    const { SupportRepository } = await import('../../src/modules/support/support.repository.js');
    const facts5 = await new SupportRepository().getOrderFacts(o5.orderId);
    expect(facts5?.timeline.some((t) => t.event_type === 'DISPATCH_WAITING')).toBe(false);
    expect(facts5?.latestDispatchWait?.reason).toBe('NO_ELIGIBLE_RIDER');

    await assertAllInvariantsHold(dbClient);
  });
});
