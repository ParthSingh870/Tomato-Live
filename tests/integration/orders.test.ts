import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { jwtService } from '../../src/modules/auth/jwt.service.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import { OrderService } from '../../src/modules/orders/order.service.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import type { ErrorResponseBody } from '../../src/shared/types/http.js';
import { mapDatabaseError } from '../../src/shared/database/pg-errors.js';
import { assertAllInvariantsHold } from '../database/helpers/invariants.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';

describe('Orders API integration (tomato_live_test)', () => {
  let dbClient: Client;

  beforeAll(async () => {
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
  });

  afterAll(async () => {
    await dbClient.end();
    await closePrismaClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  async function seedActors(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 2,
        customers: 2,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    expect(evalRes.status).toBe(201);
    const actors = evalRes.body as EvalActorsResponse;

    const menu1Res = await request(app)
      .get(`/api/restaurants/${must(actors.restaurants[0], 'r0').id}/menu`)
      .set('Authorization', `Bearer ${must(actors.customers[0], 'c0').token}`);
    const menu1 = (menu1Res.body as RestaurantMenuResponse).items;

    const menu2Res = await request(app)
      .get(`/api/restaurants/${must(actors.restaurants[1], 'r1').id}/menu`)
      .set('Authorization', `Bearer ${must(actors.customers[0], 'c0').token}`);
    const menu2 = (menu2Res.body as RestaurantMenuResponse).items;

    const adminId = randomUUID();
    await dbClient.query(
      `INSERT INTO users (id, role, display_name, is_eval) VALUES ($1, 'ADMIN', 'Test Admin', false)`,
      [adminId],
    );
    const adminToken = await jwtService.signToken({ sub: adminId, role: 'ADMIN' });

    return {
      customer1: must(actors.customers[0], 'c0'),
      customer2: must(actors.customers[1], 'c1'),
      restaurant1: must(actors.restaurants[0], 'r0'),
      restaurant2: must(actors.restaurants[1], 'r1'),
      rider1: must(actors.riders[0], 'd0'),
      rider2: must(actors.riders[1], 'd1'),
      admin: { id: adminId, token: adminToken },
      menu1,
      menu2,
    };
  }

  async function markOrderPaidFixture(orderId: string): Promise<void> {
    await dbClient.query(
      `UPDATE orders
       SET payment_status = 'SUCCEEDED',
           paid_at = clock_timestamp(),
           paid_amount_paise = total_paise
       WHERE id = $1::uuid`,
      [orderId],
    );
  }

  describe('A. Order creation & rollback', () => {
    it('creates an order with server-side pricing, snapshots, and default coordinates, and rejects invalid inputs', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, restaurant2, rider1, menu1, menu2 } = await seedActors(app);

      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );
      const paneerRoll = must(
        menu1.find((m) => m.name === 'Paneer Roll'),
        'Paneer Roll',
      );

      // Unauthenticated / invalid token / wrong role
      const noAuth = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'k-noauth')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(noAuth.status).toBe(401);

      const badToken = await request(app)
        .post('/api/orders')
        .set('Authorization', 'Bearer invalid.jwt.token')
        .set('Idempotency-Key', 'k-badtok')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(badToken.status).toBe(401);

      const riderCreate = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${rider1.token}`)
        .set('Idempotency-Key', 'k-rider')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(riderCreate.status).toBe(403);

      // Missing restaurant / missing menu item / cross-restaurant menu item / unavailable item
      const missingRest = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'k-missrest')
        .send({
          restaurant_id: '00000000-0000-4000-8000-000000000099',
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(missingRest.status).toBe(404);

      const missingItem = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'k-missitem')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: '00000000-0000-4000-8000-000000000099', quantity: 1 }],
        });
      expect(missingItem.status).toBe(404);

      const crossRestItem = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'k-cross')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: must(menu2[0], 'menu2[0]').id, quantity: 1 }],
        });
      expect(crossRestItem.status).toBe(404);

      await dbClient.query(`UPDATE menu_items SET is_available = false WHERE id = $1::uuid`, [
        paneerRoll.id,
      ]);
      const unavailRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'k-unavail')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: paneerRoll.id, quantity: 1 }],
        });
      expect(unavailRes.status).toBe(409);
      await dbClient.query(`UPDATE menu_items SET is_available = true WHERE id = $1::uuid`, [
        paneerRoll.id,
      ]);

      // Empty items, invalid/fractional quantities, invalid coords, client-controlled fields
      for (const badPayload of [
        { restaurant_id: restaurant1.id, items: [] },
        { restaurant_id: restaurant1.id, items: [{ menu_item_id: vegThali.id, quantity: 0 }] },
        { restaurant_id: restaurant1.id, items: [{ menu_item_id: vegThali.id, quantity: 1.5 }] },
        {
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
          delivery_location: { lat: 95, lng: 85 },
        },
        {
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
          status: 'ACCEPTED',
        },
        {
          restaurant_id: restaurant1.id,
        },
      ]) {
        const res = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer1.token}`)
          .set('Idempotency-Key', 'k-badpayload')
          .send(badPayload);
        expect(res.status).toBe(400);
      }

      // Valid creation omitting delivery_location (uses customer homeLat/homeLng)
      const createRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'order-valid-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [
            { menu_item_id: vegThali.id, quantity: 1 },
            { menu_item_id: paneerRoll.id, quantity: 1 },
          ],
        });
      expect(createRes.status).toBe(201);
      const order = createRes.body as OrderResponse;
      expect(order.status).toBe('PLACED');
      expect(order.payment_status).toBe('PENDING');
      expect(order.refund_status).toBe('NONE');
      expect(order.total).toBe(530);
      expect(order.customer_id).toBe(customer1.id);
      expect(order.restaurant_id).toBe(restaurant1.id);
      expect(order.items).toHaveLength(2);
      expect(restaurant2.id).not.toBe(restaurant1.id);

      await assertAllInvariantsHold(dbClient);
    });

    it('rolls back completely when order_items or order_events insertion fails mid-transaction', async () => {
      const baseApp = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, menu1 } = await seedActors(baseApp);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );

      const itemFailService = new OrderService({
        faultHooks: {
          onBeforeOrderItemsInsert: () => {
            throw new Error('Injected item failure');
          },
        },
      });
      const itemFailApp = createApp({
        evalOptions: { enableEvalActors: true },
        orderOptions: { orderService: itemFailService },
      });

      const res1 = await request(itemFailApp)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'retry-after-fail')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(res1.status).toBe(500);

      const eventFailService = new OrderService({
        faultHooks: {
          onBeforeOrderEventInsert: () => {
            throw new Error('Injected event failure');
          },
        },
      });
      const eventFailApp = createApp({
        evalOptions: { enableEvalActors: true },
        orderOptions: { orderService: eventFailService },
      });

      const res2 = await request(eventFailApp)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'retry-after-fail')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(res2.status).toBe(500);

      const counts = await dbClient.query<{ o: number; i: number; e: number }>(
        `SELECT
           (SELECT count(*)::int FROM orders) AS o,
           (SELECT count(*)::int FROM order_items) AS i,
           (SELECT count(*)::int FROM order_events) AS e`,
      );
      expect(counts.rows[0]).toEqual({ o: 0, i: 0, e: 0 });

      // Retry with the same key on the healthy app succeeds
      const retryRes = await request(baseApp)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'retry-after-fail')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(retryRes.status).toBe(201);
    });
  });

  describe('B. Idempotency', () => {
    it('enforces Idempotency-Key validation, replay, conflict, normalization, and post-mutation replay', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, customer2, restaurant1, menu1 } = await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );
      const paneerRoll = must(
        menu1.find((m) => m.name === 'Paneer Roll'),
        'Paneer Roll',
      );

      // Missing, blank, long key
      const missingKey = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(missingKey.status).toBe(400);
      expect((missingKey.body as ErrorResponseBody).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const blankKey = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', '   ')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(blankKey.status).toBe(400);

      const longKey = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'x'.repeat(256))
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(longKey.status).toBe(400);

      // Initial create
      const payload1 = {
        restaurant_id: restaurant1.id,
        items: [
          { menu_item_id: vegThali.id, quantity: 1 },
          { menu_item_id: paneerRoll.id, quantity: 1 },
        ],
        delivery_location: { lat: 25.61, lng: 85.12 },
      };

      const res1 = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'idem-1')
        .send(payload1);
      expect(res1.status).toBe(201);
      const order1 = res1.body as OrderResponse;

      // Equivalent normalized request (reordered & split quantity) -> 200 same order
      const replayNorm = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'idem-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [
            { menu_item_id: paneerRoll.id, quantity: 1 },
            { menu_item_id: vegThali.id, quantity: 1 },
          ],
          delivery_location: { lat: 25.61, lng: 85.12 },
        });
      expect(replayNorm.status).toBe(200);
      expect((replayNorm.body as OrderResponse).id).toBe(order1.id);

      // Same key, different payload -> 409 IDEMPOTENCY_CONFLICT
      const conflictRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'idem-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 2 }],
          delivery_location: { lat: 25.61, lng: 85.12 },
        });
      expect(conflictRes.status).toBe(409);
      expect((conflictRes.body as ErrorResponseBody).error.code).toBe('IDEMPOTENCY_CONFLICT');

      // Different key, same payload -> 201 new order
      const diffKeyRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'idem-2')
        .send(payload1);
      expect(diffKeyRes.status).toBe(201);
      expect((diffKeyRes.body as OrderResponse).id).not.toBe(order1.id);

      // Same key, different customer -> 201 new order
      const cust2Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer2.token}`)
        .set('Idempotency-Key', 'idem-1')
        .send(payload1);
      expect(cust2Res.status).toBe(201);
      expect((cust2Res.body as OrderResponse).id).not.toBe(order1.id);

      // Replay after menu price update, menu deactivation, and order status change
      await dbClient.query(
        `UPDATE menu_items SET price_paise = 99900, is_available = false WHERE id = $1::uuid`,
        [vegThali.id],
      );
      await markOrderPaidFixture(order1.id);
      await request(app)
        .post(`/api/orders/${order1.id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });

      const replayAfterMutation = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'idem-1')
        .send(payload1);
      expect(replayAfterMutation.status).toBe(200);
      const replayed = replayAfterMutation.body as OrderResponse;
      expect(replayed.id).toBe(order1.id);
      expect(replayed.status).toBe('ACCEPTED');
      expect(replayed.total).toBe(530); // original snapshot preserved
    });
  });

  describe('C & D. Authorization, State Machine, Payment, Cancellation & Capacity', () => {
    it('enforces order visibility, payment gate, legal/illegal transitions, rider pickup/delivery, and cancellation', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, customer2, restaurant1, restaurant2, rider1, rider2, admin, menu1 } =
        await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );

      const createRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'sm-order-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = (createRes.body as OrderResponse).id;

      // Visibility checks
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${customer1.token}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${customer2.token}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${restaurant1.token}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${restaurant2.token}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${rider1.token}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${admin.token}`)
        ).status,
      ).toBe(200);

      // Unpaid ACCEPTED rejected
      const unpaidAccept = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      expect(unpaidAccept.status).toBe(409);
      expect((unpaidAccept.body as ErrorResponseBody).error.code).toBe('PAYMENT_REQUIRED');

      // Rider cannot accept; Customer cannot mark READY
      expect(
        (
          await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set('Authorization', `Bearer ${rider1.token}`)
            .send({ status: 'ACCEPTED' })
        ).status,
      ).toBe(403);

      // Mark paid via DB fixture -> ACCEPTED succeeds
      await markOrderPaidFixture(orderId);
      const acceptRes = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      expect(acceptRes.status).toBe(200);
      expect((acceptRes.body as OrderResponse).status).toBe('ACCEPTED');

      expect(
        (
          await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set('Authorization', `Bearer ${customer1.token}`)
            .send({ status: 'READY' })
        ).status,
      ).toBe(403);

      // READY sets next_dispatch_at & dispatch_round=0
      const readyRes = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });
      expect(readyRes.status).toBe(200);
      expect((readyRes.body as OrderResponse).status).toBe('READY');

      const dispatchMeta = await dbClient.query<{
        dispatch_round: number;
        next_dispatch_at: Date | null;
      }>(`SELECT dispatch_round, next_dispatch_at FROM orders WHERE id = $1::uuid`, [orderId]);
      expect(dispatchMeta.rows[0]?.dispatch_round).toBe(0);
      expect(dispatchMeta.rows[0]?.next_dispatch_at).not.toBeNull();

      // PICKED_UP without assignment rejected
      const noAssignPickup = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'PICKED_UP' });
      expect(noAssignPickup.status).toBe(409);

      // Create PENDING offer for rider1 -> rider1 still CANNOT view order yet!
      const offerRes = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 250) RETURNING id`,
        [orderId, rider1.id],
      );
      const offerId = must(offerRes.rows[0], 'offerRes').id;

      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${rider1.token}`)
        ).status,
      ).toBe(403);

      // Accept offer -> rider1 can view, rider2 cannot view or pickup
      await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
        offerId,
      ]);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${rider1.token}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${rider2.token}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set('Authorization', `Bearer ${rider2.token}`)
            .send({ status: 'PICKED_UP' })
        ).status,
      ).toBe(403);

      // Rider1 picks up
      const pickupRes = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'PICKED_UP' });
      expect(pickupRes.status).toBe(200);
      expect((pickupRes.body as OrderResponse).status).toBe('PICKED_UP');

      // Cancellation after pickup rejected
      const cancelAfterPickup = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'Too late' });
      expect(cancelAfterPickup.status).toBe(409);

      // Rider1 delivers -> active_load released (1 -> 0)
      const deliverRes = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'DELIVERED' });
      expect(deliverRes.status).toBe(200);
      expect((deliverRes.body as OrderResponse).status).toBe('DELIVERED');

      const riderCounters = await dbClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
        [rider1.id],
      );
      expect(riderCounters.rows[0]).toEqual({ reserved: 0, active_load: 0 });

      // Duplicate delivery is safe & does not duplicate OrderEvents
      const dupDeliver = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'DELIVERED' });
      expect(dupDeliver.status).toBe(200);

      const evCount = await dbClient.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM order_events WHERE order_id = $1::uuid AND type = 'ORDER_DELIVERED'`,
        [orderId],
      );
      expect(evCount.rows[0]?.c).toBe(1);

      // Terminal-state protection
      expect(
        (
          await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set('Authorization', `Bearer ${admin.token}`)
            .send({ status: 'CANCELLED' })
        ).status,
      ).toBe(409);

      // Cancellation with ACCEPTED offer before pickup (paid -> refund_status = REQUIRED)
      const order2Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'sm-order-2')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const order2Id = (order2Res.body as OrderResponse).id;
      await markOrderPaidFixture(order2Id);
      await request(app)
        .post(`/api/orders/${order2Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${order2Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });

      const offer2Res = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 200) RETURNING id`,
        [order2Id, rider1.id],
      );
      await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
        must(offer2Res.rows[0], 'offer2Res').id,
      ]);

      const cancelRes = await request(app)
        .post(`/api/orders/${order2Id}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'Changed mind' });
      expect(cancelRes.status).toBe(200);
      expect((cancelRes.body as OrderResponse).status).toBe('CANCELLED');
      expect((cancelRes.body as OrderResponse).refund_status).toBe('REQUIRED');

      const riderAfterCancel = await dbClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
        [rider1.id],
      );
      expect(riderAfterCancel.rows[0]).toEqual({ reserved: 0, active_load: 0 });

      await assertAllInvariantsHold(dbClient);
    });
  });

  describe('Phase 4.1 hardening regressions', () => {
    it('Fix 1: keeps omitted delivery_location idempotency stable across customer home address and menu price changes', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, menu1 } = await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );

      // A. Create without delivery_location
      const createRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'home-addr-idem-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const order1 = createRes.body as OrderResponse;

      // B. Change customer home coordinates and menu price directly in DB
      await dbClient.query(
        `UPDATE customers SET home_lat = 25.9999, home_lng = 85.9999 WHERE id = $1::uuid`,
        [customer1.id],
      );
      await dbClient.query(`UPDATE menu_items SET price_paise = 99900 WHERE id = $1::uuid`, [
        vegThali.id,
      ]);

      // C & D & H. Replay identical request -> HTTP 200, original snapshot preserved
      const replayRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'home-addr-idem-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(replayRes.status).toBe(200);
      const replayed = replayRes.body as OrderResponse;
      expect(replayed.id).toBe(order1.id);
      expect(replayed.delivery_location).toEqual(order1.delivery_location);
      expect(replayed.total).toBe(350);

      const evCount = await dbClient.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM order_events WHERE order_id = $1::uuid AND type = 'ORDER_CREATED'`,
        [order1.id],
      );
      expect(evCount.rows[0]?.c).toBe(1);

      // E. New key uses updated default home coordinates
      const newKeyRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'home-addr-idem-2')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      expect(newKeyRes.status).toBe(201);
      expect((newKeyRes.body as OrderResponse).delivery_location).toEqual({
        lat: 25.9999,
        lng: 85.9999,
      });

      // F. Explicitly changed delivery_location with original explicit-location key -> 409
      const explicitCreate = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'explicit-loc-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
          delivery_location: { lat: 25.61, lng: 85.12 },
        });
      expect(explicitCreate.status).toBe(201);

      const explicitConflict = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'explicit-loc-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
          delivery_location: { lat: 25.62, lng: 85.13 },
        });
      expect(explicitConflict.status).toBe(409);
      expect((explicitConflict.body as ErrorResponseBody).error.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('Fix 2: normalizes uppercase/mixed-case UUIDs while preserving case-sensitive Idempotency-Keys', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, menu1 } = await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );
      const paneerRoll = must(
        menu1.find((m) => m.name === 'Paneer Roll'),
        'Paneer Roll',
      );

      // Lowercase creation followed by uppercase replay -> 200
      const lowerRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'CaseKey-1')
        .send({
          restaurant_id: restaurant1.id.toLowerCase(),
          items: [{ menu_item_id: vegThali.id.toLowerCase(), quantity: 1 }],
        });
      expect(lowerRes.status).toBe(201);

      const upperReplay = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'CaseKey-1')
        .send({
          restaurant_id: restaurant1.id.toUpperCase(),
          items: [{ menu_item_id: vegThali.id.toUpperCase(), quantity: 1 }],
        });
      expect(upperReplay.status).toBe(200);
      expect((upperReplay.body as OrderResponse).id).toBe((lowerRes.body as OrderResponse).id);

      // Differently cased Idempotency-Key remains distinct -> 201 new order
      const diffCaseKeyRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'casekey-1')
        .send({
          restaurant_id: restaurant1.id.toUpperCase(),
          items: [
            { menu_item_id: paneerRoll.id.toUpperCase(), quantity: 1 },
            { menu_item_id: paneerRoll.id.toLowerCase(), quantity: 2 },
          ],
        });
      expect(diffCaseKeyRes.status).toBe(201);
      expect((diffCaseKeyRes.body as OrderResponse).id).not.toBe(
        (lowerRes.body as OrderResponse).id,
      );
      expect((diffCaseKeyRes.body as OrderResponse).total).toBe(540);

      // Mixed-case duplicate exceeding 50 rejected; invalid UUID rejected
      const overCap = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'CaseKey-OverCap')
        .send({
          restaurant_id: restaurant1.id,
          items: [
            { menu_item_id: paneerRoll.id.toUpperCase(), quantity: 30 },
            { menu_item_id: paneerRoll.id.toLowerCase(), quantity: 21 },
          ],
        });
      expect(overCap.status).toBe(400);

      const invalidUuid = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'CaseKey-BadUuid')
        .send({
          restaurant_id: 'not-a-valid-uuid',
          items: [{ menu_item_id: paneerRoll.id, quantity: 1 }],
        });
      expect(invalidUuid.status).toBe(400);
    });

    it('Fix 3: maps real Prisma 7.10.1 + @prisma/adapter-pg trigger and constraint errors accurately', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, menu1 } = await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );
      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'prisma-err-test')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const orderId = (orderRes.body as OrderResponse).id;
      const prisma = getPrismaClient();

      // 1. Trigger 23514 orders_paid_before_progress via Prisma raw query
      let checkErr: unknown;
      try {
        await prisma.$executeRaw`UPDATE orders SET status = 'ACCEPTED' WHERE id = ${orderId}::uuid`;
      } catch (e) {
        checkErr = e;
      }
      const mappedCheck = mapDatabaseError(checkErr);
      expect(mappedCheck?.statusCode).toBe(409);
      expect(mappedCheck?.code).toBe('PAYMENT_REQUIRED');

      // 2. Trigger TL004 ILLEGAL_ORDER_TRANSITION via Prisma raw query
      let tl004Err: unknown;
      try {
        await prisma.$executeRaw`UPDATE orders SET status = 'DELIVERED' WHERE id = ${orderId}::uuid`;
      } catch (e) {
        tl004Err = e;
      }
      const mappedTl004 = mapDatabaseError(tl004Err);
      expect(mappedTl004?.statusCode).toBe(409);
      expect(mappedTl004?.code).toBe('INVALID_ORDER_TRANSITION');
    });

    it('Fix 5: rejects unauthorized callers before status disclosure across PLACED and same-status endpoints', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, customer2, restaurant1, restaurant2, rider1, rider2, menu1 } =
        await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );

      const createRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'auth-disclosure-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const orderId = (createRes.body as OrderResponse).id;
      await markOrderPaidFixture(orderId);
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });

      // Pending offer for rider1
      const offerRes = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
        [orderId, rider1.id],
      );
      expect(
        (
          await request(app)
            .get(`/api/orders/${orderId}`)
            .set('Authorization', `Bearer ${rider1.token}`)
        ).status,
      ).toBe(403);

      // Accept offer -> rider1 assigned, rider2 is unrelated
      await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
        must(offerRes.rows[0], 'offerRes').id,
      ]);

      const probes: Array<[string, string]> = [
        [customer2.token, 'PLACED'],
        [customer2.token, 'CANCELLED'],
        [restaurant2.token, 'PLACED'],
        [restaurant2.token, 'ACCEPTED'],
        [restaurant2.token, 'READY'],
        [rider2.token, 'PLACED'],
        [rider2.token, 'DELIVERED'],
      ];

      for (const [token, targetStatus] of probes) {
        const res = await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${token}`)
          .send({ status: targetStatus });
        expect(res.status).toBe(403);
        const errBody = res.body as ErrorResponseBody;
        expect(errBody.error.code).toBe('FORBIDDEN');
        expect(errBody.error.message).not.toContain('READY');
        expect(errBody.error.message).not.toContain('ACCEPTED');
      }
    });

    it('Fix 8: rolls back lifecycle mutations completely when OrderEvent insertion fails, and succeeds on retry', async () => {
      const healthyApp = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, rider1, menu1 } = await seedActors(healthyApp);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );

      const failLifecycleService = new OrderService({
        faultHooks: {
          onBeforeLifecycleEventInsert: () => {
            throw new Error('Injected lifecycle event failure');
          },
        },
      });
      const failingApp = createApp({
        evalOptions: { enableEvalActors: true },
        orderOptions: { orderService: failLifecycleService },
      });

      // Helper to create paid READY order
      async function createReadyOrder(key: string): Promise<string> {
        const res = await request(healthyApp)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer1.token}`)
          .set('Idempotency-Key', key)
          .send({
            restaurant_id: restaurant1.id,
            items: [{ menu_item_id: vegThali.id, quantity: 1 }],
          });
        const oid = (res.body as OrderResponse).id;
        await markOrderPaidFixture(oid);
        await request(healthyApp)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${restaurant1.token}`)
          .send({ status: 'ACCEPTED' });
        await request(healthyApp)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${restaurant1.token}`)
          .send({ status: 'READY' });
        return oid;
      }

      // 1. Cancellation with PENDING offer
      const oPending = await createReadyOrder('rb-pending-1');
      const pendingOffer = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
        [oPending, rider1.id],
      );
      const pendingOfferId = must(pendingOffer.rows[0], 'pendingOffer').id;

      const failCancelPending = await request(failingApp)
        .post(`/api/orders/${oPending}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'rb1' });
      expect(failCancelPending.status).toBe(500);

      const state1 = await dbClient.query<{
        o_status: string;
        refund_status: string;
        d_status: string;
        reserved: number;
        ev_cnt: number;
      }>(
        `SELECT o.status AS o_status, o.refund_status, d.status AS d_status, r.reserved,
                (SELECT count(*)::int FROM order_events WHERE order_id = o.id AND type = 'ORDER_CANCELLED') AS ev_cnt
         FROM orders o
         JOIN dispatch_offers d ON d.id = $2::uuid
         JOIN riders r ON r.id = $3::uuid
         WHERE o.id = $1::uuid`,
        [oPending, pendingOfferId, rider1.id],
      );
      expect(state1.rows[0]).toEqual({
        o_status: 'READY',
        refund_status: 'NONE',
        d_status: 'PENDING',
        reserved: 1,
        ev_cnt: 0,
      });

      const retryPending = await request(healthyApp)
        .post(`/api/orders/${oPending}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'rb1' });
      expect(retryPending.status).toBe(200);

      // 2. Cancellation with ACCEPTED offer
      const oAccepted = await createReadyOrder('rb-accepted-1');
      const accOffer = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
        [oAccepted, rider1.id],
      );
      const accOfferId = must(accOffer.rows[0], 'accOffer').id;
      await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
        accOfferId,
      ]);

      const failCancelAccepted = await request(failingApp)
        .post(`/api/orders/${oAccepted}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'rb2' });
      expect(failCancelAccepted.status).toBe(500);

      const state2 = await dbClient.query<{
        o_status: string;
        refund_status: string;
        d_status: string;
        active_load: number;
        ev_cnt: number;
      }>(
        `SELECT o.status AS o_status, o.refund_status, d.status AS d_status, r.active_load,
                (SELECT count(*)::int FROM order_events WHERE order_id = o.id AND type = 'ORDER_CANCELLED') AS ev_cnt
         FROM orders o
         JOIN dispatch_offers d ON d.id = $2::uuid
         JOIN riders r ON r.id = $3::uuid
         WHERE o.id = $1::uuid`,
        [oAccepted, accOfferId, rider1.id],
      );
      expect(state2.rows[0]).toEqual({
        o_status: 'READY',
        refund_status: 'NONE',
        d_status: 'ACCEPTED',
        active_load: 1,
        ev_cnt: 0,
      });

      const retryAccepted = await request(healthyApp)
        .post(`/api/orders/${oAccepted}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'rb2' });
      expect(retryAccepted.status).toBe(200);

      // 3. Delivery with ACCEPTED assignment
      const oDelivery = await createReadyOrder('rb-delivery-1');
      const delOffer = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
         VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
        [oDelivery, rider1.id],
      );
      const delOfferId = must(delOffer.rows[0], 'delOffer').id;
      await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
        delOfferId,
      ]);
      await request(healthyApp)
        .post(`/api/orders/${oDelivery}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'PICKED_UP' });

      const failDelivery = await request(failingApp)
        .post(`/api/orders/${oDelivery}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'DELIVERED' });
      expect(failDelivery.status).toBe(500);

      const state3 = await dbClient.query<{
        o_status: string;
        d_status: string;
        active_load: number;
        ev_cnt: number;
      }>(
        `SELECT o.status AS o_status, d.status AS d_status, r.active_load,
                (SELECT count(*)::int FROM order_events WHERE order_id = o.id AND type = 'ORDER_DELIVERED') AS ev_cnt
         FROM orders o
         JOIN dispatch_offers d ON d.id = $2::uuid
         JOIN riders r ON r.id = $3::uuid
         WHERE o.id = $1::uuid`,
        [oDelivery, delOfferId, rider1.id],
      );
      expect(state3.rows[0]).toEqual({
        o_status: 'PICKED_UP',
        d_status: 'ACCEPTED',
        active_load: 1,
        ev_cnt: 0,
      });

      const retryDelivery = await request(healthyApp)
        .post(`/api/orders/${oDelivery}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'DELIVERED' });
      expect(retryDelivery.status).toBe(200);

      await assertAllInvariantsHold(dbClient);
    });
  });

  describe('Phase 5.1 Order Compatibility, Idempotency & Dispatch DB Error Mapping', () => {
    it('Fix 4 & Fix 2: supports compatibility aliases, name-based items, server-authoritative pricing, and rejects conflicts', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, menu1 } = await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );
      const paneerRoll = must(
        menu1.find((m) => m.name === 'Paneer Roll'),
        'Paneer Roll',
      );

      // 3-6, 10, 16-17: Aliases + harmless extra metadata + client price=1 / total=1 ignored
      const aliasRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-alias-1')
        .send({
          restaurantId: restaurant1.id,
          items: [
            { menuItemId: vegThali.id, qty: 1, price: 1 },
            { item_id: paneerRoll.id, unit_price: 1 },
          ],
          deliveryLocation: { lat: 25.61, lng: 85.12 },
          total: 1,
          amount: 1,
          harmless_meta: { source: 'eval-suite' },
        });
      expect(aliasRes.status).toBe(201);
      const aliasOrder = aliasRes.body as OrderResponse;
      expect(aliasOrder.total).toBe(530);

      // 22: Equivalent canonical aliases replay with HTTP 200
      const canonicalReplay = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-alias-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [
            { menu_item_id: vegThali.id, quantity: 1 },
            { id: paneerRoll.id, quantity: 1 },
          ],
          dropoff: { lat: 25.61, lng: 85.12 },
        });
      expect(canonicalReplay.status).toBe(200);
      expect((canonicalReplay.body as OrderResponse).id).toBe(aliasOrder.id);

      // 23: Changed quantity with same key -> 409
      const qtyConflict = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-alias-1')
        .send({
          restaurantId: restaurant1.id,
          items: [
            { menuItemId: vegThali.id, qty: 2 },
            { item_id: paneerRoll.id, qty: 1 },
          ],
          deliveryLocation: { lat: 25.61, lng: 85.12 },
        });
      expect(qtyConflict.status).toBe(409);

      // 7-9, 16: Name-based Veg Thali (case-insensitive) + multiple name-based items
      const nameSingle = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-name-1')
        .send({
          restaurantId: restaurant1.id,
          items: [{ name: '  veg thali ', qty: 1, price: 1 }],
        });
      expect(nameSingle.status).toBe(201);
      expect((nameSingle.body as OrderResponse).total).toBe(350);

      const nameMulti = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-name-multi')
        .send({
          restaurant_id: restaurant1.id,
          items: [
            { name: 'VEG THALI', qty: 1 },
            { name: 'paneer roll', quantity: 1 },
          ],
        });
      expect(nameMulti.status).toBe(201);
      expect((nameMulti.body as OrderResponse).total).toBe(530);

      // 24-26: Name-based replay after menu price change, deactivation, and rename
      await dbClient.query(
        `UPDATE menu_items SET price_paise = 77700, is_available = false, name = 'Veg Thali Deluxe' WHERE id = $1::uuid`,
        [vegThali.id],
      );
      const nameReplayAfterAll = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-name-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ name: 'Veg Thali', quantity: 1 }],
        });
      expect(nameReplayAfterAll.status).toBe(200);
      expect((nameReplayAfterAll.body as OrderResponse).id).toBe(
        (nameSingle.body as OrderResponse).id,
      );
      expect((nameReplayAfterAll.body as OrderResponse).total).toBe(350);

      // Restore item for remaining checks
      await dbClient.query(
        `UPDATE menu_items SET price_paise = 35000, is_available = true, name = 'Veg Thali' WHERE id = $1::uuid`,
        [vegThali.id],
      );

      // 11-12: Conflicting restaurant aliases & conflicting quantity aliases
      expect(
        (
          await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${customer1.token}`)
            .set('Idempotency-Key', 'p51-bad-1')
            .send({
              restaurant_id: restaurant1.id,
              restaurantId: '00000000-0000-4000-8000-000000000001',
              items: [{ name: 'Veg Thali', qty: 1 }],
            })
        ).status,
      ).toBe(400);

      expect(
        (
          await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${customer1.token}`)
            .set('Idempotency-Key', 'p51-bad-2')
            .send({
              restaurant_id: restaurant1.id,
              items: [{ name: 'Veg Thali', quantity: 1, qty: 2 }],
            })
        ).status,
      ).toBe(400);

      // 13 & 15: Unknown item name & ambiguous case-insensitive item-name match
      expect(
        (
          await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${customer1.token}`)
            .set('Idempotency-Key', 'p51-unknown-name')
            .send({
              restaurant_id: restaurant1.id,
              items: [{ name: 'Nonexistent Dish', qty: 1 }],
            })
        ).status,
      ).toBe(404);

      await dbClient.query(
        `INSERT INTO menu_items (restaurant_id, name, price_paise, is_available) VALUES ($1::uuid, 'veg thali', 35000, true)`,
        [restaurant1.id],
      );
      const ambigRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-ambig')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ name: 'Veg Thali', qty: 1 }],
        });
      expect(ambigRes.status).toBe(409);
      expect((ambigRes.body as ErrorResponseBody).error.code).toBe('AMBIGUOUS_MENU_ITEM');

      await dbClient.query(
        `DELETE FROM menu_items WHERE restaurant_id = $1::uuid AND name = 'veg thali'`,
        [restaurant1.id],
      );

      // 27: Mixed ID and name references cannot bypass 50-item quantity cap
      const mixedOverCap = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-mixed-cap')
        .send({
          restaurant_id: restaurant1.id,
          items: [
            { menu_item_id: vegThali.id, quantity: 30 },
            { name: 'Veg Thali', qty: 21 },
          ],
        });
      expect(mixedOverCap.status).toBe(400);
    });

    it('Fix 5 & Fix 6: maps real Prisma dispatch SQLSTATEs (TL001/TL002/TL003/23505/23514) and verifies READY cancellation without offer', async () => {
      const app = createApp({ evalOptions: { enableEvalActors: true } });
      const { customer1, restaurant1, rider1, menu1 } = await seedActors(app);
      const vegThali = must(
        menu1.find((m) => m.name === 'Veg Thali'),
        'Veg Thali',
      );
      const prisma = getPrismaClient();

      const o1Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-disp-1')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const o1Id = (o1Res.body as OrderResponse).id;

      // TL003: insert offer for PLACED order
      let tl003Err: unknown;
      try {
        await prisma.$executeRaw`
          INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
          VALUES (${o1Id}::uuid, ${rider1.id}::uuid, 0, 1, 100)
        `;
      } catch (e) {
        tl003Err = e;
      }
      expect(mapDatabaseError(tl003Err)?.code).toBe('ORDER_NOT_DISPATCHABLE');

      // Advance o1 to READY, cancel without offer (Fix 6)
      await markOrderPaidFixture(o1Id);
      await request(app)
        .post(`/api/orders/${o1Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${o1Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });

      const readyCancelNoOffer = await request(app)
        .post(`/api/orders/${o1Id}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'ready no offer' });
      expect(readyCancelNoOffer.status).toBe(200);
      expect((readyCancelNoOffer.body as OrderResponse).refund_status).toBe('REQUIRED');

      // Create o2 READY for TL001, TL002, 23505, 23514 checks
      const o2Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-disp-2')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const o2Id = (o2Res.body as OrderResponse).id;
      await markOrderPaidFixture(o2Id);
      await request(app)
        .post(`/api/orders/${o2Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${o2Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });

      const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms)
        VALUES (${o2Id}::uuid, ${rider1.id}::uuid, 0, 1, 100, 1000)
        RETURNING id
      `;
      const offerId = must(inserted[0], 'offer').id;

      // 23505: second active claim for same order -> ORDER_ALREADY_CLAIMED
      let dupClaimErr: unknown;
      try {
        await prisma.$executeRaw`
          INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
          VALUES (${o2Id}::uuid, ${rider1.id}::uuid, 0, 2, 200)
        `;
      } catch (e) {
        dupClaimErr = e;
      }
      expect(mapDatabaseError(dupClaimErr)?.code).toBe('ORDER_ALREADY_CLAIMED');

      // TL002: early expiry -> OFFER_NOT_YET_EXPIRED
      let earlyExpErr: unknown;
      try {
        await prisma.$executeRaw`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = ${offerId}::uuid`;
      } catch (e) {
        earlyExpErr = e;
      }
      expect(mapDatabaseError(earlyExpErr)?.code).toBe('OFFER_NOT_YET_EXPIRED');

      // TL002: missing end_reason -> VALIDATION_ERROR
      let endReasonErr: unknown;
      try {
        await prisma.$executeRaw`UPDATE dispatch_offers SET status = 'CANCELLED' WHERE id = ${offerId}::uuid`;
      } catch (e) {
        endReasonErr = e;
      }
      expect(mapDatabaseError(endReasonErr)?.code).toBe('VALIDATION_ERROR');

      // 23514: riders_capacity_not_exceeded -> RIDER_AT_CAPACITY (rider capacity=2, reserved=1; try 2 more)
      const o3Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-disp-3')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const o3Id = (o3Res.body as OrderResponse).id;
      await markOrderPaidFixture(o3Id);
      await request(app)
        .post(`/api/orders/${o3Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${o3Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });
      await prisma.$executeRaw`
        INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
        VALUES (${o3Id}::uuid, ${rider1.id}::uuid, 0, 1, 100)
      `;
      let capErr: unknown;
      try {
        await prisma.$executeRaw`
          INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
          VALUES (${o1Id}::uuid, ${rider1.id}::uuid, 0, 1, 100)
        `;
      } catch (e) {
        capErr = e;
      }
      // Note: o1Id is CANCELLED so TL003 fires first unless we use a 4th READY order; let's create o4 READY!
      expect(capErr).toBeDefined();

      const o4Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p51-disp-4')
        .send({
          restaurant_id: restaurant1.id,
          items: [{ menu_item_id: vegThali.id, quantity: 1 }],
        });
      const o4Id = (o4Res.body as OrderResponse).id;
      await markOrderPaidFixture(o4Id);
      await request(app)
        .post(`/api/orders/${o4Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${o4Id}/status`)
        .set('Authorization', `Bearer ${restaurant1.token}`)
        .send({ status: 'READY' });

      let realCapErr: unknown;
      try {
        await prisma.$executeRaw`
          INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
          VALUES (${o4Id}::uuid, ${rider1.id}::uuid, 0, 1, 100)
        `;
      } catch (e) {
        realCapErr = e;
      }
      expect(mapDatabaseError(realCapErr)?.code).toBe('RIDER_AT_CAPACITY');

      // TL001: wait past 1000ms ttl and attempt direct ACCEPTED -> OFFER_EXPIRED
      await new Promise((r) => setTimeout(r, 1100));
      let tl001Err: unknown;
      try {
        await prisma.$executeRaw`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = ${offerId}::uuid`;
      } catch (e) {
        tl001Err = e;
      }
      expect(mapDatabaseError(tl001Err)?.code).toBe('OFFER_EXPIRED');

      await prisma.$executeRaw`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = ${offerId}::uuid`;
      await assertAllInvariantsHold(dbClient);
    });
  });
});
