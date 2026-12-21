import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  advanceOrderToReady,
  createCustomer,
  createPendingOffer,
  createRestaurant,
  createRider,
} from './helpers/fixtures.js';
import { assertAllInvariantsHold } from './helpers/invariants.js';
import { must, openTestClient, truncateTestTables, withLockedTx } from './helpers/test-database.js';

describe('Stale dispatch worker and recovery protocol (S6, tomato_live_test)', () => {
  let setupClient: Client;
  let workerA: Client;
  let workerB: Client;

  beforeAll(async () => {
    setupClient = await openTestClient();
    workerA = await openTestClient();
    workerB = await openTestClient();
  });

  afterAll(async () => {
    await Promise.all([setupClient.end(), workerA.end(), workerB.end()]);
  });

  beforeEach(async () => {
    await truncateTestTables(setupClient);
  });

  it('S6: prevents stale dispatch worker from overwriting newer offer or round/version', async () => {
    const custId = await createCustomer(setupClient);
    const restId = await createRestaurant(setupClient);
    const rider1 = await createRider(setupClient, 2, 'Rider 1');
    const rider2 = await createRider(setupClient, 2, 'Rider 2');
    const orderId = await advanceOrderToReady(setupClient, custId, restId);

    // Worker A reads stale snapshot: dispatch_round = 0, version = 3
    const snapRes = await workerA.query<{ dispatch_round: number; version: number }>(
      `SELECT dispatch_round, version FROM orders WHERE id = $1`,
      [orderId],
    );
    const snapRow = must(snapRes.rows[0]);
    const seenRound = snapRow.dispatch_round;
    const seenVersion = snapRow.version;

    // Worker B creates a valid pending offer and clears next_dispatch_at (bumps version)
    await withLockedTx(workerB, async (tx) => {
      await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
      await createPendingOffer(tx, orderId, rider1, { dispatchRound: seenRound });
      await tx.query(
        `UPDATE orders SET next_dispatch_at = NULL WHERE id = $1 AND status = 'READY'`,
        [orderId],
      );
    });

    // Worker A attempts stale "no rider found" retry update guarded by version & dispatch_round & no active claim
    const staleRetryUpdated = await withLockedTx(workerA, async (tx) => {
      const o = await tx.query<{ status: string; dispatch_round: number; version: number }>(
        `SELECT status, dispatch_round, version FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const row = must(o.rows[0]);
      if (
        row.status !== 'READY' ||
        row.dispatch_round !== seenRound ||
        row.version !== seenVersion
      ) {
        return 0;
      }
      const res = await tx.query(
        `UPDATE orders
         SET dispatch_round = dispatch_round + 1,
             next_dispatch_at = clock_timestamp() + interval '2 seconds'
         WHERE id = $1 AND status = 'READY' AND dispatch_round = $2 AND version = $3
           AND NOT EXISTS (SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND holds_slot IS TRUE)`,
        [orderId, seenRound, seenVersion],
      );
      return res.rowCount ?? 0;
    });

    expect(staleRetryUpdated).toBe(0);

    // Part 2: Offer expires -> Worker B advances round to 1 -> stale Worker A (round 0, old version) attempts another offer
    const offerRow = await setupClient.query<{ id: string }>(
      `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    // Simulate expiry by creating short-lived offer? Instead, reject offer1 (terminal) and advance round to 1
    await setupClient.query(`UPDATE dispatch_offers SET status = 'REJECTED' WHERE id = $1`, [
      must(offerRow.rows[0]).id,
    ]);
    await withLockedTx(workerB, async (tx) => {
      await tx.query(
        `UPDATE orders SET dispatch_round = dispatch_round + 1, next_dispatch_at = clock_timestamp() WHERE id = $1 AND status = 'READY'`,
        [orderId],
      );
    });

    // Stale Worker A tries to insert an offer using seenRound=0 and seenVersion
    const staleOfferInserted = await withLockedTx(workerA, async (tx) => {
      const o = await tx.query<{ status: string; dispatch_round: number; version: number }>(
        `SELECT status, dispatch_round, version FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const row = must(o.rows[0]);
      if (
        row.status !== 'READY' ||
        row.dispatch_round !== seenRound ||
        row.version !== seenVersion
      ) {
        return false;
      }
      await createPendingOffer(tx, orderId, rider2, { dispatchRound: seenRound });
      return true;
    });

    expect(staleOfferInserted).toBe(false);
    await assertAllInvariantsHold(setupClient);
  });
});
