import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { openTestClient, truncateTestTables, withLockedTx } from './helpers/test-database.js';

async function expectSqlError(
  client: Client,
  expectedCode: string,
  fn: () => Promise<unknown>,
): Promise<{ code?: string; constraint?: string }> {
  await client.query('SAVEPOINT sp_err');
  try {
    await fn();
    throw new Error(`Expected PostgreSQL error ${expectedCode} but query succeeded`);
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_err');
    const pgErr = err as { code?: string; constraint?: string; message?: string };
    expect(pgErr.code, pgErr.message).toBe(expectedCode);
    return {
      ...(pgErr.code !== undefined ? { code: pgErr.code } : {}),
      ...(pgErr.constraint !== undefined ? { constraint: pgErr.constraint } : {}),
    };
  } finally {
    await client.query('RELEASE SAVEPOINT sp_err');
  }
}

describe('PostgreSQL schema catalog and constraint verification (tomato_live_test)', () => {
  let client: Client;

  beforeAll(async () => {
    client = await openTestClient();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateTestTables(client);
  });

  it('verifies PostgreSQL catalog objects in tomato_live_test', async () => {
    const tables = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename`,
    );
    expect(tables.rows).toHaveLength(11);

    const enums = await client.query<{ typname: string }>(
      `SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e'`,
    );
    expect(enums.rows).toHaveLength(9);

    const checks = await client.query<{ conname: string }>(
      `SELECT c.conname FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public' AND c.contype = 'c'`,
    );
    expect(checks.rows).toHaveLength(60);

    const triggers = await client.query<{ tgname: string; tgenabled: string }>(
      `SELECT tg.tgname, tg.tgenabled FROM pg_trigger tg JOIN pg_class r ON r.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public' AND NOT tg.tgisinternal ORDER BY tg.tgname`,
    );
    expect(triggers.rows).toEqual([
      { tgname: 'dispatch_offers_capacity', tgenabled: 'O' },
      { tgname: 'dispatch_offers_guard', tgenabled: 'O' },
      { tgname: 'orders_guard', tgenabled: 'O' },
      { tgname: 'riders_touch_updated_at', tgenabled: 'O' },
    ]);

    const fks = await client.query<{ conname: string }>(
      `SELECT c.conname FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public' AND c.contype = 'f'`,
    );
    const fkNames = fks.rows.map((r) => r.conname);
    expect(fkNames).toEqual(
      expect.arrayContaining(['customers_user_fkey', 'restaurants_user_fkey', 'riders_user_fkey']),
    );

    const uniqIdx = await client.query<{ relname: string }>(
      `SELECT i.relname FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public' AND ix.indisunique`,
    );
    const uniqNames = uniqIdx.rows.map((r) => r.relname);
    expect(uniqNames).toEqual(
      expect.arrayContaining([
        'users_email_key',
        'users_id_role_key',
        'menu_items_restaurant_name_key',
        'orders_customer_idempotency_key',
        'dispatch_offers_one_active_claim_per_order',
      ]),
    );
  });

  it('enforces role-specific composite foreign keys and invalid foreign keys', async () => {
    await withLockedTx(client, async (tx) => {
      const custId = await createCustomer(tx);
      const restId = await createRestaurant(tx);

      // Customer user cannot get a Rider profile (composite FK / role CHECK)
      await expectSqlError(tx, '23503', () =>
        tx.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'RIDER', 2)`, [custId]),
      );

      // Customer user cannot force role='CUSTOMER' into riders (role CHECK)
      await expectSqlError(tx, '23514', () =>
        tx.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'CUSTOMER', 2)`, [custId]),
      );

      // Rider user cannot get a Restaurant profile
      const riderId = await createRider(tx, 2);
      await expectSqlError(tx, '23503', () =>
        tx.query(
          `INSERT INTO restaurants (id, role, name, lat, lng) VALUES ($1, 'RESTAURANT', 'Bad', 12.9, 77.5)`,
          [riderId],
        ),
      );

      // Restaurant user cannot get a Customer profile
      await expectSqlError(tx, '23503', () =>
        tx.query(
          `INSERT INTO customers (id, role, home_lat, home_lng) VALUES ($1, 'CUSTOMER', 12.9, 77.5)`,
          [restId],
        ),
      );

      // Order with nonexistent customer FK fails
      await expectSqlError(tx, '23503', () => createPlacedOrder(tx, randomUUID(), restId));
    });
  });

  it('enforces rider capacity, counter non-negativity, coordinates, money, and item quantities', async () => {
    await withLockedTx(client, async (tx) => {
      const custId = await createCustomer(tx);
      const restId = await createRestaurant(tx);
      const riderUserId = randomUUID();
      await tx.query(`INSERT INTO users (id, role, display_name) VALUES ($1, 'RIDER', 'R')`, [
        riderUserId,
      ]);

      await expectSqlError(tx, '23514', () =>
        tx.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'RIDER', 0)`, [riderUserId]),
      );
      await expectSqlError(tx, '23514', () =>
        tx.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'RIDER', -1)`, [riderUserId]),
      );

      const riderId = await createRider(tx, 1);
      await expectSqlError(tx, '23514', () =>
        tx.query(`UPDATE riders SET reserved = -1 WHERE id = $1`, [riderId]),
      );
      await expectSqlError(tx, '23514', () =>
        tx.query(`UPDATE riders SET active_load = -1 WHERE id = $1`, [riderId]),
      );

      // Invalid coordinates
      await expectSqlError(tx, '23514', () =>
        tx.query(
          `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
           VALUES ($1, $2, $3, 'k-lat', $4, 1000, 91, 77.5, 12.9, 77.5)`,
          [randomUUID(), custId, restId, 'a'.repeat(64)],
        ),
      );

      // Invalid monetary total_paise = 0
      await expectSqlError(tx, '23514', () =>
        createPlacedOrder(tx, custId, restId, { totalPaise: 0 }),
      );

      // Invalid order item quantity = 0
      const orderId = await createPlacedOrder(tx, custId, restId);
      await expectSqlError(tx, '23514', () =>
        tx.query(
          `INSERT INTO order_items (order_id, line_no, name, unit_price_paise, quantity) VALUES ($1, 1, 'Item', 500, 0)`,
          [orderId],
        ),
      );
    });
  });

  it('enforces idempotency, payment event uniqueness, initial order guard, payment consistency, and immutability', async () => {
    await withLockedTx(client, async (tx) => {
      const custId = await createCustomer(tx);
      const restId = await createRestaurant(tx);

      // Invalid initial order state (READY)
      await expectSqlError(tx, 'TL004', () =>
        tx.query(
          `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, status, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
           VALUES ($1, $2, $3, 'bad-init', $4, 'READY', 1000, 12.9, 77.5, 12.9, 77.5)`,
          [randomUUID(), custId, restId, 'a'.repeat(64)],
        ),
      );

      const orderId = await createPlacedOrder(tx, custId, restId, {
        idempotencyKey: 'dup-key',
        totalPaise: 30_000,
      });

      // Duplicate idempotency key for same customer
      await expectSqlError(tx, '23505', () =>
        createPlacedOrder(tx, custId, restId, { idempotencyKey: 'dup-key', totalPaise: 30_000 }),
      );

      // Duplicate payment event ID
      await tx.query(
        `INSERT INTO payment_events (id, order_ref, order_id, type, amount_paise, signed_at, outcome)
         VALUES ('evt_1', $1, $2, 'payment.succeeded', 30000, clock_timestamp(), 'PROCESSED')`,
        [orderId, orderId],
      );
      await expectSqlError(tx, '23505', () =>
        tx.query(
          `INSERT INTO payment_events (id, order_ref, order_id, type, amount_paise, signed_at, outcome)
           VALUES ('evt_1', $1, $2, 'payment.succeeded', 30000, clock_timestamp(), 'PROCESSED')`,
          [orderId, orderId],
        ),
      );

      // Partial payment details & incorrect amount
      await expectSqlError(tx, '23514', () =>
        tx.query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = NULL WHERE id = $1`,
          [orderId],
        ),
      );
      await expectSqlError(tx, '23514', () =>
        tx.query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 29999 WHERE id = $1`,
          [orderId],
        ),
      );

      await markOrderPaid(tx, orderId, 30_000);

      // Payment regression & immutable paid_amount_paise
      await expectSqlError(tx, 'TL007', () =>
        tx.query(
          `UPDATE orders SET payment_status = 'PENDING', paid_at = NULL, paid_amount_paise = NULL WHERE id = $1`,
          [orderId],
        ),
      );
      await expectSqlError(tx, 'TL007', () =>
        tx.query(`UPDATE orders SET paid_amount_paise = 100 WHERE id = $1`, [orderId]),
      );

      // Editing historical timestamps or deleting order
      await tx.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [orderId]);
      await expectSqlError(tx, 'TL006', () =>
        tx.query(`UPDATE orders SET accepted_at = clock_timestamp() WHERE id = $1`, [orderId]),
      );
      await expectSqlError(tx, 'TL006', () =>
        tx.query(`DELETE FROM orders WHERE id = $1`, [orderId]),
      );
    });
  });

  it('rejects all 23 illegal order state transitions and enforces offer/capacity invariants', async () => {
    const statuses = [
      'PLACED',
      'ACCEPTED',
      'READY',
      'PICKED_UP',
      'DELIVERED',
      'CANCELLED',
    ] as const;
    const legalTransitions = new Set([
      'PLACED>ACCEPTED',
      'ACCEPTED>READY',
      'READY>PICKED_UP',
      'PICKED_UP>DELIVERED',
      'PLACED>CANCELLED',
      'ACCEPTED>CANCELLED',
      'READY>CANCELLED',
    ]);

    const custId = await createCustomer(client);
    const restId = await createRestaurant(client);
    const riderId = await createRider(client, 1);

    for (const from of statuses) {
      for (const to of statuses) {
        if (from === to) continue;
        const pair = `${from}>${to}`;
        if (legalTransitions.has(pair)) continue;

        await client.query('BEGIN');
        try {
          const orderId = await createPlacedOrder(client, custId, restId);
          await markOrderPaid(client, orderId, 25_000);
          if (from !== 'PLACED') {
            if (from === 'CANCELLED') {
              await client.query(
                `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'test', cancelled_by_role = 'CUSTOMER' WHERE id = $1`,
                [orderId],
              );
            } else {
              await client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [orderId]);
              if (from !== 'ACCEPTED') {
                await client.query(`UPDATE orders SET status = 'READY' WHERE id = $1`, [orderId]);
                if (from !== 'READY') {
                  const { offerId } = await createPendingOffer(client, orderId, riderId);
                  await client.query(
                    `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`,
                    [offerId],
                  );
                  await client.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [
                    orderId,
                  ]);
                  if (from === 'DELIVERED') {
                    await client.query(
                      `UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1`,
                      [offerId],
                    );
                    await client.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [
                      orderId,
                    ]);
                  }
                }
              }
            }
          }

          await expectSqlError(client, 'TL004', () =>
            client.query(`UPDATE orders SET status = $2::order_status WHERE id = $1`, [
              orderId,
              to,
            ]),
          );
        } finally {
          await client.query('ROLLBACK');
        }
      }
    }

    // Offer invariants: early expiry, duplicate release, multiple terminal offers allowed, simultaneous active blocked, delete blocked
    await withLockedTx(client, async (tx) => {
      const orderId = await advanceOrderToReady(tx, custId, restId);
      const { offerId } = await createPendingOffer(tx, orderId, riderId, { ttlMs: 30_000 });

      // Early expiration rejected
      await expectSqlError(tx, 'TL002', () =>
        tx.query(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1`, [offerId]),
      );

      // Direct offer delete rejected
      await expectSqlError(tx, 'TL006', () =>
        tx.query(`DELETE FROM dispatch_offers WHERE id = $1`, [offerId]),
      );

      // Reject offer -> terminal (holds_slot = NULL), then a second offer for same order succeeds & can also become terminal
      await tx.query(`UPDATE dispatch_offers SET status = 'REJECTED' WHERE id = $1`, [offerId]);

      // Terminal offer cannot be re-accepted or released again
      await expectSqlError(tx, 'TL002', () =>
        tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]),
      );

      const { offerId: offer2Id } = await createPendingOffer(tx, orderId, riderId, {
        ttlMs: 1_000,
        candidateRank: 2,
      });
      await tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [offer2Id]);

      // Simultaneous PENDING + ACCEPTED for same order blocked by unique index
      const rider2 = await createRider(tx, 2, 'Rider 2');
      await expectSqlError(tx, '23505', () => createPendingOffer(tx, orderId, rider2));
    });

    await assertAllInvariantsHold(client);
  });

  it('enforces D14-D24 offer, assignment, delivery, cancellation, and immutability invariants', async () => {
    const custId = await createCustomer(client);
    const restId = await createRestaurant(client);
    const riderId = await createRider(client, 2, 'D14-Rider');
    const rider2Id = await createRider(client, 2, 'D14-Rider-2');

    // D14: PICKED_UP without an accepted assignment -> TL005
    await withLockedTx(client, async (tx) => {
      const orderId = await advanceOrderToReady(tx, custId, restId);
      await expectSqlError(tx, 'TL005', () =>
        tx.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [orderId]),
      );
    });

    // D15: Offer for PLACED, CANCELLED, and DELIVERED order -> TL003
    await withLockedTx(client, async (tx) => {
      const placedId = await createPlacedOrder(tx, custId, restId);
      await expectSqlError(tx, 'TL003', () => createPendingOffer(tx, placedId, riderId));

      const cancelledId = await createPlacedOrder(tx, custId, restId);
      await tx.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'd15', cancelled_by_role = 'CUSTOMER' WHERE id = $1`,
        [cancelledId],
      );
      await expectSqlError(tx, 'TL003', () => createPendingOffer(tx, cancelledId, riderId));

      const deliveredOrderId = await advanceOrderToReady(tx, custId, restId);
      const { offerId } = await createPendingOffer(tx, deliveredOrderId, riderId);
      await tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]);
      await tx.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [deliveredOrderId]);
      await tx.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1`, [offerId]);
      await tx.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [deliveredOrderId]);
      await expectSqlError(tx, 'TL003', () => createPendingOffer(tx, deliveredOrderId, riderId));
    });

    // D16: Direct insertion of an ACCEPTED offer -> TL002
    await withLockedTx(client, async (tx) => {
      const orderId = await advanceOrderToReady(tx, custId, restId);
      await expectSqlError(tx, 'TL002', () =>
        tx.query(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, dispatch_round, candidate_rank, distance_m)
           VALUES ($1, $2, 'ACCEPTED', 0, 1, 300)`,
          [orderId, riderId],
        ),
      );
    });

    // D17: Directly accept an expired offer WITHOUT expires_at predicate in SQL -> trigger rejects TL001
    const expOrderId = await advanceOrderToReady(client, custId, restId);
    const { offerId: expOfferId } = await createPendingOffer(client, expOrderId, riderId, {
      ttlMs: 1_000,
    });
    await new Promise((r) => setTimeout(r, 1_150));
    await withLockedTx(client, async (tx) => {
      await expectSqlError(tx, 'TL001', () =>
        tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [expOfferId]),
      );
    });
    // Clean up expired offer legitimately
    await client.query(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1`, [expOfferId]);

    // D23: Cancel an order while a PENDING or ACCEPTED claim remains -> TL005
    await withLockedTx(client, async (tx) => {
      const orderPendingId = await advanceOrderToReady(tx, custId, restId);
      const { offerId: pendingOfferId } = await createPendingOffer(tx, orderPendingId, riderId);
      await expectSqlError(tx, 'TL005', () =>
        tx.query(
          `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'd23', cancelled_by_role = 'ADMIN' WHERE id = $1`,
          [orderPendingId],
        ),
      );
      await tx.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED' WHERE id = $1`,
        [pendingOfferId],
      );
      await tx.query(
        `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'd23_cleanup', cancelled_by_role = 'ADMIN' WHERE id = $1`,
        [orderPendingId],
      );
    });

    // D20, D21, D22, D24: Full lifecycle + post-pickup cancel + delivery release + repeated delivery + immutable offer fields
    await withLockedTx(client, async (tx) => {
      const orderId = await advanceOrderToReady(tx, custId, restId);
      const { offerId } = await createPendingOffer(tx, orderId, riderId);

      // D24: Immutable dispatch offer fields -> TL006
      await expectSqlError(tx, 'TL006', () =>
        tx.query(`UPDATE dispatch_offers SET rider_id = $2 WHERE id = $1`, [offerId, rider2Id]),
      );
      await expectSqlError(tx, 'TL006', () =>
        tx.query(
          `UPDATE dispatch_offers SET expires_at = expires_at + interval '10 seconds' WHERE id = $1`,
          [offerId],
        ),
      );
      await expectSqlError(tx, 'TL006', () =>
        tx.query(`UPDATE dispatch_offers SET order_id = $2 WHERE id = $1`, [offerId, expOrderId]),
      );
      await expectSqlError(tx, 'TL006', () =>
        tx.query(
          `UPDATE dispatch_offers SET offered_at = offered_at - interval '10 seconds' WHERE id = $1`,
          [offerId],
        ),
      );
      await expectSqlError(tx, 'TL006', () =>
        tx.query(`UPDATE dispatch_offers SET ttl_ms = 60000 WHERE id = $1`, [offerId]),
      );

      await tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]);

      // D23 with ACCEPTED claim still active
      await expectSqlError(tx, 'TL005', () =>
        tx.query(
          `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'd23', cancelled_by_role = 'ADMIN' WHERE id = $1`,
          [orderId],
        ),
      );

      await tx.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [orderId]);

      // D20: Cancel accepted assignment after PICKED_UP -> TL005
      await expectSqlError(tx, 'TL005', () =>
        tx.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ADMIN_UNASSIGN' WHERE id = $1`,
          [offerId],
        ),
      );

      // D21: Before completion: reserved = 0, active_load = 1
      const beforeDel = await tx.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1`,
        [riderId],
      );
      expect(beforeDel.rows[0]).toEqual({ reserved: 0, active_load: 1 });

      await tx.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1`, [offerId]);
      await tx.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [orderId]);

      const afterDel = await tx.query<{
        reserved: number;
        active_load: number;
      }>(`SELECT reserved, active_load FROM riders WHERE id = $1`, [riderId]);
      expect(afterDel.rows[0]).toEqual({ reserved: 0, active_load: 0 });

      const firstDelTs = await tx.query<{ delivered_at: Date; ended_at: Date }>(
        `SELECT o.delivered_at, d.ended_at FROM orders o JOIN dispatch_offers d ON d.order_id = o.id WHERE o.id = $1 AND d.id = $2`,
        [orderId, offerId],
      );

      // D22: Repeat guarded delivery operation -> 0 rows affected, no second release, timestamps unchanged
      const repOffer = await tx.query(
        `UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1 AND status = 'ACCEPTED'`,
        [offerId],
      );
      const repOrder = await tx.query(
        `UPDATE orders SET status = 'DELIVERED' WHERE id = $1 AND status = 'PICKED_UP'`,
        [orderId],
      );
      expect(repOffer.rowCount).toBe(0);
      expect(repOrder.rowCount).toBe(0);

      const afterRepRider = await tx.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1`,
        [riderId],
      );
      expect(afterRepRider.rows[0]).toEqual({ reserved: 0, active_load: 0 });

      const afterRepTs = await tx.query<{ delivered_at: Date; ended_at: Date }>(
        `SELECT o.delivered_at, d.ended_at FROM orders o JOIN dispatch_offers d ON d.order_id = o.id WHERE o.id = $1 AND d.id = $2`,
        [orderId, offerId],
      );
      expect(afterRepTs.rows[0]).toEqual(firstDelTs.rows[0]);

      await assertAllInvariantsHold(tx);
    });

    await assertAllInvariantsHold(client);
  });
});
