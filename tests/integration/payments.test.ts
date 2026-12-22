import { createHmac } from 'node:crypto';
import http from 'node:http';
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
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

function signWebhookPayload(
  rawBody: Buffer | string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
  secret: string = TEST_WEBHOOK_SECRET,
): string {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const mac = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${String(timestampSeconds)}.`, 'utf8'), buf]))
    .digest('hex');
  return `t=${String(timestampSeconds)},v1=${mac}`;
}

describe('POST /api/payments/webhook integration (tomato_live_test)', () => {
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

  async function seedOrderFixture(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
      });
    expect(evalRes.status).toBe(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'customer');
    const restaurant = must(actors.restaurants[0], 'restaurant');
    const rider = must(actors.riders[0], 'rider');

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const items = (menuRes.body as RestaurantMenuResponse).items;
    const vegThali = must(
      items.find((i) => i.name === 'Veg Thali'),
      'Veg Thali',
    );
    const paneerRoll = must(
      items.find((i) => i.name === 'Paneer Roll'),
      'Paneer Roll',
    );

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'pay-int-order-1')
      .send({
        restaurant_id: restaurant.id,
        items: [
          { menu_item_id: vegThali.id, quantity: 1 },
          { menu_item_id: paneerRoll.id, quantity: 1 },
        ],
      });
    expect(orderRes.status).toBe(201);
    const order = orderRes.body as OrderResponse;
    expect(order.total).toBe(530);

    return { customer, restaurant, rider, order };
  }

  it('A & F: completes full payment -> restaurant accept -> READY lifecycle and rejects client-controlled overrides', async () => {
    const logLines: string[] = [];
    const testLogger = createLogger({
      level: 'info',
      destination: new Writable({
        write(chunk: Buffer, _enc, cb) {
          logLines.push(chunk.toString('utf8'));
          cb();
        },
      }),
    });

    const app = createApp({
      logger: testLogger,
      evalOptions: { enableEvalActors: true },
      paymentOptions: {
        webhookSecret: TEST_WEBHOOK_SECRET,
        paymentService: new PaymentService({ logger: testLogger }),
      },
    });
    const { restaurant, order } = await seedOrderFixture(app);

    // Unpaid acceptance fails
    const unpaidAccept = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);

    // Webhook requires no JWT and ignores extra/privileged metadata
    const bodyStr = JSON.stringify({
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: {
        order_id: order.id.toUpperCase(),
        amount: 530,
        status: 'ACCEPTED',
        refund_status: 'REQUIRED',
        rider_id: '99999999-9999-4999-8999-999999999999',
        restaurant_id: '99999999-9999-4999-8999-999999999999',
      },
      extra_provider_meta: { gateway: 'test' },
    });
    const sig = signWebhookPayload(bodyStr);

    const payRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(bodyStr);
    expect(payRes.status).toBe(200);
    expect(payRes.body).toEqual({
      received: true,
      order_id: order.id,
      payment_status: 'SUCCEEDED',
    });

    // Verify DB state: PLACED + SUCCEEDED (not auto-accepted, no rider assigned)
    const dbOrder = await dbClient.query<{
      status: string;
      payment_status: string;
      paid_amount_paise: number;
      paid_at: Date | null;
      refund_status: string;
    }>(
      `SELECT status, payment_status, paid_amount_paise, paid_at, refund_status
       FROM orders WHERE id = $1::uuid`,
      [order.id],
    );
    expect(dbOrder.rows[0]?.status).toBe('PLACED');
    expect(dbOrder.rows[0]?.payment_status).toBe('SUCCEEDED');
    expect(dbOrder.rows[0]?.paid_amount_paise).toBe(53000);
    expect(dbOrder.rows[0]?.paid_at).not.toBeNull();
    expect(dbOrder.rows[0]?.refund_status).toBe('NONE');

    // Restaurant accepts and marks READY -> dispatch eligible
    const acceptRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);

    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);

    const dispatchMeta = await dbClient.query<{ next_dispatch_at: Date | null }>(
      `SELECT next_dispatch_at FROM orders WHERE id = $1::uuid`,
      [order.id],
    );
    expect(dispatchMeta.rows[0]?.next_dispatch_at).not.toBeNull();

    // Verify logs do not expose secret, signature, or raw body
    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).toContain('evt_pay_001');
    expect(joinedLogs).not.toContain(TEST_WEBHOOK_SECRET);
    expect(joinedLogs).not.toContain(sig);
    expect(joinedLogs).not.toContain('extra_provider_meta');

    await assertAllInvariantsHold(dbClient);
  });

  it('B & E: rejects invalid signatures, stale/future timestamps, malformed/unsupported/oversized/compressed/mismatched bodies, and supports raw-body variants', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { order } = await seedOrderFixture(app);
    const nowSec = Math.floor(Date.now() / 1000);

    const validPayload = JSON.stringify({
      id: 'evt_bad_tests',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });

    // Missing / invalid / wrong secret / altered body / stale / future
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .send(validPayload)
      ).status,
    ).toBe(401);

    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', `t=${String(nowSec)},v1=${'0'.repeat(64)}`)
          .send(validPayload)
      ).status,
    ).toBe(401);

    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(validPayload, nowSec, 'wrong_secret'))
          .send(validPayload)
      ).status,
    ).toBe(401);

    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(validPayload, nowSec))
          .send(validPayload.replace('530', '531'))
      ).status,
    ).toBe(401);

    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(validPayload, nowSec - 301))
          .send(validPayload)
      ).status,
    ).toBe(401);

    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(validPayload, nowSec + 301))
          .send(validPayload)
      ).status,
    ).toBe(401);

    // Malformed JSON with valid signature -> 400 INVALID_JSON
    const badJson = '{"id":"evt_mal",';
    const badJsonRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(badJson))
      .send(badJson);
    expect(badJsonRes.status).toBe(400);
    expect((badJsonRes.body as ErrorResponseBody).error.code).toBe('INVALID_JSON');

    // Unsupported event type -> 400 UNSUPPORTED_EVENT_TYPE
    const unsup = JSON.stringify({
      id: 'evt_unsup',
      type: 'payment.failed',
      data: { order_id: order.id, amount: 530 },
    });
    const unsupRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(unsup))
      .send(unsup);
    expect(unsupRes.status).toBe(400);
    expect((unsupRes.body as ErrorResponseBody).error.code).toBe('UNSUPPORTED_EVENT_TYPE');

    // Unknown order -> 404 ORDER_NOT_FOUND
    const unknownOrder = JSON.stringify({
      id: 'evt_unknown_order',
      type: 'payment.succeeded',
      data: { order_id: '00000000-0000-4000-8000-000000000099', amount: 530 },
    });
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(unknownOrder))
          .send(unknownOrder)
      ).status,
    ).toBe(404);

    // Underpayment & overpayment -> 409 AMOUNT_MISMATCH (order stays PENDING)
    for (const [evtId, amt] of [
      ['evt_under', 529],
      ['evt_over', 531],
    ] as const) {
      const body = JSON.stringify({
        id: evtId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: amt },
      });
      const res = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhookPayload(body))
        .send(body);
      expect(res.status).toBe(409);
      expect((res.body as ErrorResponseBody).error.code).toBe('AMOUNT_MISMATCH');
    }

    // Zero, negative, sub-paise, non-numeric, invalid UUID -> 400
    for (const badBody of [
      JSON.stringify({
        id: 'e1',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 0 },
      }),
      JSON.stringify({
        id: 'e2',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: -5 },
      }),
      JSON.stringify({
        id: 'e3',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 530.005 },
      }),
      JSON.stringify({
        id: 'e4',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: '530abc' },
      }),
      JSON.stringify({
        id: 'e5',
        type: 'payment.succeeded',
        data: { order_id: 'bad-uuid', amount: 530 },
      }),
    ]) {
      expect(
        (
          await request(app)
            .post('/api/payments/webhook')
            .set('Content-Type', 'application/json')
            .set('X-Signature', signWebhookPayload(badBody))
            .send(badBody)
        ).status,
      ).toBe(400);
    }

    // Oversized body (> 64KB) -> 413
    const hugeBody = JSON.stringify({
      id: 'evt_huge',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
      pad: 'a'.repeat(70_000),
    });
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(hugeBody))
          .send(hugeBody)
      ).status,
    ).toBe(413);

    // Unsupported compressed Content-Encoding -> 415
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('Content-Encoding', 'gzip')
          .set('X-Signature', signWebhookPayload(validPayload))
          .send(validPayload)
      ).status,
    ).toBe(415);

    // Order must still be PENDING
    const stillPending = await dbClient.query<{ payment_status: string }>(
      `SELECT payment_status FROM orders WHERE id = $1::uuid`,
      [order.id],
    );
    expect(stillPending.rows[0]?.payment_status).toBe('PENDING');

    // E: Raw-body compatibility (charset, missing Content-Type, UTF-8 + newlines)
    const multilineUtf8 =
      '{\n  "id": "evt_compat_ok",\n  "type": "payment.succeeded",\n  "data": {\n    "order_id": "' +
      order.id +
      '",\n    "amount": 530,\n    "note": "थाली"\n  }\n}\n';
    const compatRes = await request(app)
      .post('/api/payments/webhook')
      .unset('Content-Type')
      .set('X-Signature', signWebhookPayload(multilineUtf8))
      .send(multilineUtf8);
    expect(compatRes.status).toBe(200);

    // Verify charset Content-Type works too (hits ALREADY_PAID on new event ID)
    const charsetBody = JSON.stringify({
      id: 'evt_charset_check',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    const charsetRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json; charset=utf-8')
      .set('X-Signature', signWebhookPayload(charsetBody))
      .send(charsetBody);
    expect(charsetRes.status).toBe(409);
    expect((charsetRes.body as ErrorResponseBody).error.code).toBe('ALREADY_PAID');

    await assertAllInvariantsHold(dbClient);
  });

  it('C & D: enforces durable deduplication across restarts, amount-mismatch recovery, and cancellation refund rules', async () => {
    const app1 = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { customer, order } = await seedOrderFixture(app1);

    // 1. Amount mismatch persists audit row; reusing same event ID with corrected amount -> PAYMENT_EVENT_CONFLICT
    const badAmtBody = JSON.stringify({
      id: 'evt_mismatch_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 100 },
    });
    expect(
      (
        await request(app1)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(badAmtBody))
          .send(badAmtBody)
      ).status,
    ).toBe(409);

    const reusedMismatchId = JSON.stringify({
      id: 'evt_mismatch_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    const reuseRes = await request(app1)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(reusedMismatchId))
      .send(reusedMismatchId);
    expect(reuseRes.status).toBe(409);
    expect((reuseRes.body as ErrorResponseBody).error.code).toBe('PAYMENT_EVENT_CONFLICT');

    // 2. New event ID succeeds and pays order
    const okBody = JSON.stringify({
      id: 'evt_valid_after_mismatch',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    expect(
      (
        await request(app1)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(okBody))
          .send(okBody)
      ).status,
    ).toBe(200);

    // 3. Duplicate with fresh timestamp on a brand new Express app instance -> 409 DUPLICATE_PAYMENT_EVENT
    const app2 = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const replayRes = await request(app2)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(okBody, Math.floor(Date.now() / 1000) + 5))
      .send(okBody);
    expect(replayRes.status).toBe(409);
    expect((replayRes.body as ErrorResponseBody).error.code).toBe('DUPLICATE_PAYMENT_EVENT');

    // 4. Scenario B: Customer cancels first -> late valid payment -> CANCELLED + SUCCEEDED + REQUIRED
    const o2Res = await request(app1)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'late-pay-cancel')
      .send({
        restaurant_id: order.restaurant_id,
        items: [{ menu_item_id: must(order.items[0], 'item0').menu_item_id, quantity: 1 }],
      });
    const o2 = o2Res.body as OrderResponse;

    await request(app1)
      .post(`/api/orders/${o2.id}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'CANCELLED', reason: 'cancelled before payment' });

    const lateBody = JSON.stringify({
      id: 'evt_late_cancel',
      type: 'payment.succeeded',
      data: { order_id: o2.id, amount: o2.total },
    });
    const lateRes = await request(app1)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(lateBody))
      .send(lateBody);
    expect(lateRes.status).toBe(200);
    expect(lateRes.body).toEqual({
      received: true,
      order_id: o2.id,
      payment_status: 'SUCCEEDED',
      refund_status: 'REQUIRED',
    });

    const o2Db = await dbClient.query<{
      status: string;
      payment_status: string;
      refund_status: string;
    }>(`SELECT status, payment_status, refund_status FROM orders WHERE id = $1::uuid`, [o2.id]);
    expect(o2Db.rows[0]).toEqual({
      status: 'CANCELLED',
      payment_status: 'SUCCEEDED',
      refund_status: 'REQUIRED',
    });

    await assertAllInvariantsHold(dbClient);
  });

  it('Step 19: rolls back entire payment mutation on fault injection at all 3 transaction stages and succeeds on retry', async () => {
    const healthyApp = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { order } = await seedOrderFixture(healthyApp);

    const hooks: Array<
      'onAfterPaymentEventInsert' | 'onAfterOrderPaymentUpdate' | 'onBeforePaymentOrderEventInsert'
    > = [
      'onAfterPaymentEventInsert',
      'onAfterOrderPaymentUpdate',
      'onBeforePaymentOrderEventInsert',
    ];

    for (const hookName of hooks) {
      const faultService = new PaymentService({
        faultHooks: {
          [hookName]: () => {
            throw new Error(`Injected failure at ${hookName}`);
          },
        },
      });
      const failingApp = createApp({
        paymentOptions: {
          webhookSecret: TEST_WEBHOOK_SECRET,
          paymentService: faultService,
        },
      });

      const body = JSON.stringify({
        id: `evt_fi_${hookName}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 530 },
      });

      const failRes = await request(failingApp)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhookPayload(body))
        .send(body);
      expect(failRes.status).toBe(500);

      const checkDb = await dbClient.query<{
        payment_status: string;
        paid_at: Date | null;
        paid_amount_paise: number | null;
        pe_cnt: number;
        oe_cnt: number;
      }>(
        `SELECT o.payment_status, o.paid_at, o.paid_amount_paise,
                (SELECT count(*)::int FROM payment_events WHERE id = $2) AS pe_cnt,
                (SELECT count(*)::int FROM order_events WHERE order_id = o.id AND type = 'PAYMENT_SUCCEEDED') AS oe_cnt
         FROM orders o WHERE o.id = $1::uuid`,
        [order.id, `evt_fi_${hookName}`],
      );
      expect(checkDb.rows[0]).toEqual({
        payment_status: 'PENDING',
        paid_at: null,
        paid_amount_paise: null,
        pe_cnt: 0,
        oe_cnt: 0,
      });
    }

    // Retry with the same event ID from the last hook succeeds on the healthy app
    const retryBody = JSON.stringify({
      id: 'evt_fi_onBeforePaymentOrderEventInsert',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    const retryRes = await request(healthyApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(retryBody))
      .send(retryBody);
    expect(retryRes.status).toBe(200);

    await assertAllInvariantsHold(dbClient);
  });

  it('Fix 7, 9, 11: verifies string payment amounts, unknown-order audit policy, forged non-reservation, and payment immutability', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const { customer, order } = await seedOrderFixture(app);

    // Fix 9 (1-6): Unknown order returns 404, persists UNKNOWN_ORDER, duplicate returns 409,
    // same event ID cannot pay a future order, new valid event ID can.
    const unknownOrderId = '00000000-0000-4000-8000-000000000777';
    const unknownBody = JSON.stringify({
      id: 'evt_unknown_policy_1',
      type: 'payment.succeeded',
      data: { order_id: unknownOrderId, amount: '530.00' },
    });
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(unknownBody))
          .send(unknownBody)
      ).status,
    ).toBe(404);

    const unknownAudit = await dbClient.query<{ outcome: string; order_id: string | null }>(
      `SELECT outcome, order_id FROM payment_events WHERE id = 'evt_unknown_policy_1'`,
    );
    expect(unknownAudit.rows[0]).toEqual({ outcome: 'UNKNOWN_ORDER', order_id: null });

    const dupUnknown = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(unknownBody))
      .send(unknownBody);
    expect(dupUnknown.status).toBe(409);
    expect((dupUnknown.body as ErrorResponseBody).error.code).toBe('DUPLICATE_PAYMENT_EVENT');

    const conflictUnknown = JSON.stringify({
      id: 'evt_unknown_policy_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    const conflictRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(conflictUnknown))
      .send(conflictUnknown);
    expect(conflictRes.status).toBe(409);
    expect((conflictRes.body as ErrorResponseBody).error.code).toBe('PAYMENT_EVENT_CONFLICT');

    // Fix 9 (9-10): Forged request cannot reserve an event ID; valid request with same ID succeeds
    const forgedBody = JSON.stringify({
      id: 'evt_forged_then_valid',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: '530.00' },
    });
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(forgedBody, undefined, 'wrong_secret'))
          .send(forgedBody)
      ).status,
    ).toBe(401);

    const validAfterForged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(forgedBody))
      .send(forgedBody);
    expect(validAfterForged.status).toBe(200);

    // Fix 7: Repeated event with numeric 530 vs string "530.00" is detected as duplicate
    const numericReplay = JSON.stringify({
      id: 'evt_forged_then_valid',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    const numReplayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(numericReplay))
      .send(numericReplay);
    expect(numReplayRes.status).toBe(409);
    expect((numReplayRes.body as ErrorResponseBody).error.code).toBe('DUPLICATE_PAYMENT_EVENT');

    // Fix 11: Capture original paid_at, paid_amount_paise, and PAYMENT_SUCCEEDED event and verify immutability
    const initialSnap = await dbClient.query<{
      paid_at: Date;
      paid_amount_paise: number;
      ev_id: number;
      ev_created: Date;
    }>(
      `SELECT o.paid_at, o.paid_amount_paise, e.id AS ev_id, e.created_at AS ev_created
       FROM orders o
       JOIN order_events e ON e.order_id = o.id AND e.type = 'PAYMENT_SUCCEEDED'
       WHERE o.id = $1::uuid`,
      [order.id],
    );
    const snap = must(initialSnap.rows[0], 'initialSnap');

    // 1-4: identical replay, fresh ts replay, different ID already paid, mismatch after payment
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(forgedBody))
      .send(forgedBody);
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(forgedBody, Math.floor(Date.now() / 1000) + 10))
      .send(forgedBody);
    const newIdPaid = JSON.stringify({
      id: 'evt_immut_new_id',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(newIdPaid))
      .send(newIdPaid);
    const badAmtPaid = JSON.stringify({
      id: 'evt_immut_bad_amt',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 100 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(badAmtPaid))
      .send(badAmtPaid);

    // 5-6: Cancel order, then send duplicate + new event
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'CANCELLED', reason: 'immutability check' });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(forgedBody))
      .send(forgedBody);
    const postCancelNew = JSON.stringify({
      id: 'evt_immut_post_cancel',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 530 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(postCancelNew))
      .send(postCancelNew);

    const afterSnap = await dbClient.query<{
      paid_at: Date;
      paid_amount_paise: number;
      ev_id: number;
      ev_created: Date;
      ev_cnt: number;
    }>(
      `SELECT o.paid_at, o.paid_amount_paise, e.id AS ev_id, e.created_at AS ev_created,
              (SELECT count(*)::int FROM order_events WHERE order_id = o.id AND type = 'PAYMENT_SUCCEEDED') AS ev_cnt
       FROM orders o
       JOIN order_events e ON e.order_id = o.id AND e.type = 'PAYMENT_SUCCEEDED'
       WHERE o.id = $1::uuid`,
      [order.id],
    );
    expect(afterSnap.rows[0]?.paid_at.getTime()).toBe(snap.paid_at.getTime());
    expect(afterSnap.rows[0]?.paid_amount_paise).toBe(snap.paid_amount_paise);
    expect(afterSnap.rows[0]?.ev_id).toBe(snap.ev_id);
    expect(afterSnap.rows[0]?.ev_created.getTime()).toBe(snap.ev_created.getTime());
    expect(afterSnap.rows[0]?.ev_cnt).toBe(1);

    await assertAllInvariantsHold(dbClient);
  });

  it('Fix 13: processes signed webhook via native Node http.request with NO Content-Type header', async () => {
    let observedContentType: string | undefined = 'not-checked';
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
      registerTestRoutes: () => {
        // no-op
      },
    });
    // Wrap app in a raw node HTTP listener to inspect the actual incoming headers
    const server = http.createServer((req, res) => {
      if (req.url === '/api/payments/webhook') {
        observedContentType = req.headers['content-type'];
      }
      app(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected ephemeral TCP port');
      }
      const { order } = await seedOrderFixture(app);
      const rawBytes = Buffer.from(
        JSON.stringify({
          id: 'evt_native_no_ct',
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 530 },
        }),
        'utf8',
      );
      const sig = signWebhookPayload(rawBytes);

      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: '/api/payments/webhook',
            method: 'POST',
            headers: {
              'X-Signature': sig,
              'Content-Length': rawBytes.length,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        req.write(rawBytes);
        req.end();
      });

      expect(observedContentType).toBeUndefined();
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        received: true,
        order_id: order.id,
        payment_status: 'SUCCEEDED',
      });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it('Fix 16: executes complete evaluator-style HTTP E2E flow with name+qty and canonical menu-ID formats', async () => {
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
    });

    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } });
    expect(evalRes.status).toBe(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'customer');
    const restaurant = must(actors.restaurants[0], 'restaurant');

    // Flow 1: Name + qty order creation (no menu discovery needed)
    const nameOrderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'e2e-name-flow')
      .send({
        restaurant_id: restaurant.id,
        items: [{ name: 'Veg Thali', qty: 1 }],
      });
    expect(nameOrderRes.status).toBe(201);
    const nameOrder = nameOrderRes.body as OrderResponse;
    expect(nameOrder.total).toBe(350);

    const unpaidAccept = await request(app)
      .post(`/api/orders/${nameOrder.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);

    const payPayload1 = JSON.stringify({
      id: 'evt_e2e_name_1',
      type: 'payment.succeeded',
      data: { order_id: nameOrder.id, amount: nameOrder.total },
    });
    const payRes1 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(payPayload1))
      .send(payPayload1);
    expect(payRes1.status).toBe(200);

    const replayRes1 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(payPayload1))
      .send(payPayload1);
    expect(replayRes1.status).toBe(409);

    expect(
      (
        await request(app)
          .post(`/api/orders/${nameOrder.id}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/orders/${nameOrder.id}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'READY' })
      ).status,
    ).toBe(200);

    const getOrder1 = await request(app)
      .get(`/api/orders/${nameOrder.id}`)
      .set('Authorization', `Bearer ${customer.token}`);
    expect(getOrder1.status).toBe(200);
    expect((getOrder1.body as OrderResponse).status).toBe('READY');

    const dispCheck1 = await dbClient.query<{ next_dispatch_at: Date | null }>(
      `SELECT next_dispatch_at FROM orders WHERE id = $1::uuid`,
      [nameOrder.id],
    );
    expect(dispCheck1.rows[0]?.next_dispatch_at).not.toBeNull();

    // Flow 2: Canonical menu-ID flow
    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const items = (menuRes.body as RestaurantMenuResponse).items;
    const vegThali = must(
      items.find((i) => i.name === 'Veg Thali'),
      'Veg Thali',
    );
    const paneerRoll = must(
      items.find((i) => i.name === 'Paneer Roll'),
      'Paneer Roll',
    );

    const canonOrderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'e2e-canon-flow')
      .send({
        restaurant_id: restaurant.id,
        items: [
          { menu_item_id: vegThali.id, quantity: 1 },
          { menu_item_id: paneerRoll.id, quantity: 1 },
        ],
      });
    expect(canonOrderRes.status).toBe(201);
    const canonOrder = canonOrderRes.body as OrderResponse;
    expect(canonOrder.total).toBe(530);

    const payPayload2 = JSON.stringify({
      id: 'evt_e2e_canon_1',
      type: 'payment.succeeded',
      data: { order_id: canonOrder.id, amount: canonOrder.total },
    });
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhookPayload(payPayload2))
          .send(payPayload2)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/orders/${canonOrder.id}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/orders/${canonOrder.id}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'READY' })
      ).status,
    ).toBe(200);

    await assertAllInvariantsHold(dbClient);
  });
});
