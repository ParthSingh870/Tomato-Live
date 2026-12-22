import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import type { ErrorResponseBody } from '../../src/shared/types/http.js';
import { assertAllInvariantsHold } from '../database/helpers/invariants.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';

describe('Orders HTTP concurrency suite (tomato_live_test)', () => {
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

  async function setupScenario(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    expect(evalRes.status).toBe(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'customer');
    const restaurant = must(actors.restaurants[0], 'restaurant');
    const rider = must(actors.riders[0], 'rider');

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const menu = (menuRes.body as RestaurantMenuResponse).items;
    return { customer, restaurant, rider, menu };
  }

  it('20 simultaneous identical order creations (including omitted delivery_location) produce 1 order, 1 item set, and 1 event', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });
    const { customer, restaurant, menu } = await setupScenario(app);
    const item = must(menu[0], 'menu[0]');

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', 'race-identical-omitted-20')
          .send({
            restaurant_id: restaurant.id,
            items: [{ menu_item_id: item.id, quantity: 2 }],
          }),
      ),
    );

    const createdCount = responses.filter((r) => r.status === 201).length;
    const replayedCount = responses.filter((r) => r.status === 200).length;
    expect(createdCount).toBe(1);
    expect(replayedCount).toBe(19);

    const ids = new Set(responses.map((r) => (r.body as OrderResponse).id));
    expect(ids.size).toBe(1);

    const counts = await dbClient.query<{ o: number; i: number; e: number }>(
      `SELECT
         (SELECT count(*)::int FROM orders) AS o,
         (SELECT count(*)::int FROM order_items) AS i,
         (SELECT count(*)::int FROM order_events WHERE type = 'ORDER_CREATED') AS e`,
    );
    expect(counts.rows[0]).toEqual({ o: 1, i: 1, e: 1 });
    await assertAllInvariantsHold(dbClient);
  });

  it('20 simultaneous conflicting requests: 1 winning payload (1 created + 9 replays), 10 IDEMPOTENCY_CONFLICT for losing payload', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });
    const { customer, restaurant, menu } = await setupScenario(app);
    const itemA = must(menu[0], 'menu[0]');
    const itemB = must(menu[1], 'menu[1]');

    const taggedResponses = await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        const chosenItem = idx % 2 === 0 ? itemA : itemB;
        const res = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', 'race-conflict-20')
          .send({
            restaurant_id: restaurant.id,
            items: [{ menu_item_id: chosenItem.id, quantity: 1 }],
            delivery_location: { lat: 25.61, lng: 85.12 },
          });
        return { chosenItem, res };
      }),
    );

    const created = taggedResponses.filter((x) => x.res.status === 201);
    const replayed = taggedResponses.filter((x) => x.res.status === 200);
    const conflicts = taggedResponses.filter((x) => x.res.status === 409);

    expect(created).toHaveLength(1);
    expect(replayed).toHaveLength(9);
    expect(conflicts).toHaveLength(10);

    const winningItem = must(created[0], 'created[0]').chosenItem;
    const winningOrderId = (must(created[0], 'created[0]').res.body as OrderResponse).id;

    for (const r of [...created, ...replayed]) {
      expect(r.chosenItem.id).toBe(winningItem.id);
      const body = r.res.body as OrderResponse;
      expect(body.id).toBe(winningOrderId);
      expect(body.total).toBe(winningItem.price);
    }

    for (const c of conflicts) {
      expect(c.chosenItem.id).not.toBe(winningItem.id);
      expect((c.res.body as ErrorResponseBody).error.code).toBe('IDEMPOTENCY_CONFLICT');
    }

    const dbCheck = await dbClient.query<{
      orders_cnt: number;
      events_cnt: number;
      menu_item_id: string;
      total_paise: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM orders) AS orders_cnt,
         (SELECT count(*)::int FROM order_events WHERE type = 'ORDER_CREATED') AS events_cnt,
         oi.menu_item_id,
         o.total_paise
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.id = $1::uuid`,
      [winningOrderId],
    );
    expect(dbCheck.rows).toHaveLength(1);
    expect(dbCheck.rows[0]?.orders_cnt).toBe(1);
    expect(dbCheck.rows[0]?.events_cnt).toBe(1);
    expect(dbCheck.rows[0]?.menu_item_id).toBe(winningItem.id);
    expect(dbCheck.rows[0]?.total_paise).toBe(Math.round(winningItem.price * 100));

    await assertAllInvariantsHold(dbClient);
  });

  it('handles concurrent ACCEPTED, READY, DELIVERED, CANCELLED, and CANCELLED-vs-PICKED_UP races with exact event & capacity checks', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });
    const { customer, restaurant, rider, menu } = await setupScenario(app);
    const item = must(menu[0], 'menu[0]');

    // Order 1: concurrent ACCEPTED, READY, DELIVERED
    const o1Res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'race-sm-1')
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: item.id, quantity: 1 }] });
    const o1Id = (o1Res.body as OrderResponse).id;
    await dbClient.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = total_paise WHERE id = $1::uuid`,
      [o1Id],
    );

    const acceptRace = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post(`/api/orders/${o1Id}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' }),
      ),
    );
    expect(acceptRace.every((r) => r.status === 200)).toBe(true);

    const readyRace = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post(`/api/orders/${o1Id}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'READY' }),
      ),
    );
    expect(readyRace.every((r) => r.status === 200)).toBe(true);

    const offer1 = await dbClient.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
      [o1Id, rider.id],
    );
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      must(offer1.rows[0], 'offer1').id,
    ]);

    await request(app)
      .post(`/api/orders/${o1Id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });

    const deliverRace = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post(`/api/orders/${o1Id}/status`)
          .set('Authorization', `Bearer ${rider.token}`)
          .send({ status: 'DELIVERED' }),
      ),
    );
    expect(deliverRace.every((r) => r.status === 200)).toBe(true);

    const o1Events = await dbClient.query<{ type: string; c: number }>(
      `SELECT type, count(*)::int AS c FROM order_events WHERE order_id = $1::uuid GROUP BY type`,
      [o1Id],
    );
    const o1EventMap = Object.fromEntries(o1Events.rows.map((r) => [r.type, r.c]));
    expect(o1EventMap).toEqual({
      ORDER_CREATED: 1,
      ORDER_ACCEPTED: 1,
      ORDER_READY: 1,
      ORDER_PICKED_UP: 1,
      ORDER_DELIVERED: 1,
    });

    // Order 2: concurrent CANCELLED vs PICKED_UP
    const o2Res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'race-sm-2')
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: item.id, quantity: 1 }] });
    const o2Id = (o2Res.body as OrderResponse).id;
    await dbClient.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = total_paise WHERE id = $1::uuid`,
      [o2Id],
    );
    await request(app)
      .post(`/api/orders/${o2Id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    await request(app)
      .post(`/api/orders/${o2Id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    const offer2 = await dbClient.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1::uuid, $2::uuid, 0, 1, 100) RETURNING id`,
      [o2Id, rider.id],
    );
    const offer2Id = must(offer2.rows[0], 'offer2').id;
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      offer2Id,
    ]);

    const [cancelRes, pickupRes] = await Promise.all([
      request(app)
        .post(`/api/orders/${o2Id}/status`)
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ status: 'CANCELLED', reason: 'race cancel' }),
      request(app)
        .post(`/api/orders/${o2Id}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'PICKED_UP' }),
    ]);

    const o2State = await dbClient.query<{ status: string }>(
      `SELECT status FROM orders WHERE id = $1::uuid`,
      [o2Id],
    );
    const offer2State = await dbClient.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE id = $1::uuid`,
      [offer2Id],
    );
    const riderCounters = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider.id],
    );
    const o2Events = await dbClient.query<{ type: string; c: number }>(
      `SELECT type, count(*)::int AS c FROM order_events WHERE order_id = $1::uuid GROUP BY type`,
      [o2Id],
    );
    const o2EventMap = Object.fromEntries(o2Events.rows.map((r) => [r.type, r.c]));

    if (cancelRes.status === 200) {
      expect(pickupRes.status).toBe(409);
      expect((pickupRes.body as ErrorResponseBody).error.code).toBe('ASSIGNMENT_REQUIRED');
      expect(o2State.rows[0]?.status).toBe('CANCELLED');
      expect(offer2State.rows[0]?.status).toBe('CANCELLED');
      expect(riderCounters.rows[0]).toEqual({ reserved: 0, active_load: 0 });
      expect(o2EventMap['ORDER_CANCELLED']).toBe(1);
      expect(o2EventMap['ORDER_PICKED_UP']).toBeUndefined();
    } else {
      expect(cancelRes.status).toBe(409);
      expect(pickupRes.status).toBe(200);
      expect((cancelRes.body as ErrorResponseBody).error.code).toBe('INVALID_ORDER_TRANSITION');
      expect(o2State.rows[0]?.status).toBe('PICKED_UP');
      expect(offer2State.rows[0]?.status).toBe('ACCEPTED');
      expect(riderCounters.rows[0]).toEqual({ reserved: 0, active_load: 1 });
      expect(o2EventMap['ORDER_PICKED_UP']).toBe(1);
      expect(o2EventMap['ORDER_CANCELLED']).toBeUndefined();
    }

    // Order 3: concurrent CANCELLED vs CANCELLED
    const o3Res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'race-sm-3')
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: item.id, quantity: 1 }] });
    const o3Id = (o3Res.body as OrderResponse).id;

    const cancelRace = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post(`/api/orders/${o3Id}/status`)
          .set('Authorization', `Bearer ${customer.token}`)
          .send({ status: 'CANCELLED', reason: 'dup cancel' }),
      ),
    );
    expect(cancelRace.every((r) => r.status === 200)).toBe(true);

    const o3Events = await dbClient.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM order_events WHERE order_id = $1::uuid AND type = 'ORDER_CANCELLED'`,
      [o3Id],
    );
    expect(o3Events.rows[0]?.c).toBe(1);

    await assertAllInvariantsHold(dbClient);
  });

  it('maintains consistent menu item price and availability snapshots under concurrent menu updates', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });
    const { customer, restaurant, menu } = await setupScenario(app);
    const item = must(menu[0], 'menu[0]');

    const [orderRes, menuUpdateRes] = await Promise.all([
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'menu-snapshot-race')
        .send({
          restaurant_id: restaurant.id,
          items: [{ menu_item_id: item.id, quantity: 2 }],
        }),
      dbClient.query(`UPDATE menu_items SET price_paise = 50000 WHERE id = $1::uuid`, [item.id]),
    ]);

    expect(menuUpdateRes.rowCount).toBe(1);
    expect(orderRes.status).toBe(201);
    const createdOrder = orderRes.body as OrderResponse;

    const dbRow = await dbClient.query<{ total_paise: number; unit_price_paise: number }>(
      `SELECT o.total_paise, oi.unit_price_paise
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.id = $1::uuid`,
      [createdOrder.id],
    );
    const row = must(dbRow.rows[0], 'dbRow');
    expect(row.total_paise).toBe(row.unit_price_paise * 2);
    expect([3000, 18000, 35000, 50000]).toContain(row.unit_price_paise);

    await assertAllInvariantsHold(dbClient);
  });

  it('20 concurrent name-based order creations produce exactly 1 order, 1 item set, and 1 event', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });
    const { customer, restaurant } = await setupScenario(app);

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', 'race-name-based-20')
          .send({
            restaurantId: restaurant.id,
            items: [{ name: 'Veg Thali', qty: 1 }],
          }),
      ),
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(19);
    const ids = new Set(responses.map((r) => (r.body as OrderResponse).id));
    expect(ids.size).toBe(1);

    const counts = await dbClient.query<{ o: number; e: number }>(
      `SELECT (SELECT count(*)::int FROM orders) AS o, (SELECT count(*)::int FROM order_events WHERE type = 'ORDER_CREATED') AS e`,
    );
    expect(counts.rows[0]).toEqual({ o: 1, e: 1 });
    await assertAllInvariantsHold(dbClient);
  });
});
