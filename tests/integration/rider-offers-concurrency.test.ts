import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import { DispatchRepository } from '../../src/modules/dispatch/dispatch.repository.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import { RiderSearchService } from '../../src/modules/riders/rider-search.service.js';
import {
  createPendingOffer,
  createPlacedOrder,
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
  removeIsolatedRedisNamespaceKeys,
} from '../database/helpers/test-redis.js';

describe('Rider Offer Concurrency & Race Suite RACE 1-10 (tomato_live_test)', () => {
  let dbClient: Client;
  let server: http.Server;
  let baseUrl: string;
  const redisPrefix = `tl-test-offrace-${randomUUID().slice(0, 8)}`;
  let locationRepo: RiderLocationRepository;
  let dispatchService: DispatchService;

  beforeAll(async () => {
    getVerifiedTestRedisConfig();
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    locationRepo = new RiderLocationRepository({ keyPrefix: redisPrefix });
    const searchService = new RiderSearchService({ locationRepository: locationRepo });
    dispatchService = new DispatchService({
      repository: new DispatchRepository({ prisma: getPrismaClient() }),
      riderSearchService: searchService,
    });

    const app = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: {
        riderLocationService: new RiderLocationService({ repository: locationRepo }),
      },
    });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  afterAll(async () => {
    await new Promise<void>((r) => {
      server.close(() => {
        r();
      });
    });
    const { ensureRedisConnected, getRedisClient } =
      await import('../../src/infrastructure/redis/redis-client.js');
    const redis = await ensureRedisConnected(getRedisClient()).catch(() => null);
    if (redis) {
      await removeIsolatedRedisNamespaceKeys(redis, redisPrefix).catch(() => undefined);
    }
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  });

  async function createActors(riders = 2, capacity = 2): Promise<EvalActorsResponse> {
    const res = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: capacity,
      }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as EvalActorsResponse;
  }

  async function createReadyOrder(customerId: string, restaurantId: string): Promise<string> {
    const oid = await createPlacedOrder(dbClient, customerId, restaurantId);
    await markOrderPaid(dbClient, oid);
    await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [oid]);
    await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [oid]);
    return oid;
  }

  it('RACE 1 & RACE 2: 20 simultaneous acceptances on one offer and concurrent full-capacity=2 acceptances', async () => {
    const actors = await createActors(1, 2);
    const rider = must(actors.riders[0]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    const o1 = await createReadyOrder(customer.id, restaurant.id);
    const o2 = await createReadyOrder(customer.id, restaurant.id);
    const off1 = await createPendingOffer(dbClient, o1, rider.id, { ttlMs: 30_000 });
    const off2 = await createPendingOffer(dbClient, o2, rider.id, { ttlMs: 30_000 });

    // RACE 1: 20 simultaneous acceptances on off1
    const res1 = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const r = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${off1.offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        return {
          status: r.status,
          body: (await r.json()) as { accepted_at: string; status: string },
        };
      }),
    );

    expect(res1.every((x) => x.status === 200)).toBe(true);
    const timestamps = new Set(res1.map((x) => x.body.accepted_at));
    expect(timestamps.size).toBe(1);

    const events1 = await dbClient.query(
      `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_ACCEPTED'`,
      [o1],
    );
    expect(events1.rows).toHaveLength(1);

    // RACE 2: Accept off2 while off1 is already active (capacity=2 -> reserved=0, active_load=2)
    // Also test simultaneous 2-offer acceptance on a fresh rider with capacity=2
    const actors2 = await createActors(1, 2);
    const rCap = must(actors2.riders[0]);
    const cCap = must(actors2.customers[0]);
    const restCap = must(actors2.restaurants[0]);
    const oA = await createReadyOrder(cCap.id, restCap.id);
    const oB = await createReadyOrder(cCap.id, restCap.id);
    const offA = await createPendingOffer(dbClient, oA, rCap.id, { ttlMs: 30_000 });
    const offB = await createPendingOffer(dbClient, oB, rCap.id, { ttlMs: 30_000 });

    const [accA, accB] = await Promise.all([
      fetch(`${baseUrl}/api/riders/${rCap.id}/offers/${offA.offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rCap.token}` },
      }),
      fetch(`${baseUrl}/api/riders/${rCap.id}/offers/${offB.offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rCap.token}` },
      }),
    ]);
    expect(accA.status).toBe(200);
    expect(accB.status).toBe(200);
    await accA.text();
    await accB.text();

    const rCapRow = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rCap.id],
    );
    expect(rCapRow.rows[0]).toEqual({ reserved: 0, active_load: 2 });

    // Clean up off2 on rider
    const acc2 = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${off2.offerId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    expect(acc2.status).toBe(200);
    await acc2.text();

    await assertAllInvariantsHold(dbClient);
  });

  it('RACE 3 & RACE 4: controlled before/after-deadline acceptance and concurrent acceptance vs cancellation', async () => {
    const actors = await createActors(1, 2);
    const rider = must(actors.riders[0]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    let acceptWon = 0;
    let expireWon = 0;

    for (let i = 0; i < 6; i += 1) {
      const oid = await createReadyOrder(customer.id, restaurant.id);
      const off = await createPendingOffer(dbClient, oid, rider.id, { ttlMs: 1_000 });
      // Alternate delay safely before/after 1000ms boundary so both orderings occur
      const delayMs = i % 2 === 0 ? 820 : 1_030;
      await new Promise((r) => setTimeout(r, delayMs));

      const [httpRes, dispRes] = await Promise.all([
        fetch(`${baseUrl}/api/riders/${rider.id}/offers/${off.offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        }).then(async (r) => ({ status: r.status, body: await r.text() })),
        dispatchService.dispatchOrder(oid),
      ]);

      if (httpRes.status === 200) {
        acceptWon += 1;
        // Release active_load by completing or cancelling
        await dbClient.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED' WHERE id = $1::uuid`,
          [off.offerId],
        );
      } else {
        expect(httpRes.status).toBe(409);
        expireWon += 1;
        // Ensure eventual reconciliation marks it EXPIRED if both missed
        if (dispRes.outcome === 'ACTIVE_OFFER_EXISTS') {
          await new Promise((r) => setTimeout(r, 60));
          await dispatchService.dispatchOrder(oid);
        }
        const row = await dbClient.query<{ status: string }>(
          `SELECT status FROM dispatch_offers WHERE id = $1::uuid`,
          [off.offerId],
        );
        expect(row.rows[0]?.status).toBe('EXPIRED');
      }
    }
    expect(acceptWon).toBeGreaterThanOrEqual(1);
    expect(expireWon).toBeGreaterThanOrEqual(1);

    // RACE 4: Acceptance vs cancellation across 6 concurrent iterations
    let cancelSucceeded = 0;
    for (let i = 0; i < 6; i += 1) {
      const oid = await createReadyOrder(customer.id, restaurant.id);
      const off = await createPendingOffer(dbClient, oid, rider.id, { ttlMs: 30_000 });

      const [accRes, cancRes] = await Promise.all([
        fetch(`${baseUrl}/api/riders/${rider.id}/offers/${off.offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        }).then(async (r) => ({ status: r.status, body: await r.text() })),
        fetch(`${baseUrl}/api/orders/${oid}/status`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${customer.token}`,
          },
          body: JSON.stringify({ status: 'CANCELLED', reason: 'race4' }),
        }).then(async (r) => ({ status: r.status, body: await r.text() })),
      ]);

      expect([200, 409]).toContain(accRes.status);
      expect(cancRes.status).toBe(200);
      cancelSucceeded += 1;

      const ordRow = await dbClient.query<{ status: string; refund_status: string }>(
        `SELECT status, refund_status FROM orders WHERE id = $1::uuid`,
        [oid],
      );
      expect(ordRow.rows[0]).toEqual({ status: 'CANCELLED', refund_status: 'REQUIRED' });
    }
    expect(cancelSucceeded).toBe(6);

    const riderFinal = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider.id],
    );
    expect(riderFinal.rows[0]).toEqual({ reserved: 0, active_load: 0 });
    await assertAllInvariantsHold(dbClient);
  });

  it('RACE 5 & RACE 6: order lock or rider lock held across expiration rejects acceptance with 409 OFFER_EXPIRED', async () => {
    const actors = await createActors(1, 2);
    const rider = must(actors.riders[0]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    // RACE 5: Independent pg connection holds Order FOR UPDATE across expiry (verified via pg_blocking_pids)
    const o5 = await createReadyOrder(customer.id, restaurant.id);
    const off5 = await createPendingOffer(dbClient, o5, rider.id, { ttlMs: 1_000 });

    const lockClient5 = await openTestClient();
    try {
      await lockClient5.query('BEGIN');
      const pidRow5 = await lockClient5.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
      const blockerPid5 = must(pidRow5.rows[0]).pid;
      await lockClient5.query(`SELECT id FROM orders WHERE id = $1::uuid FOR UPDATE`, [o5]);

      const acceptPromise5 = fetch(
        `${baseUrl}/api/riders/${rider.id}/offers/${off5.offerId}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        },
      );

      // Confirm acceptance transaction is specifically blocked by blockerPid5 before deadline
      let blockedConfirmed5 = false;
      const blockDeadline5 = Date.now() + 900;
      while (Date.now() < blockDeadline5) {
        const blk = await dbClient.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`,
          [blockerPid5],
        );
        if (blk.rows.length > 0) {
          blockedConfirmed5 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(blockedConfirmed5).toBe(true);

      // Hold past 1000ms expiry (but < 2000ms lock_timeout), then release
      await new Promise((r) => setTimeout(r, 1_150));
      await lockClient5.query('COMMIT');

      const res5 = await acceptPromise5;
      expect(res5.status).toBe(409);
      const body5 = (await res5.json()) as { error: { code: string } };
      expect(body5.error.code).toBe('OFFER_EXPIRED');
    } finally {
      await lockClient5.query('ROLLBACK').catch(() => undefined);
      await lockClient5.end();
    }

    // Expire off5 cleanly before RACE 6
    await dbClient.query(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1::uuid`, [
      off5.offerId,
    ]);

    // RACE 6: Independent pg connection holds Rider FOR UPDATE across expiry (verified via pg_blocking_pids)
    const o6 = await createReadyOrder(customer.id, restaurant.id);
    const off6 = await createPendingOffer(dbClient, o6, rider.id, { ttlMs: 1_000 });

    const lockClient6 = await openTestClient();
    try {
      await lockClient6.query('BEGIN');
      const pidRow6 = await lockClient6.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
      const blockerPid6 = must(pidRow6.rows[0]).pid;
      await lockClient6.query(`SELECT id FROM riders WHERE id = $1::uuid FOR UPDATE`, [rider.id]);

      const acceptPromise6 = fetch(
        `${baseUrl}/api/riders/${rider.id}/offers/${off6.offerId}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        },
      );

      let blockedConfirmed6 = false;
      const blockDeadline6 = Date.now() + 900;
      while (Date.now() < blockDeadline6) {
        const blk = await dbClient.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`,
          [blockerPid6],
        );
        if (blk.rows.length > 0) {
          blockedConfirmed6 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(blockedConfirmed6).toBe(true);

      await new Promise((r) => setTimeout(r, 1_150));
      await lockClient6.query('COMMIT');

      const res6 = await acceptPromise6;
      expect(res6.status).toBe(409);
      const body6 = (await res6.json()) as { error: { code: string } };
      expect(body6.error.code).toBe('OFFER_EXPIRED');
    } finally {
      await lockClient6.query('ROLLBACK').catch(() => undefined);
      await lockClient6.end();
    }

    await dbClient.query(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1::uuid`, [
      off6.offerId,
    ]);

    // Part 1 (Tests 7-11): Real order & rider lock contention > 2000ms lock_timeout -> 503 DATABASE_CONTENTION, retry succeeds after release
    const oCont = await createReadyOrder(customer.id, restaurant.id);
    const offCont = await createPendingOffer(dbClient, oCont, rider.id, { ttlMs: 30_000 });

    const lockClientOrderCont = await openTestClient();
    try {
      await lockClientOrderCont.query('BEGIN');
      await lockClientOrderCont.query(`SELECT id FROM orders WHERE id = $1::uuid FOR UPDATE`, [
        oCont,
      ]);

      const res503Order = await fetch(
        `${baseUrl}/api/riders/${rider.id}/offers/${offCont.offerId}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        },
      );
      expect(res503Order.status).toBe(503);
      expect(((await res503Order.json()) as { error: { code: string } }).error.code).toBe(
        'DATABASE_CONTENTION',
      );
    } finally {
      await lockClientOrderCont.query('ROLLBACK').catch(() => undefined);
      await lockClientOrderCont.end();
    }

    // Verify offer stayed PENDING, counters unchanged, 0 OFFER_ACCEPTED events
    expect(
      (
        await dbClient.query<{ status: string }>(
          `SELECT status FROM dispatch_offers WHERE id = $1::uuid`,
          [offCont.offerId],
        )
      ).rows[0]?.status,
    ).toBe('PENDING');
    expect(
      (
        await dbClient.query<{ reserved: number; active_load: number }>(
          `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
          [rider.id],
        )
      ).rows[0],
    ).toEqual({ reserved: 1, active_load: 0 });
    expect(
      (
        await dbClient.query(
          `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_ACCEPTED'`,
          [oCont],
        )
      ).rows,
    ).toHaveLength(0);

    // Real rider lock contention > 2000ms -> 503 DATABASE_CONTENTION
    const lockClientRiderCont = await openTestClient();
    try {
      await lockClientRiderCont.query('BEGIN');
      await lockClientRiderCont.query(`SELECT id FROM riders WHERE id = $1::uuid FOR UPDATE`, [
        rider.id,
      ]);

      const res503Rider = await fetch(
        `${baseUrl}/api/riders/${rider.id}/offers/${offCont.offerId}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        },
      );
      expect(res503Rider.status).toBe(503);
      expect(((await res503Rider.json()) as { error: { code: string } }).error.code).toBe(
        'DATABASE_CONTENTION',
      );
    } finally {
      await lockClientRiderCont.query('ROLLBACK').catch(() => undefined);
      await lockClientRiderCont.end();
    }

    // After releasing lock, retry succeeds before deadline
    const retryOk = await fetch(
      `${baseUrl}/api/riders/${rider.id}/offers/${offCont.offerId}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      },
    );
    expect(retryOk.status).toBe(200);
    await retryOk.text();

    await assertAllInvariantsHold(dbClient);
  });

  it('RACE 7, 8, 9, 10: stale offer after reassignment, acceptance vs duplicate dispatch, delivery vs replay, and unauthorized race', async () => {
    const actors = await createActors(2, 2);
    const riderA = must(actors.riders[0]);
    const riderB = must(actors.riders[1]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    await locationRepo.updateLocation(riderA.id, 12.9721, 77.595);
    await locationRepo.updateLocation(riderB.id, 12.973, 77.595);

    // RACE 7: Rider A offer expires -> Rider B receives new offer -> Rider A attempts accept -> 409 OFFER_EXPIRED
    const o7 = await createReadyOrder(customer.id, restaurant.id);
    const offA7 = await createPendingOffer(dbClient, o7, riderA.id, { ttlMs: 1_000 });
    await new Promise((r) => setTimeout(r, 1_100));
    const disp7 = await dispatchService.dispatchOrder(o7);
    expect(disp7.outcome).toBe('OFFER_CREATED');
    if (disp7.outcome === 'OFFER_CREATED') {
      expect(disp7.riderId).toBe(riderB.id);
    }

    const lateA = await fetch(`${baseUrl}/api/riders/${riderA.id}/offers/${offA7.offerId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${riderA.token}` },
    });
    expect(lateA.status).toBe(409);
    expect(((await lateA.json()) as { error: { code: string } }).error.code).toBe('OFFER_EXPIRED');

    const bRow = await dbClient.query<{ reserved: number }>(
      `SELECT reserved FROM riders WHERE id = $1::uuid`,
      [riderB.id],
    );
    expect(bRow.rows[0]?.reserved).toBe(1);

    // RACE 8 & 9: Acceptance vs duplicate dispatch, then Delivery vs acceptance replay
    const o8 = await createReadyOrder(customer.id, restaurant.id);
    const off8 = await createPendingOffer(dbClient, o8, riderA.id, { ttlMs: 30_000 });

    const [acc8, dupDisp8] = await Promise.all([
      fetch(`${baseUrl}/api/riders/${riderA.id}/offers/${off8.offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${riderA.token}` },
      }),
      dispatchService.dispatchOrder(o8),
    ]);
    expect(acc8.status).toBe(200);
    await acc8.text();
    expect(['ACTIVE_OFFER_EXISTS', 'ALREADY_ASSIGNED']).toContain(dupDisp8.outcome);

    // Mark PICKED_UP, then race DELIVERED with acceptance replay
    const puRes = await fetch(`${baseUrl}/api/orders/${o8}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${riderA.token}`,
      },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    expect(puRes.status).toBe(200);
    await puRes.text();

    const [delRes, replayRes] = await Promise.all([
      fetch(`${baseUrl}/api/orders/${o8}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${riderA.token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      }),
      fetch(`${baseUrl}/api/riders/${riderA.id}/offers/${off8.offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${riderA.token}` },
      }),
    ]);
    expect(delRes.status).toBe(200);
    expect(replayRes.status).toBe(200);
    await delRes.text();
    await replayRes.text();

    const rAAfter = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [riderA.id],
    );
    expect(rAAfter.rows[0]).toEqual({ reserved: 0, active_load: 0 });

    // RACE 10: Unauthorized simultaneous acceptance vs authorized rider
    const o10 = await createReadyOrder(customer.id, restaurant.id);
    const off10 = await createPendingOffer(dbClient, o10, riderA.id, { ttlMs: 30_000 });

    const race10 = await Promise.all([
      ...Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/riders/${riderB.id}/offers/${off10.offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${riderB.token}` },
        }).then(async (r) => {
          await r.text();
          return r.status;
        }),
      ),
      ...Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/riders/${riderA.id}/offers/${off10.offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${riderB.token}` },
        }).then(async (r) => {
          await r.text();
          return r.status;
        }),
      ),
      ...Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/riders/${riderA.id}/offers/${off10.offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${riderA.token}` },
        }).then(async (r) => {
          await r.text();
          return r.status;
        }),
      ),
    ]);

    expect(race10.slice(0, 5).every((s) => s === 404)).toBe(true);
    expect(race10.slice(5, 10).every((s) => s === 403)).toBe(true);
    expect(race10.slice(10, 15).every((s) => s === 200)).toBe(true);

    await assertAllInvariantsHold(dbClient);
  });
});
