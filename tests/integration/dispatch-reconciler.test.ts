import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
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
import { DispatchWorkerRunner } from '../../src/modules/dispatch/dispatch.worker.js';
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
} from '../database/helpers/test-redis.js';

describe('Dispatch Reconciliation R1-R20 (tomato_live_test)', () => {
  let dbClient: Client;
  let scheduleRepo: DispatchScheduleRepository;

  beforeAll(async () => {
    getVerifiedTestRedisConfig();
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    scheduleRepo = new DispatchScheduleRepository({ prisma: getPrismaClient() });
  });

  afterAll(async () => {
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  async function seedActor() {
    const customerId = await createCustomer(dbClient);
    const restaurantId = await createRestaurant(dbClient);
    const riderId = await createRider(dbClient, 10);
    return { customerId, restaurantId, riderId };
  }

  async function seedOrderInStatus(
    actor: { customerId: string; restaurantId: string; riderId: string },
    status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED',
    keySuffix: string,
  ): Promise<string> {
    const orderId = await createPlacedOrder(dbClient, actor.customerId, actor.restaurantId, {
      idempotencyKey: `rec-${keySuffix}-${randomUUID().slice(0, 6)}`,
      totalPaise: 10000,
    });
    if (status === 'PLACED') return orderId;

    if (status === 'CANCELLED') {
      await dbClient.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'test', cancelled_by_role = 'CUSTOMER' WHERE id = $1::uuid`,
        [orderId],
      );
      return orderId;
    }

    await markOrderPaid(dbClient, orderId, 10000);
    await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [orderId]);
    if (status === 'ACCEPTED') return orderId;

    await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [orderId]);
    if (status === 'READY') return orderId;

    const offerRes = await dbClient.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
      [orderId, actor.riderId],
    );
    const offerId = must(offerRes.rows[0], 'offer').id;
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      offerId,
    ]);
    await dbClient.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1::uuid`, [orderId]);
    if (status === 'PICKED_UP') return orderId;

    await dbClient.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1::uuid`, [
      offerId,
    ]);
    await dbClient.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1::uuid`, [orderId]);
    return orderId;
  }

  it('R1-R15 & R20: verifies all scheduling/expiry queries, ordering, deduplication, and zero DB mutations', async () => {
    const actor = await seedActor();

    // R1: READY with due next_dispatch_at
    const readyDue = await seedOrderInStatus(actor, 'READY', 'ready-due');
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() - interval '5 seconds' WHERE id = $1::uuid`,
      [readyDue],
    );

    // R2-R6: Non-READY orders excluded
    const placedId = await seedOrderInStatus(actor, 'PLACED', 'placed');
    const acceptedId = await seedOrderInStatus(actor, 'ACCEPTED', 'accepted');
    const pickedUpId = await seedOrderInStatus(actor, 'PICKED_UP', 'picked-up');
    const deliveredId = await seedOrderInStatus(actor, 'DELIVERED', 'delivered');
    const cancelledId = await seedOrderInStatus(actor, 'CANCELLED', 'cancelled');

    // R7: READY scheduled in future excluded
    const readyFuture = await seedOrderInStatus(actor, 'READY', 'ready-future');
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() + interval '30 seconds' WHERE id = $1::uuid`,
      [readyFuture],
    );

    // R8: READY with active PENDING offer (trigger computes expires_at = clock_timestamp() + 30s from ttl_ms)
    const readyPending = await seedOrderInStatus(actor, 'READY', 'ready-pending');
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() - interval '5 seconds' WHERE id = $1::uuid`,
      [readyPending],
    );
    await createPendingOffer(dbClient, readyPending, actor.riderId, { ttlMs: 30_000 });

    // R9: READY with active ACCEPTED offer excluded (trigger manages expires_at from ttl_ms)
    const readyAccepted = await seedOrderInStatus(actor, 'READY', 'ready-accepted');
    const acceptedOffer = await createPendingOffer(dbClient, readyAccepted, actor.riderId, {
      ttlMs: 30_000,
    });
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      acceptedOffer.offerId,
    ]);

    // R10: READY with NULL next_dispatch_at and no active claim is recoverable orphan
    const readyOrphan = await seedOrderInStatus(actor, 'READY', 'ready-orphan');
    await dbClient.query(`UPDATE orders SET next_dispatch_at = NULL WHERE id = $1::uuid`, [
      readyOrphan,
    ]);

    // R11 & R15: Expired PENDING offer discovered by expiry scan (ttl_ms >= 1000 per dispatch_offers_ttl_range)
    const readyExpiredOffer = await seedOrderInStatus(actor, 'READY', 'ready-expired-offer');
    await createPendingOffer(dbClient, readyExpiredOffer, actor.riderId, { ttlMs: 1000 });
    await new Promise((r) => setTimeout(r, 1050));

    // R13: Completed offer excluded from expiry scan
    const completedOrder = await seedOrderInStatus(actor, 'DELIVERED', 'completed-offer');

    const snapshot = await scheduleRepo.findSchedulingCandidates(500);

    expect(snapshot.dueOrderIds).toEqual([readyDue]);
    expect(snapshot.orphanOrderIds).toEqual([readyOrphan]);
    expect(snapshot.expiredOfferOrderIds).toEqual([readyExpiredOffer]);

    // Deduplicated across all sources, and non-due/non-READY/active-claim excluded
    expect(new Set(snapshot.allOrderIds)).toEqual(
      new Set([readyDue, readyOrphan, readyExpiredOffer]),
    );
    for (const excluded of [
      placedId,
      acceptedId,
      pickedUpId,
      deliveredId,
      cancelledId,
      readyFuture,
      readyPending,
      readyAccepted,
      completedOrder,
    ]) {
      expect(snapshot.allOrderIds).not.toContain(excluded);
    }

    // R14: Bounded deterministic batch ordering (limit 1 picks oldest next_dispatch_at first)
    const readyOlderDue = await seedOrderInStatus(actor, 'READY', 'ready-older');
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() - interval '20 seconds' WHERE id = $1::uuid`,
      [readyOlderDue],
    );
    const bounded = await scheduleRepo.findSchedulingCandidates(1);
    expect(bounded.dueOrderIds).toEqual([readyOlderDue]);

    // R20: Zero mutations & invariants intact
    await assertAllInvariantsHold(dbClient);
  });

  it('R16-R19: enforces non-overlapping ticks, recovers failed enqueue, clears timers, and deduplicates across reconcilers', async () => {
    const actor = await seedActor();
    const dueOrder1 = await seedOrderInStatus(actor, 'READY', 'rec-1');
    const dueOrder2 = await seedOrderInStatus(actor, 'READY', 'rec-2');
    await dbClient.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() - interval '5 seconds' WHERE id IN ($1::uuid, $2::uuid)`,
      [dueOrder1, dueOrder2],
    );

    const keyPrefix = `tl-test-rec-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);

    // R16: Slow scheduleRepo proves concurrent tick() skips due to overlap
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowRepo = {
      findSchedulingCandidates: async () => {
        await slowGate;
        return {
          dueOrderIds: [dueOrder1],
          orphanOrderIds: [],
          expiredOfferOrderIds: [],
          allOrderIds: [dueOrder1],
        };
      },
    } as unknown as DispatchScheduleRepository;

    const pub = new DispatchPublisher({ prefix: bullPrefix });
    const reconcilerSlow = new DispatchReconciler({
      publisher: pub,
      scheduleRepository: slowRepo,
      intervalMs: 100,
    });

    try {
      const pFirst = reconcilerSlow.tick();
      const pSecond = reconcilerSlow.tick();
      expect((await pSecond).skippedDueToOverlap).toBe(true);
      releaseSlow();
      expect((await pFirst).skippedDueToOverlap).toBe(false);

      // R18: Start and stop clears timers cleanly
      reconcilerSlow.start();
      expect(reconcilerSlow.isRunning()).toBe(true);
      await reconcilerSlow.stop();
      expect(reconcilerSlow.isRunning()).toBe(false);
    } finally {
      await ensureRedisConnected(getRedisClient());
      await obliterateIsolatedBullMqQueue(pub.getQueue(), keyPrefix);
      await pub.close();
    }

    // R17 & R19: Failed enqueue recovers on next tick, and 2 reconciler instances produce 1 effective job per order
    const recKeyPrefix = `tl-test-rec2-${randomUUID().slice(0, 8)}`;
    const recBullPrefix = buildBullMqPrefix(recKeyPrefix);
    const pub1 = new DispatchPublisher({ prefix: recBullPrefix });
    const pub2 = new DispatchPublisher({ prefix: recBullPrefix });

    // Inject 1 failure on first call for pub1, then restore
    let failFirst = true;
    const origPublish = pub1.publishDispatchJobBestEffort.bind(pub1);
    pub1.publishDispatchJobBestEffort = async (input) => {
      if (failFirst) {
        failFirst = false;
        return {
          accepted: false,
          queueName: 'tl-dispatch',
          deduplicationId: `order-${input.orderId}`,
          errorName: 'SimulatedRedisError',
          message: 'Simulated transient error',
        };
      }
      return origPublish(input);
    };

    const rec1 = new DispatchReconciler({ publisher: pub1, scheduleRepository: scheduleRepo });
    const rec2 = new DispatchReconciler({ publisher: pub2, scheduleRepository: scheduleRepo });

    const processedCounts = new Map<string, number>();
    const worker = new DispatchWorkerRunner({
      prefix: recBullPrefix,
      concurrency: 5,
      processor: (data) => {
        processedCounts.set(data.orderId, (processedCounts.get(data.orderId) ?? 0) + 1);
        return Promise.resolve();
      },
    });

    try {
      // R17: Tick 1 has 1 simulated failure, 1 success
      const tick1 = await rec1.tick();
      expect(tick1.scheduledCount).toBe(2);
      expect(tick1.publicationFailureCount).toBe(1);
      expect(tick1.publishedCount).toBe(1);

      // R19: Both rec1 and rec2 tick before worker consumes -> deduplicated to 1 job per order
      const [t1b, t2] = await Promise.all([rec1.tick(), rec2.tick()]);
      expect(t1b.publishedCount).toBe(2);
      expect(t2.publishedCount).toBe(2);

      await worker.start();
      await vi.waitFor(() => {
        expect(processedCounts.get(dueOrder1)).toBe(1);
        expect(processedCounts.get(dueOrder2)).toBe(1);
      });
    } finally {
      await worker.stop();
      await obliterateIsolatedBullMqQueue(pub1.getQueue(), recKeyPrefix);
      await pub1.close();
      await pub2.close();
    }
  });

  it('Part 6 (C1-C13): verifies reconciler outcomes, priority order, partial/outage degradation, malformed isolation, rate-limited logs, and bounded shutdown', async () => {
    const expId = randomUUID();
    const dueId = randomUUID();
    const orphId = randomUUID();
    const keyPrefix = `tl-test-c13-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);
    const pub = new DispatchPublisher({ prefix: bullPrefix });

    const logs: Array<Record<string, unknown>> = [];
    const dest = new Writable({
      write(chunk: Buffer | string, _enc, cb) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            logs.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore
          }
        }
        cb();
      },
    });
    const recLogger = createLogger({
      level: 'warn',
      service: 'tomato-live-worker',
      destination: dest,
    });

    try {
      // C1: Successful empty scan
      const emptyRepo = {
        findSchedulingCandidates: () =>
          Promise.resolve({
            dueOrderIds: [],
            orphanOrderIds: [],
            expiredOfferOrderIds: [],
            allOrderIds: [],
          }),
      } as unknown as DispatchScheduleRepository;
      const recEmpty = new DispatchReconciler({
        publisher: pub,
        scheduleRepository: emptyRepo,
        logger: recLogger,
      });
      const rEmpty = await recEmpty.tick();
      expect(rEmpty.outcome).toBe('ok');
      expect(rEmpty.scheduledCount).toBe(0);

      // C2: Failed database scan -> scan_failed with errorName
      const failDbRepo = {
        findSchedulingCandidates: () => Promise.reject(new Error('PG connection lost')),
      } as unknown as DispatchScheduleRepository;
      const recFailDb = new DispatchReconciler({
        publisher: pub,
        scheduleRepository: failDbRepo,
        logger: recLogger,
        errorLogIntervalMs: 60_000,
      });
      const rFailDb = await recFailDb.tick();
      expect(rFailDb.outcome).toBe('scan_failed');
      expect(rFailDb.errorName).toBe('Error');

      // C6 & C7: Expired offers published first, deduplicated across categories
      const publishedOrder: string[] = [];
      const orderSpyPub = {
        publishDispatchJobBestEffort: (input: { orderId: string }) => {
          publishedOrder.push(input.orderId);
          return Promise.resolve({
            accepted: true,
            queueName: 'tl-dispatch',
            jobId: '1',
            deduplicationId: `order-${input.orderId}`,
          });
        },
      } as unknown as DispatchPublisher;
      const prioRepo = new DispatchScheduleRepository({
        prisma: {
          $queryRaw: vi
            .fn()
            .mockResolvedValueOnce([{ cutoff: new Date() }])
            .mockResolvedValueOnce([{ id: dueId }, { id: expId }]) // due
            .mockResolvedValueOnce([{ id: orphId }, { id: dueId }]) // orphan
            .mockResolvedValueOnce([{ orderId: expId }]), // expired
        } as never,
      });
      const recPrio = new DispatchReconciler({
        publisher: orderSpyPub,
        scheduleRepository: prioRepo,
        publishConcurrency: 1,
      });
      const rPrio = await recPrio.tick();
      expect(rPrio.outcome).toBe('ok');
      expect(publishedOrder).toEqual([expId, dueId, orphId]);

      // C3, C4, C5, C10, C11, C12: 50-order batch with publishConcurrency=10 stops after degraded chunk; publishConcurrency=1 attempts 1 & skips 49; rate-limits warnings
      const batch50 = Array.from({ length: 50 }, () => randomUUID());
      const batchRepo = {
        findSchedulingCandidates: () =>
          Promise.resolve({
            dueOrderIds: batch50,
            orphanOrderIds: [],
            expiredOfferOrderIds: [],
            allOrderIds: batch50,
          }),
      } as unknown as DispatchScheduleRepository;

      let failMode: 'none' | 'all' | 'after-2' = 'all';
      let attempts = 0;
      const flakyPub = {
        publishDispatchJobBestEffort: (input: { orderId: string }) => {
          attempts += 1;
          if (failMode === 'all' || (failMode === 'after-2' && attempts > 2)) {
            return Promise.resolve({
              accepted: false,
              queueName: 'tl-dispatch',
              deduplicationId: `order-${input.orderId}`,
              errorName: 'RedisUnavailable',
              message: 'down',
            });
          }
          return Promise.resolve({
            accepted: true,
            queueName: 'tl-dispatch',
            jobId: String(attempts),
            deduplicationId: `order-${input.orderId}`,
          });
        },
      } as unknown as DispatchPublisher;

      // C10 & C11: publishConcurrency=10 stops after first degraded chunk (10 attempted, 40 skipped)
      const recBatch10 = new DispatchReconciler({
        publisher: flakyPub,
        scheduleRepository: batchRepo,
        publishConcurrency: 10,
        logger: recLogger,
        errorLogIntervalMs: 60_000,
      });
      const res10 = await recBatch10.tick();
      expect(res10.outcome).toBe('publish_degraded');
      expect(res10.scheduledCount).toBe(50);
      expect(res10.publishedCount).toBe(0);
      expect(res10.publicationFailureCount).toBe(10);
      expect(res10.skippedCount).toBe(40);
      expect(attempts).toBe(10);

      // C4 & C11: publishConcurrency=1 attempts 1 and skips 49
      attempts = 0;
      const recBatch1 = new DispatchReconciler({
        publisher: flakyPub,
        scheduleRepository: batchRepo,
        publishConcurrency: 1,
        logger: recLogger,
        errorLogIntervalMs: 60_000,
      });
      const res1 = await recBatch1.tick();
      expect(res1.outcome).toBe('publish_degraded');
      expect(res1.publicationFailureCount).toBe(1);
      expect(res1.skippedCount).toBe(49);

      // C3 & C5: Partial failure recovers on next tick
      attempts = 0;
      failMode = 'after-2';
      const resPartial = await recBatch1.tick();
      expect(resPartial.outcome).toBe('publish_degraded');
      expect(resPartial.publishedCount).toBe(2);
      expect(resPartial.publicationFailureCount).toBe(1);
      expect(resPartial.skippedCount).toBe(47);

      failMode = 'none';
      const resRecovered = await recBatch1.tick();
      expect(resRecovered.outcome).toBe('ok');
      expect(resRecovered.publishedCount).toBe(50);
      expect(resRecovered.skippedCount).toBe(0);

      // C12: Rate-limited warnings: multiple ticks within 60s emit only 1 summary warning per instance
      const warnCountBefore = logs.length;
      await recFailDb.tick();
      await recFailDb.tick();
      expect(logs.length).toBe(warnCountBefore); // throttled within 60s

      // C13: Single malformed orderId does not starve valid orders
      const mixedIds = ['not-a-uuid', dueId, orphId];
      const mixedRepo = {
        findSchedulingCandidates: () =>
          Promise.resolve({
            dueOrderIds: mixedIds,
            orphanOrderIds: [],
            expiredOfferOrderIds: [],
            allOrderIds: mixedIds,
          }),
      } as unknown as DispatchScheduleRepository;
      const recMixed = new DispatchReconciler({
        publisher: pub,
        scheduleRepository: mixedRepo,
        publishConcurrency: 1,
        logger: recLogger,
      });
      const resMixed = await recMixed.tick();
      expect(resMixed.outcome).toBe('publish_degraded');
      expect(resMixed.publicationFailureCount).toBe(1);
      expect(resMixed.publishedCount).toBe(2);
      expect(resMixed.skippedCount).toBe(0);

      // C8 & C9: Bounded shutdown during a gated tick returns within shutdownTimeoutMs
      let releaseGated!: () => void;
      const gatedRepo = {
        findSchedulingCandidates: () =>
          new Promise((resolve) => {
            releaseGated = () => {
              resolve({
                dueOrderIds: [],
                orphanOrderIds: [],
                expiredOfferOrderIds: [],
                allOrderIds: [],
              });
            };
          }),
      } as unknown as DispatchScheduleRepository;
      const recGated = new DispatchReconciler({
        publisher: pub,
        scheduleRepository: gatedRepo,
        shutdownTimeoutMs: 250,
      });
      const gatedTickP = recGated.tick();
      const overlapRes = await recGated.tick();
      expect(overlapRes.outcome).toBe('skipped_overlap');
      const stopStart = Date.now();
      await recGated.stop();
      expect(Date.now() - stopStart).toBeLessThan(1_000);

      // Part 3C: Reconciler restart protection — old timed-out tick released after stop+start cannot publish chunks
      let releaseOldTick!: () => void;
      const oldTickGate = new Promise<void>((r) => {
        releaseOldTick = r;
      });
      const publishedAfterRestart: string[] = [];
      const orderSpy = {
        publishDispatchJobBestEffort: (input: { orderId: string }) => {
          publishedAfterRestart.push(input.orderId);
          return Promise.resolve({
            accepted: true,
            queueName: 'tl-dispatch',
            jobId: '1',
            deduplicationId: `order-${input.orderId}`,
          });
        },
      } as unknown as DispatchPublisher;

      let scanCount = 0;
      const genRepo = {
        findSchedulingCandidates: async () => {
          scanCount += 1;
          if (scanCount === 1) {
            await oldTickGate;
            return {
              dueOrderIds: [dueId, orphId],
              orphanOrderIds: [],
              expiredOfferOrderIds: [],
              allOrderIds: [dueId, orphId],
            };
          }
          return {
            dueOrderIds: [],
            orphanOrderIds: [],
            expiredOfferOrderIds: [],
            allOrderIds: [],
          };
        },
      } as unknown as DispatchScheduleRepository;

      const recRestart = new DispatchReconciler({
        publisher: orderSpy,
        scheduleRepository: genRepo,
        shutdownTimeoutMs: 100,
        intervalMs: 5_000,
      });
      const oldTickP = recRestart.tick();
      await recRestart.stop();
      recRestart.start();
      releaseOldTick();
      const oldTickResult = await oldTickP;
      expect(oldTickResult.skippedCount).toBe(2);
      expect(publishedAfterRestart).toEqual([]);
      await recRestart.stop();

      releaseGated();
      await gatedTickP;
    } finally {
      await obliterateIsolatedBullMqQueue(pub.getQueue(), keyPrefix);
      await pub.close();
    }
  });
});
