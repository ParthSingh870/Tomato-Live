import { createHmac } from 'node:crypto';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import { PaymentService } from '../../src/modules/payments/payment.service.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import type { ErrorResponseBody } from '../../src/shared/types/http.js';
import { assertAllInvariantsHold } from '../database/helpers/invariants.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';

const TEST_WEBHOOK_SECRET = 'test_only_payment_webhook_secret_not_eval';

function signBody(rawBody: string, ts: number = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', TEST_WEBHOOK_SECRET)
    .update(Buffer.concat([Buffer.from(`${String(ts)}.`, 'utf8'), Buffer.from(rawBody, 'utf8')]))
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

describe('Payments HTTP concurrency suite P1-P7 (tomato_live_test)', () => {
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

  async function createTestOrder(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 2, near: { lat: 25.61, lng: 85.12 } });
    const actors = evalRes.body as EvalActorsResponse;
    const customer1 = must(actors.customers[0], 'customer1');
    const customer2 = must(actors.customers[1], 'customer2');
    const restaurant = must(actors.restaurants[0], 'restaurant');

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer1.token}`);
    const vegThali = must((menuRes.body as RestaurantMenuResponse).items[0], 'item0');

    const o1 = (
      await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1.token}`)
        .set('Idempotency-Key', 'p-conc-1')
        .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: vegThali.id, quantity: 1 }] })
    ).body as OrderResponse;

    const o2 = (
      await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer2.token}`)
        .set('Idempotency-Key', 'p-conc-2')
        .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: vegThali.id, quantity: 1 }] })
    ).body as OrderResponse;

    return { customer1, restaurant, o1, o2 };
  }

  it('P1: 20 simultaneous identical webhooks produce 1 success, 19 duplicates, 1 PaymentEvent, and 1 OrderEvent', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { o1 } = await createTestOrder(app);

    const body = JSON.stringify({
      id: 'evt_p1_identical',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signBody(body))
          .send(body),
      ),
    );

    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    const dupes = responses.filter((r) => r.status === 409);
    expect(dupes).toHaveLength(19);
    for (const d of dupes) {
      expect((d.body as ErrorResponseBody).error.code).toBe('DUPLICATE_PAYMENT_EVENT');
    }

    const counts = await dbClient.query<{
      pe: number;
      oe: number;
      payment_status: string;
      paid_amount_paise: number;
      paid_at: Date | null;
    }>(
      `SELECT
         (SELECT count(*)::int FROM payment_events WHERE id = 'evt_p1_identical') AS pe,
         (SELECT count(*)::int FROM order_events WHERE order_id = $1::uuid AND type = 'PAYMENT_SUCCEEDED') AS oe,
         o.payment_status,
         o.paid_amount_paise,
         o.paid_at
       FROM orders o WHERE o.id = $1::uuid`,
      [o1.id],
    );
    expect(counts.rows[0]?.pe).toBe(1);
    expect(counts.rows[0]?.oe).toBe(1);
    expect(counts.rows[0]?.payment_status).toBe('SUCCEEDED');
    expect(counts.rows[0]?.paid_amount_paise).toBe(Math.round(o1.total * 100));
    expect(counts.rows[0]?.paid_at).not.toBeNull();
    await assertAllInvariantsHold(dbClient);
  });

  it('P2: 20 simultaneous different event IDs for same order produce 1 PROCESSED, 19 ALREADY_PAID, and 1 OrderEvent', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { o1 } = await createTestOrder(app);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const body = JSON.stringify({
          id: `evt_p2_${String(i)}`,
          type: 'payment.succeeded',
          data: { order_id: o1.id, amount: o1.total },
        });
        return request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signBody(body))
          .send(body);
      }),
    );

    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    const alreadyPaid = responses.filter((r) => r.status === 409);
    expect(alreadyPaid).toHaveLength(19);
    for (const r of alreadyPaid) {
      expect((r.body as ErrorResponseBody).error.code).toBe('ALREADY_PAID');
    }

    const counts = await dbClient.query<{ proc: number; ap: number; oe: number }>(
      `SELECT
         (SELECT count(*)::int FROM payment_events WHERE order_id = $1::uuid AND outcome = 'PROCESSED') AS proc,
         (SELECT count(*)::int FROM payment_events WHERE order_id = $1::uuid AND outcome = 'ALREADY_PAID') AS ap,
         (SELECT count(*)::int FROM order_events WHERE order_id = $1::uuid AND type = 'PAYMENT_SUCCEEDED') AS oe`,
      [o1.id],
    );
    expect(counts.rows[0]).toEqual({ proc: 1, ap: 19, oe: 1 });
    await assertAllInvariantsHold(dbClient);
  });

  it('P3: same event ID concurrently submitted for two different orders pays exactly one and rejects the other with conflict', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { o1, o2 } = await createTestOrder(app);

    const body1 = JSON.stringify({
      id: 'evt_p3_shared',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });
    const body2 = JSON.stringify({
      id: 'evt_p3_shared',
      type: 'payment.succeeded',
      data: { order_id: o2.id, amount: o2.total },
    });

    const [res1, res2] = await Promise.all([
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signBody(body1))
        .send(body1),
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signBody(body2))
        .send(body2),
    ]);

    expect([res1.status, res2.status].sort()).toEqual([200, 409]);
    const winningOrderId = res1.status === 200 ? o1.id : o2.id;
    const losingOrderId = res1.status === 200 ? o2.id : o1.id;
    const conflictRes = res1.status === 409 ? res1 : res2;
    expect((conflictRes.body as ErrorResponseBody).error.code).toBe('PAYMENT_EVENT_CONFLICT');

    const p3Check = await dbClient.query<{
      w_status: string;
      w_amt: number | null;
      w_ev: number;
      l_status: string;
      l_amt: number | null;
      l_paid_at: Date | null;
      l_ev: number;
      pe_order_id: string | null;
    }>(
      `SELECT
         w.payment_status AS w_status,
         w.paid_amount_paise AS w_amt,
         (SELECT count(*)::int FROM order_events WHERE order_id = w.id AND type = 'PAYMENT_SUCCEEDED') AS w_ev,
         l.payment_status AS l_status,
         l.paid_amount_paise AS l_amt,
         l.paid_at AS l_paid_at,
         (SELECT count(*)::int FROM order_events WHERE order_id = l.id AND type = 'PAYMENT_SUCCEEDED') AS l_ev,
         (SELECT order_id FROM payment_events WHERE id = 'evt_p3_shared') AS pe_order_id
       FROM orders w
       JOIN orders l ON l.id = $2::uuid
       WHERE w.id = $1::uuid`,
      [winningOrderId, losingOrderId],
    );
    expect(p3Check.rows[0]).toEqual({
      w_status: 'SUCCEEDED',
      w_amt: Math.round(o1.total * 100),
      w_ev: 1,
      l_status: 'PENDING',
      l_amt: null,
      l_paid_at: null,
      l_ev: 0,
      pe_order_id: winningOrderId,
    });
    await assertAllInvariantsHold(dbClient);
  });

  it('P4: valid payment vs amount-mismatch payment with different event IDs pays order once and audits mismatch', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { o1 } = await createTestOrder(app);

    const validBody = JSON.stringify({
      id: 'evt_p4_valid',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });
    const badBody = JSON.stringify({
      id: 'evt_p4_bad',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total - 1 },
    });

    const [rValid, rBad] = await Promise.all([
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signBody(validBody))
        .send(validBody),
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signBody(badBody))
        .send(badBody),
    ]);

    expect(rValid.status).toBe(200);
    expect(rBad.status).toBe(409);
    expect((rBad.body as ErrorResponseBody).error.code).toBe('AMOUNT_MISMATCH');

    const counts = await dbClient.query<{ proc: number; mm: number; oe: number }>(
      `SELECT
         (SELECT count(*)::int FROM payment_events WHERE order_id = $1::uuid AND outcome = 'PROCESSED') AS proc,
         (SELECT count(*)::int FROM payment_events WHERE order_id = $1::uuid AND outcome = 'AMOUNT_MISMATCH') AS mm,
         (SELECT count(*)::int FROM order_events WHERE order_id = $1::uuid AND type = 'PAYMENT_SUCCEEDED') AS oe`,
      [o1.id],
    );
    expect(counts.rows[0]).toEqual({ proc: 1, mm: 1, oe: 1 });
    await assertAllInvariantsHold(dbClient);
  });

  it('P5: payment vs customer cancellation converges to CANCELLED + SUCCEEDED + REQUIRED', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { customer1, o1 } = await createTestOrder(app);

    const payBody = JSON.stringify({
      id: 'evt_p5_race',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });

    const [payRes, cancelRes] = await Promise.all([
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signBody(payBody))
        .send(payBody),
      request(app)
        .post(`/api/orders/${o1.id}/status`)
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ status: 'CANCELLED', reason: 'concurrent cancel' }),
    ]);

    expect(payRes.status).toBe(200);
    expect(cancelRes.status).toBe(200);

    const finalState = await dbClient.query<{
      status: string;
      payment_status: string;
      refund_status: string;
      pay_ev: number;
      cancel_ev: number;
      active_claims: number;
    }>(
      `SELECT status, payment_status, refund_status,
              (SELECT count(*)::int FROM order_events WHERE order_id = orders.id AND type = 'PAYMENT_SUCCEEDED') AS pay_ev,
              (SELECT count(*)::int FROM order_events WHERE order_id = orders.id AND type = 'ORDER_CANCELLED') AS cancel_ev,
              (SELECT count(*)::int FROM dispatch_offers WHERE order_id = orders.id AND holds_slot IS TRUE) AS active_claims
       FROM orders WHERE id = $1::uuid`,
      [o1.id],
    );
    expect(finalState.rows[0]).toEqual({
      status: 'CANCELLED',
      payment_status: 'SUCCEEDED',
      refund_status: 'REQUIRED',
      pay_ev: 1,
      cancel_ev: 1,
      active_claims: 0,
    });
    await assertAllInvariantsHold(dbClient);
  });

  it('P6: payment vs restaurant acceptance never allows unpaid ACCEPTED', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { restaurant, o1 } = await createTestOrder(app);

    const payBody = JSON.stringify({
      id: 'evt_p6_race',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });

    const [payRes, acceptRes] = await Promise.all([
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signBody(payBody))
        .send(payBody),
      request(app)
        .post(`/api/orders/${o1.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' }),
    ]);

    expect(payRes.status).toBe(200);
    expect([200, 409]).toContain(acceptRes.status);
    const p6State = await dbClient.query<{
      status: string;
      payment_status: string;
      paid_amount_paise: number;
      pay_ev: number;
      acc_ev: number;
    }>(
      `SELECT status, payment_status, paid_amount_paise,
              (SELECT count(*)::int FROM order_events WHERE order_id = orders.id AND type = 'PAYMENT_SUCCEEDED') AS pay_ev,
              (SELECT count(*)::int FROM order_events WHERE order_id = orders.id AND type = 'ORDER_ACCEPTED') AS acc_ev
       FROM orders WHERE id = $1::uuid`,
      [o1.id],
    );
    if (acceptRes.status === 409) {
      expect((acceptRes.body as ErrorResponseBody).error.code).toBe('PAYMENT_REQUIRED');
      expect(p6State.rows[0]).toEqual({
        status: 'PLACED',
        payment_status: 'SUCCEEDED',
        paid_amount_paise: Math.round(o1.total * 100),
        pay_ev: 1,
        acc_ev: 0,
      });
    } else {
      expect(p6State.rows[0]).toEqual({
        status: 'ACCEPTED',
        payment_status: 'SUCCEEDED',
        paid_amount_paise: Math.round(o1.total * 100),
        pay_ev: 1,
        acc_ev: 1,
      });
    }
    await assertAllInvariantsHold(dbClient);
  });

  it('P7: webhook rollback under fault injection leaves order unpaid and retry succeeds cleanly', async () => {
    const healthyApp = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { o1 } = await createTestOrder(healthyApp);

    const failingApp = createApp({
      paymentOptions: {
        webhookSecret: TEST_WEBHOOK_SECRET,
        paymentService: new PaymentService({
          faultHooks: {
            onBeforePaymentOrderEventInsert: () => {
              throw new Error('P7 fault');
            },
          },
        }),
      },
    });

    const body = JSON.stringify({
      id: 'evt_p7_retry',
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });

    const failRes = await request(failingApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signBody(body))
      .send(body);
    expect(failRes.status).toBe(500);

    const retryRes = await request(healthyApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signBody(body))
      .send(body);
    expect(retryRes.status).toBe(200);

    await assertAllInvariantsHold(dbClient);
  });
});
