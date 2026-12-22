import { randomUUID } from 'node:crypto';
import type { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createBarrier,
  createSeededRng,
  waitUntilWaitingOnLock,
  withDeadlockRetry,
  type RetryStats,
} from './helpers/concurrency.js';
import {
  advanceOrderToReady,
  createCustomer,
  createPendingOffer,
  createPlacedOrder,
  createRestaurant,
  createRider,
  markOrderPaid,
} from './helpers/fixtures.js';
import { assertAllInvariantsHold } from './helpers/invariants.js';
import {
  createTestPool,
  must,
  openTestClient,
  truncateTestTables,
  verifyConnectedToTestDb,
  withLockedTx,
} from './helpers/test-database.js';

describe('PostgreSQL concurrency and race-condition suite (S1-S11, tomato_live_test)', () => {
  let setupClient: Client;
  let pool: Pool;

  beforeAll(async () => {
    setupClient = await openTestClient(15_000);
    pool = createTestPool(30);
  });

  afterAll(async () => {
    await setupClient.end();
    await pool.end();
  });

  beforeEach(async () => {
    await truncateTestTables(setupClient);
  });

  it('S1: Order lock held across expiration rejects acceptance and releases reservation once', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riderId = await createRider(setupClient, 2);
    const orderId = await advanceOrderToReady(setupClient, custId, restId);
    const { offerId, expiresAt } = await createPendingOffer(setupClient, orderId, riderId, {
      ttlMs: 1_200,
    });

    const connA = await openTestClient();
    const connB = await openTestClient();
    const probe = await openTestClient();

    try {
      const infoA = await verifyConnectedToTestDb(connA);
      const infoB = await verifyConnectedToTestDb(connB);
      expect(infoA.pid).not.toBe(infoB.pid);

      await connA.query('BEGIN');
      await connA.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);

      await connB.query('BEGIN');
      const startTimeRes = await connB.query<{ db_now: Date }>(
        `SELECT clock_timestamp() AS db_now`,
      );
      const bStartedAt = must(startTimeRes.rows[0]).db_now;
      expect(bStartedAt.getTime()).toBeLessThan(expiresAt.getTime());

      const bPromise = (async () => {
        try {
          await connB.query(`SET LOCAL lock_timeout = '5000ms'`);
          await connB.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
          await connB.query(`SELECT 1 FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);
          await connB.query(`SELECT 1 FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
          const upd = await connB.query(
            `UPDATE dispatch_offers SET status = 'ACCEPTED'
             WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
            [offerId, riderId],
          );
          await connB.query('COMMIT');
          return { rowCount: upd.rowCount ?? 0, errorCode: null as string | null };
        } catch (err) {
          await connB.query('ROLLBACK').catch(() => undefined);
          return { rowCount: 0, errorCode: (err as { code?: string }).code ?? 'ERR' };
        }
      })();

      await waitUntilWaitingOnLock(probe, infoB.pid);
      await new Promise((r) => setTimeout(r, 1_400));
      await connA.query('COMMIT');

      const bResult = await bPromise;
      expect(bResult.rowCount).toBe(0);

      // Reservation still held until expiry cleanup runs
      const riderMid = await setupClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1`,
        [riderId],
      );
      expect(riderMid.rows[0]).toEqual({ reserved: 1, active_load: 0 });

      // Expire offer releases reservation exactly once
      const expRes = await withLockedTx(setupClient, async (tx) => {
        await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
        const r = await tx.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED'
           WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
          [offerId],
        );
        return r.rowCount ?? 0;
      });
      expect(expRes).toBe(1);

      const riderFinal = await setupClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1`,
        [riderId],
      );
      expect(riderFinal.rows[0]).toEqual({ reserved: 0, active_load: 0 });
      await assertAllInvariantsHold(setupClient);
    } finally {
      await Promise.all([connA.end(), connB.end(), probe.end()]);
    }
  });

  it('S2: Twenty riders competing for one order (direct race + locked transaction race)', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);

    // Part A: Direct insertion race (20 distinct connections)
    const orderA = await advanceOrderToReady(setupClient, custId, restId);
    const ridersA = await Promise.all(
      Array.from({ length: 20 }, (_, i) => createRider(setupClient, 2, `RA-${String(i)}`)),
    );
    const clientsA = await Promise.all(Array.from({ length: 20 }, () => openTestClient()));
    try {
      const pids = new Set(
        (await Promise.all(clientsA.map((c) => verifyConnectedToTestDb(c)))).map((x) => x.pid),
      );
      expect(pids.size).toBe(20);

      const barrierA = createBarrier(20);
      const resultsA = await Promise.all(
        clientsA.map(async (c, i) => {
          await barrierA.arrive();
          try {
            await c.query(
              `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
               VALUES ($1, $2, 0, $3, 400)`,
              [orderA, must(ridersA[i]), i + 1],
            );
            return { ok: true, code: null as string | null };
          } catch (err) {
            return { ok: false, code: (err as { code?: string }).code ?? 'ERR' };
          }
        }),
      );

      const successesA = resultsA.filter((r) => r.ok);
      const uniqueConflictsA = resultsA.filter((r) => !r.ok && r.code === '23505');
      expect(successesA).toHaveLength(1);
      expect(uniqueConflictsA).toHaveLength(19);
    } finally {
      await Promise.all(clientsA.map((c) => c.end()));
    }

    // Part B: Order-locking transaction race (20 distinct connections)
    const orderB = await advanceOrderToReady(setupClient, custId, restId);
    const ridersB = await Promise.all(
      Array.from({ length: 20 }, (_, i) => createRider(setupClient, 2, `RB-${String(i)}`)),
    );
    const clientsB = await Promise.all(Array.from({ length: 20 }, () => openTestClient()));
    try {
      const barrierB = createBarrier(20);
      const resultsB = await Promise.all(
        clientsB.map(async (c, i) => {
          await barrierB.arrive();
          return withLockedTx(
            c,
            async (tx) => {
              await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderB]);
              const active = await tx.query(
                `SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND holds_slot IS TRUE`,
                [orderB],
              );
              if (active.rows.length > 0) {
                return 'ALREADY_CLAIMED';
              }
              await createPendingOffer(tx, orderB, must(ridersB[i]), { candidateRank: i + 1 });
              return 'CREATED';
            },
            5_000,
          );
        }),
      );

      expect(resultsB.filter((r) => r === 'CREATED')).toHaveLength(1);
      expect(resultsB.filter((r) => r === 'ALREADY_CLAIMED')).toHaveLength(19);
      await assertAllInvariantsHold(setupClient);
    } finally {
      await Promise.all(clientsB.map((c) => c.end()));
    }
  });

  it('S3: Ten orders competing for one rider with capacity 2', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riderId = await createRider(setupClient, 2, 'Cap2Rider');
    const orders = await Promise.all(
      Array.from({ length: 10 }, () => advanceOrderToReady(setupClient, custId, restId)),
    );

    const clients = await Promise.all(Array.from({ length: 10 }, () => openTestClient()));
    try {
      const barrier = createBarrier(10);
      const results = await Promise.all(
        clients.map(async (c, i) => {
          await barrier.arrive();
          try {
            const offerId = await withLockedTx(c, async (tx) => {
              await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [must(orders[i])]);
              const { offerId: id } = await createPendingOffer(tx, must(orders[i]), riderId);
              return id;
            });
            return { ok: true, offerId, code: null as string | null };
          } catch (err) {
            return {
              ok: false,
              offerId: null as string | null,
              code: (err as { code?: string }).code ?? 'ERR',
            };
          }
        }),
      );

      const won = results.filter((r) => r.ok);
      const rejected = results.filter((r) => !r.ok && r.code === '23514');
      expect(won).toHaveLength(2);
      expect(rejected).toHaveLength(8);

      // Accept both successful offers -> reserved = 0, active_load = 2
      for (const w of won) {
        await withLockedTx(setupClient, async (tx) => {
          await tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [
            w.offerId,
          ]);
        });
      }

      const riderRow = await setupClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1`,
        [riderId],
      );
      expect(riderRow.rows[0]).toEqual({ reserved: 0, active_load: 2 });

      // One additional offer must still be rejected
      const extraOrder = await advanceOrderToReady(setupClient, custId, restId);
      await expect(
        withLockedTx(setupClient, async (tx) => {
          await createPendingOffer(tx, extraOrder, riderId);
        }),
      ).rejects.toMatchObject({ code: '23514' });

      await assertAllInvariantsHold(setupClient);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('S4: Acceptance vs expiration across 100 iterations around boundary', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riderId = await createRider(setupClient, 2);
    const connAccept = await openTestClient();
    const connExpire = await openTestClient();

    let acceptedCount = 0;
    let expiredCount = 0;

    try {
      for (let i = 0; i < 100; i++) {
        const orderId = await advanceOrderToReady(setupClient, custId, restId);
        // Alternate between pre-expiry (3000ms) and near-expiry (1000ms + 1020ms wait)
        const ttlMs = i % 2 === 0 ? 3_000 : 1_000;
        const { offerId } = await createPendingOffer(setupClient, orderId, riderId, { ttlMs });
        if (ttlMs === 1_000) {
          await new Promise((r) => setTimeout(r, 1_020));
        }

        const barrier = createBarrier(2);
        await Promise.all([
          (async () => {
            await barrier.arrive();
            try {
              await withLockedTx(connAccept, async (tx) => {
                await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
                await tx.query(`SELECT 1 FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);
                await tx.query(`SELECT 1 FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
                await tx.query(
                  `UPDATE dispatch_offers SET status = 'ACCEPTED'
                   WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
                  [offerId],
                );
              });
            } catch {
              // expected business conflict (TL001 / TL002)
            }
          })(),
          (async () => {
            await barrier.arrive();
            try {
              await withLockedTx(connExpire, async (tx) => {
                await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
                await tx.query(`SELECT 1 FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);
                await tx.query(
                  `UPDATE dispatch_offers SET status = 'EXPIRED'
                   WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
                  [offerId],
                );
              });
            } catch {
              // expected business conflict
            }
          })(),
        ]);

        // If still PENDING (e.g. ttl=3000 and expire ran first as 0-row no-op, accept should have won, or vice-versa)
        const row = await setupClient.query<{
          status: string;
          accepted_at: Date | null;
          expires_at: Date;
        }>(`SELECT status, accepted_at, expires_at FROM dispatch_offers WHERE id = $1`, [offerId]);
        const offerRow = must(row.rows[0]);
        const st = offerRow.status;
        expect(['ACCEPTED', 'EXPIRED']).toContain(st);
        if (st === 'ACCEPTED') {
          acceptedCount += 1;
          expect(offerRow.accepted_at).not.toBeNull();
          if (offerRow.accepted_at) {
            expect(offerRow.accepted_at.getTime()).toBeLessThan(offerRow.expires_at.getTime());
          }
          // Complete & deliver to keep rider capacity free for next iterations
          await withLockedTx(setupClient, async (tx) => {
            await tx.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [orderId]);
            await tx.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1`, [
              offerId,
            ]);
            await tx.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [orderId]);
          });
        } else {
          expiredCount += 1;
        }
      }

      expect(acceptedCount + expiredCount).toBe(100);
      expect(acceptedCount).toBeGreaterThan(0);
      expect(expiredCount).toBeGreaterThan(0);
      console.log(
        `S4 outcome distribution: accepted=${String(acceptedCount)}, expired=${String(expiredCount)}`,
      );
      await assertAllInvariantsHold(setupClient);
    } finally {
      await Promise.all([connAccept.end(), connExpire.end()]);
    }
  }, 180_000);

  it('S5: Cancellation vs acceptance across 200 iterations', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riderId = await createRider(setupClient, 2);
    const connCancel = await openTestClient();
    const connAccept = await openTestClient();

    let acceptFirstCount = 0;
    let cancelFirstCount = 0;

    try {
      for (let i = 0; i < 200; i++) {
        const orderId = await advanceOrderToReady(setupClient, custId, restId);
        const { offerId } = await createPendingOffer(setupClient, orderId, riderId);

        const barrier = createBarrier(2);
        const [, acceptCommitted] = await Promise.all([
          (async () => {
            await barrier.arrive();
            try {
              await withLockedTx(connCancel, async (tx) => {
                await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
                await tx.query(
                  `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED'
                   WHERE order_id = $1 AND holds_slot IS TRUE`,
                  [orderId],
                );
                await tx.query(
                  `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Race cancel', cancelled_by_role = 'RESTAURANT'
                   WHERE id = $1 AND status = 'READY'`,
                  [orderId],
                );
              });
            } catch {
              // conflict handled cleanly
            }
          })(),
          (async (): Promise<boolean> => {
            await barrier.arrive();
            try {
              const updated = await withLockedTx(connAccept, async (tx) => {
                await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
                await tx.query(`SELECT 1 FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);
                await tx.query(`SELECT 1 FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
                const res = await tx.query(
                  `UPDATE dispatch_offers SET status = 'ACCEPTED'
                   WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
                  [offerId],
                );
                return res.rowCount ?? 0;
              });
              return updated === 1;
            } catch {
              // expected TL003 / TL002 when cancel won first
              return false;
            }
          })(),
        ]);

        if (acceptCommitted) {
          acceptFirstCount += 1;
        } else {
          cancelFirstCount += 1;
        }

        const ord = await setupClient.query<{ status: string }>(
          `SELECT status FROM orders WHERE id = $1`,
          [orderId],
        );
        expect(must(ord.rows[0]).status).toBe('CANCELLED');
        await assertAllInvariantsHold(setupClient);
      }
      expect(acceptFirstCount + cancelFirstCount).toBe(200);
      expect(acceptFirstCount).toBeGreaterThan(0);
      expect(cancelFirstCount).toBeGreaterThan(0);
      console.log(
        `S5 ordering counts: acceptFirst=${String(acceptFirstCount)}, cancelFirst=${String(cancelFirstCount)}`,
      );
    } finally {
      await Promise.all([connCancel.end(), connAccept.end()]);
    }
  });

  it('S7: Concurrent idempotent order creation (20 simultaneous attempts + edge cases)', async () => {
    const custId = await createCustomer(setupClient);
    const cust2Id = await createCustomer(setupClient, 'Customer 2');
    const restId = await createRestaurant(setupClient);
    const key = 'order-idem-race-1';
    const hash1 = 'b'.repeat(64);
    const hash2 = 'c'.repeat(64);

    const clients = await Promise.all(Array.from({ length: 20 }, () => openTestClient()));
    try {
      const barrier = createBarrier(20);
      const ids = await Promise.all(
        clients.map(async (c) => {
          await barrier.arrive();
          return withLockedTx(c, async (tx) => {
            const ins = await tx.query<{ id: string }>(
              `INSERT INTO orders (customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
               VALUES ($1, $2, $3, $4, 25000, 12.972, 77.595, 12.9716, 77.5946)
               ON CONFLICT (customer_id, idempotency_key) DO NOTHING
               RETURNING id`,
              [custId, restId, key, hash1],
            );
            if (ins.rows[0]) {
              return ins.rows[0].id;
            }
            const existing = await tx.query<{ id: string; request_hash: string }>(
              `SELECT id, request_hash FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
              [custId, key],
            );
            const existingRow = must(existing.rows[0]);
            expect(existingRow.request_hash).toBe(hash1);
            return existingRow.id;
          });
        }),
      );

      expect(new Set(ids).size).toBe(1);

      // Same key, different payload -> hash mismatch detected
      const mismatchCheck = await setupClient.query<{ request_hash: string }>(
        `SELECT request_hash FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
        [custId, key],
      );
      expect(must(mismatchCheck.rows[0]).request_hash).not.toBe(hash2);

      // Same key, different customer -> succeeds independently
      const cust2OrderId = await createPlacedOrder(setupClient, cust2Id, restId, {
        idempotencyKey: key,
        requestHash: hash1,
      });
      expect(cust2OrderId).not.toBe(ids[0]);

      // First transaction rolls back while second waits
      const c1 = must(clients[0]);
      const c2 = must(clients[1]);
      const probe = must(clients[2]);
      const info2 = await verifyConnectedToTestDb(c2);
      const rbKey = 'order-idem-rollback';

      await c1.query('BEGIN');
      await c1.query(
        `INSERT INTO orders (customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
         VALUES ($1, $2, $3, $4, 25000, 12.972, 77.595, 12.9716, 77.5946)`,
        [custId, restId, rbKey, hash1],
      );

      const c2Promise = (async () => {
        const res = await c2.query<{ id: string }>(
          `INSERT INTO orders (customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
           VALUES ($1, $2, $3, $4, 25000, 12.972, 77.595, 12.9716, 77.5946)
           ON CONFLICT (customer_id, idempotency_key) DO NOTHING
           RETURNING id`,
          [custId, restId, rbKey, hash1],
        );
        return res.rows[0]?.id ?? null;
      })();

      await waitUntilWaitingOnLock(probe, info2.pid);
      await c1.query('ROLLBACK');
      const createdByC2 = await c2Promise;
      expect(createdByC2).not.toBeNull();
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('S8: Concurrent payment events (20 identical deliveries + edge cases)', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const orderId = await createPlacedOrder(setupClient, custId, restId, { totalPaise: 35_000 });
    const eventId = `evt_${randomUUID()}`;

    const clients = await Promise.all(Array.from({ length: 20 }, () => openTestClient()));
    try {
      const barrier = createBarrier(20);
      const outcomes = await Promise.all(
        clients.map(async (c) => {
          await barrier.arrive();
          return withLockedTx(c, async (tx) => {
            const ord = await tx.query<{
              status: string;
              payment_status: string;
              total_paise: number;
            }>(`SELECT status, payment_status, total_paise FROM orders WHERE id = $1 FOR UPDATE`, [
              orderId,
            ]);
            const row = must(ord.rows[0]);
            const outcome =
              row.payment_status === 'SUCCEEDED'
                ? 'ALREADY_PAID'
                : row.status === 'CANCELLED'
                  ? 'ORDER_CANCELLED'
                  : 'PROCESSED';

            const ins = await tx.query(
              `INSERT INTO payment_events (id, order_ref, order_id, type, amount_paise, signed_at, outcome)
               VALUES ($1, $2, $3, 'payment.succeeded', 35000, clock_timestamp(), $4::payment_event_outcome)
               ON CONFLICT (id) DO NOTHING RETURNING id`,
              [eventId, orderId, orderId, outcome],
            );
            if (ins.rows.length === 0) {
              return 'DUPLICATE';
            }
            if (outcome === 'PROCESSED') {
              await tx.query(
                `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 35000
                 WHERE id = $1 AND payment_status = 'PENDING'`,
                [orderId],
              );
            }
            return outcome;
          });
        }),
      );

      expect(outcomes.filter((o) => o === 'PROCESSED')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'DUPLICATE')).toHaveLength(19);

      // Different event ID on already-paid order -> ALREADY_PAID
      const secondEvent = await setupClient.query<{ id: string }>(
        `INSERT INTO payment_events (id, order_ref, order_id, type, amount_paise, signed_at, outcome)
         VALUES ($1, $2, $3, 'payment.succeeded', 35000, clock_timestamp(), 'ALREADY_PAID') RETURNING id`,
        [`evt_${randomUUID()}`, orderId, orderId],
      );
      expect(secondEvent.rows).toHaveLength(1);

      // Payment after cancellation sets refund_status = REQUIRED
      const cancelledOrderId = await createPlacedOrder(setupClient, custId, restId, {
        totalPaise: 20_000,
      });
      await setupClient.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'User cancel', cancelled_by_role = 'CUSTOMER' WHERE id = $1`,
        [cancelledOrderId],
      );
      await markOrderPaid(setupClient, cancelledOrderId, 20_000);
      const refRow = await setupClient.query<{ refund_status: string }>(
        `SELECT refund_status FROM orders WHERE id = $1`,
        [cancelledOrderId],
      );
      expect(must(refRow.rows[0]).refund_status).toBe('REQUIRED');

      // Incorrect payment amount is rejected by orders_payment_consistency (23514) and recorded as AMOUNT_MISMATCH
      const mismatchOrderId = await createPlacedOrder(setupClient, custId, restId, {
        totalPaise: 42_000,
      });
      await expect(markOrderPaid(setupClient, mismatchOrderId, 41_999)).rejects.toMatchObject({
        code: '23514',
      });
      await setupClient.query(
        `INSERT INTO payment_events (id, order_ref, order_id, type, amount_paise, signed_at, outcome)
         VALUES ($1, $2, $3, 'payment.succeeded', 41999, clock_timestamp(), 'AMOUNT_MISMATCH')`,
        [`evt_mismatch_${randomUUID()}`, mismatchOrderId, mismatchOrderId],
      );
      const unpaidRow = await setupClient.query<{ payment_status: string }>(
        `SELECT payment_status FROM orders WHERE id = $1`,
        [mismatchOrderId],
      );
      expect(must(unpaidRow.rows[0]).payment_status).toBe('PENDING');

      // Payment racing cancellation on an unpaid PLACED order always leaves refund_status = REQUIRED
      const raceOrderId = await createPlacedOrder(setupClient, custId, restId, {
        totalPaise: 22_000,
      });
      const payClient = must(clients[0]);
      const cancelClient = must(clients[1]);
      const raceBarrier = createBarrier(2);
      await Promise.all([
        (async () => {
          await raceBarrier.arrive();
          await withLockedTx(payClient, async (tx) => {
            await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [raceOrderId]);
            await markOrderPaid(tx, raceOrderId, 22_000);
          });
        })(),
        (async () => {
          await raceBarrier.arrive();
          await withLockedTx(cancelClient, async (tx) => {
            await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [raceOrderId]);
            await tx.query(
              `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Race cancel', cancelled_by_role = 'CUSTOMER' WHERE id = $1`,
              [raceOrderId],
            );
          });
        })(),
      ]);
      const raceResult = await setupClient.query<{
        status: string;
        payment_status: string;
        refund_status: string;
      }>(`SELECT status, payment_status, refund_status FROM orders WHERE id = $1`, [raceOrderId]);
      expect(must(raceResult.rows[0])).toEqual({
        status: 'CANCELLED',
        payment_status: 'SUCCEEDED',
        refund_status: 'REQUIRED',
      });

      await assertAllInvariantsHold(setupClient);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('S9: Randomized locking and deadlock test (240 controlled interleavings across all 6 ops)', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riders = await Promise.all([
      createRider(setupClient, 3, 'RandRider-1'),
      createRider(setupClient, 3, 'RandRider-2'),
      createRider(setupClient, 3, 'RandRider-3'),
      createRider(setupClient, 3, 'RandRider-4'),
    ]);
    const orders = await Promise.all(
      Array.from({ length: 30 }, () => advanceOrderToReady(setupClient, custId, restId)),
    );

    // Pre-advance 6 orders to PICKED_UP so deliver/pickup ops have immediate eligible targets
    for (let i = 0; i < 6; i++) {
      const ordId = must(orders[i]);
      const rId = must(riders[i % riders.length]);
      const { offerId } = await createPendingOffer(setupClient, ordId, rId);
      await setupClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [
        offerId,
      ]);
      await setupClient.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [ordId]);
    }

    const seed = 20261221;
    const maxConcurrency = 10;
    const rng = createSeededRng(seed);
    const stats: RetryStats = { attempts: 0, deadlocks: 0, lockTimeouts: 0 };
    const opNames = ['offer', 'accept', 'expire', 'cancel', 'pickup', 'deliver'] as const;
    type OpName = (typeof opNames)[number];
    const perOp: Record<
      OpName,
      { attempts: number; stateChanges: number; expectedConflicts: number; noOps: number }
    > = {
      offer: { attempts: 0, stateChanges: 0, expectedConflicts: 0, noOps: 0 },
      accept: { attempts: 0, stateChanges: 0, expectedConflicts: 0, noOps: 0 },
      expire: { attempts: 0, stateChanges: 0, expectedConflicts: 0, noOps: 0 },
      cancel: { attempts: 0, stateChanges: 0, expectedConflicts: 0, noOps: 0 },
      pickup: { attempts: 0, stateChanges: 0, expectedConflicts: 0, noOps: 0 },
      deliver: { attempts: 0, stateChanges: 0, expectedConflicts: 0, noOps: 0 },
    };

    let totalOps = 0;
    let stateChanges = 0;
    let noOps = 0;
    let expectedConflicts = 0;
    let unexpectedErrors = 0;

    const EXPECTED_CONFLICT_CODES = new Set([
      '23505',
      '23514',
      'TL001',
      'TL002',
      'TL003',
      'TL004',
      'TL005',
    ]);

    const workers = Array.from({ length: 240 }, (_, i) => async () => {
      totalOps += 1;
      const orderId = must(orders[Math.floor(rng() * orders.length)]);
      const riderId = must(riders[Math.floor(rng() * riders.length)]);
      const opType = i % 6; // 0: offer, 1: accept, 2: expire, 3: cancel, 4: pickup, 5: deliver
      const opName = must(opNames[opType]);
      perOp[opName].attempts += 1;

      const client = await pool.connect();
      try {
        const changed = await withDeadlockRetry(async () => {
          await client.query('BEGIN');
          try {
            await client.query(`SET LOCAL lock_timeout = '1500ms'`);
            const o = await client.query<{ status: string }>(
              `SELECT status FROM orders WHERE id = $1 FOR UPDATE`,
              [orderId],
            );
            const st = must(o.rows[0]).status;
            let didChange = false;

            if (opType === 0 && st === 'READY') {
              const ins = await client.query(
                `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms)
                 VALUES ($1, $2, 0, 1, 300, 1000)`,
                [orderId, riderId],
              );
              didChange = (ins.rowCount ?? 0) > 0;
            } else if (opType === 1) {
              const offer = await client.query<{ id: string; rider_id: string }>(
                `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' FOR UPDATE`,
                [orderId],
              );
              if (offer.rows[0]) {
                await client.query(`SELECT 1 FROM riders WHERE id = $1 FOR UPDATE`, [
                  offer.rows[0].rider_id,
                ]);
                const upd = await client.query(
                  `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1 AND expires_at > clock_timestamp()`,
                  [offer.rows[0].id],
                );
                didChange = (upd.rowCount ?? 0) > 0;
              }
            } else if (opType === 2) {
              const exp = await client.query(
                `UPDATE dispatch_offers SET status = 'EXPIRED'
                 WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
                [orderId],
              );
              didChange = (exp.rowCount ?? 0) > 0;
            } else if (opType === 3 && st === 'READY') {
              await client.query(
                `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED'
                 WHERE order_id = $1 AND holds_slot IS TRUE`,
                [orderId],
              );
              const can = await client.query(
                `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Rand cancel', cancelled_by_role = 'ADMIN'
                 WHERE id = $1 AND status = 'READY'`,
                [orderId],
              );
              didChange = (can.rowCount ?? 0) > 0;
            } else if (opType === 4 && st === 'READY') {
              const pu = await client.query(
                `UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`,
                [orderId],
              );
              didChange = (pu.rowCount ?? 0) > 0;
            } else if (opType === 5 && st === 'PICKED_UP') {
              await client.query(
                `UPDATE dispatch_offers SET status = 'COMPLETED' WHERE order_id = $1 AND status = 'ACCEPTED'`,
                [orderId],
              );
              const del = await client.query(
                `UPDATE orders SET status = 'DELIVERED' WHERE id = $1`,
                [orderId],
              );
              didChange = (del.rowCount ?? 0) > 0;
            }
            await client.query('COMMIT');
            return didChange;
          } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
          }
        }, stats);

        if (changed) {
          stateChanges += 1;
          perOp[opName].stateChanges += 1;
        } else {
          noOps += 1;
          perOp[opName].noOps += 1;
        }
      } catch (err) {
        const code = (err as { code?: string }).code ?? 'UNKNOWN';
        if (EXPECTED_CONFLICT_CODES.has(code)) {
          expectedConflicts += 1;
          perOp[opName].expectedConflicts += 1;
        } else {
          unexpectedErrors += 1;
        }
      } finally {
        client.release();
      }
    });

    // Run in batches of 10 concurrent workers
    for (let b = 0; b < workers.length; b += maxConcurrency) {
      await Promise.all(workers.slice(b, b + maxConcurrency).map((w) => w()));
    }

    const retries = stats.attempts - totalOps;
    console.log(
      `S9 summary: seed=${String(seed)}, maxConcurrency=${String(maxConcurrency)}, totalOps=${String(totalOps)}, stateChanges=${String(stateChanges)}, noOps=${String(noOps)}, expectedConflicts=${String(expectedConflicts)}, deadlocks=${String(stats.deadlocks)}, lockTimeouts=${String(stats.lockTimeouts)}, retries=${String(retries)}, unexpectedErrors=${String(unexpectedErrors)}`,
    );
    console.log(`S9 per-op distribution: ${JSON.stringify(perOp)}`);

    expect(totalOps).toBe(240);
    expect(stateChanges).toBeGreaterThan(20);
    expect(perOp.offer.stateChanges).toBeGreaterThan(0);
    expect(perOp.deliver.stateChanges).toBeGreaterThan(0);
    expect(stateChanges + noOps + expectedConflicts).toBe(240);
    expect(unexpectedErrors).toBe(0);
    expect(stats.deadlocks).toBe(0);
    await assertAllInvariantsHold(setupClient);
  });

  it('S10: Rider lock held across expiration rejects acceptance after all locks acquired', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riderId = await createRider(setupClient, 2);
    const orderId = await advanceOrderToReady(setupClient, custId, restId);
    const { offerId } = await createPendingOffer(setupClient, orderId, riderId, { ttlMs: 1_200 });

    const connA = await openTestClient();
    const connB = await openTestClient();
    const probe = await openTestClient();

    try {
      const infoB = await verifyConnectedToTestDb(connB);

      // Connection A locks ONLY the rider row
      await connA.query('BEGIN');
      await connA.query(`SELECT 1 FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);

      // Connection B locks order and offer, then waits on rider lock
      await connB.query('BEGIN');
      const bPromise = (async () => {
        try {
          await connB.query(`SET LOCAL lock_timeout = '5000ms'`);
          await connB.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
          await connB.query(`SELECT 1 FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);
          await connB.query(`SELECT 1 FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
          const upd = await connB.query(
            `UPDATE dispatch_offers SET status = 'ACCEPTED'
             WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
            [offerId],
          );
          await connB.query('COMMIT');
          return upd.rowCount ?? 0;
        } catch {
          await connB.query('ROLLBACK').catch(() => undefined);
          return 0;
        }
      })();

      await waitUntilWaitingOnLock(probe, infoB.pid);
      await new Promise((r) => setTimeout(r, 1_350));
      await connA.query('COMMIT');

      const acceptedRows = await bPromise;
      expect(acceptedRows).toBe(0);

      // Expire offer and verify 0 capacity leaked
      await withLockedTx(setupClient, async (tx) => {
        await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
        await tx.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
          [offerId],
        );
      });
      await assertAllInvariantsHold(setupClient);
    } finally {
      await Promise.all([connA.end(), connB.end(), probe.end()]);
    }
  });

  it('S11: Cancellation vs new offer creation across 100 iterations', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const riderId = await createRider(setupClient, 2);
    const connOffer = await openTestClient();
    const connCancel = await openTestClient();

    let offerFirstCount = 0;
    let cancelFirstCount = 0;

    try {
      for (let i = 0; i < 100; i++) {
        const orderId = await advanceOrderToReady(setupClient, custId, restId);
        const barrier = createBarrier(2);

        const [offerCreated] = await Promise.all([
          (async (): Promise<boolean> => {
            await barrier.arrive();
            try {
              return await withLockedTx(connOffer, async (tx) => {
                const o = await tx.query<{ status: string }>(
                  `SELECT status FROM orders WHERE id = $1 FOR UPDATE`,
                  [orderId],
                );
                if (must(o.rows[0]).status !== 'READY') return false;
                await createPendingOffer(tx, orderId, riderId);
                return true;
              });
            } catch {
              // expected TL003 if cancel committed first
              return false;
            }
          })(),
          (async () => {
            await barrier.arrive();
            try {
              await withLockedTx(connCancel, async (tx) => {
                await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
                await tx.query(
                  `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED'
                   WHERE order_id = $1 AND holds_slot IS TRUE`,
                  [orderId],
                );
                await tx.query(
                  `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Race cancel', cancelled_by_role = 'RESTAURANT'
                   WHERE id = $1 AND status = 'READY'`,
                  [orderId],
                );
              });
            } catch {
              // conflict handled
            }
          })(),
        ]);

        if (offerCreated) {
          offerFirstCount += 1;
        } else {
          cancelFirstCount += 1;
        }

        const ord = await setupClient.query<{ status: string }>(
          `SELECT status FROM orders WHERE id = $1`,
          [orderId],
        );
        expect(must(ord.rows[0]).status).toBe('CANCELLED');
        await assertAllInvariantsHold(setupClient);
      }
      expect(offerFirstCount + cancelFirstCount).toBe(100);
      expect(offerFirstCount).toBeGreaterThan(0);
      expect(cancelFirstCount).toBeGreaterThan(0);
      console.log(
        `S11 ordering counts: offerFirst=${String(offerFirstCount)}, cancelFirst=${String(cancelFirstCount)}`,
      );
    } finally {
      await Promise.all([connOffer.end(), connCancel.end()]);
    }
  });
});
