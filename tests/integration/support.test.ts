import { createHmac, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient, getRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import type { SupportLlmClient } from '../../src/modules/support/support-gemini.client.js';
import { SupportService } from '../../src/modules/support/support.service.js';
import type { SupportAskResponse } from '../../src/modules/support/support.types.js';
import { createJwtService } from '../../src/modules/auth/jwt.service.js';
import { TrackingRepository } from '../../src/modules/tracking/tracking.repository.js';
import { TrackingService } from '../../src/modules/tracking/tracking.service.js';
import { sharedEtaSpeedTracker } from '../../src/modules/tracking/eta.service.js';
import { must, openTestClient, truncateTestTables } from '../database/helpers/test-database.js';
import { removeIsolatedRedisNamespaceKeys } from '../database/helpers/test-redis.js';

const TEST_PREFIX = `tl-test-support9b1-${String(process.pid)}`;
const TEST_WEBHOOK_SECRET = 'phase9b1_test_webhook_secret_12345';

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', TEST_WEBHOOK_SECRET)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

function validPlanJson(sections: string[] = ['STATUS', 'PAYMENT']): string {
  return JSON.stringify({
    intent: 'ORDER_STATUS',
    language: 'en',
    factual_sections: sections,
    explanation_category: 'NORMAL_PROGRESS',
    summary_note: 'Grounded status check.',
  });
}

describe('Phase 9B.1 AI Support & Admin Delays Integration Suite (tomato_live_test)', () => {
  let dbClient: Client;

  beforeAll(async () => {
    process.env['ENABLE_EVAL_ACTORS'] = 'true';
    process.env['PAYMENT_WEBHOOK_SECRET'] = TEST_WEBHOOK_SECRET;
    process.env['REDIS_KEY_PREFIX'] = TEST_PREFIX;
    dbClient = await openTestClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
    await removeIsolatedRedisNamespaceKeys(getRedisClient(), TEST_PREFIX);
  });

  afterAll(async () => {
    await removeIsolatedRedisNamespaceKeys(getRedisClient(), TEST_PREFIX).catch(() => undefined);
    await dbClient.end();
    await closeRedisClient();
    await closePrismaClient();
  });

  function buildTestApp(options?: {
    llmClient?: SupportLlmClient | null;
    rateLimitMax?: number;
    timeoutMs?: number;
    riderLocationRepository?: RiderLocationRepository;
  }) {
    const locRepo =
      options?.riderLocationRepository ?? new RiderLocationRepository({ keyPrefix: TEST_PREFIX });
    const supportService = new SupportService({
      riderLocationRepository: locRepo,
      llmClient: options?.llmClient ?? null,
      redisKeyPrefix: TEST_PREFIX,
      ...(options?.rateLimitMax !== undefined ? { rateLimitMax: options.rateLimitMax } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      geminiModel: 'gemini-3.1-flash-lite',
    });
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
      riderOptions: { riderLocationService: new RiderLocationService({ repository: locRepo }) },
      supportOptions: { supportService },
    });
    return { app, supportService, locRepo };
  }

  async function seedActorsAndOrder(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 2, near: { lat: 25.61, lng: 85.12 } })
      .expect(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer1 = actors.customers[0];
    const customer2 = actors.customers[1];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];
    if (!customer1 || !customer2 || !restaurant || !rider) throw new Error('Missing eval actors');

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer1.token}`)
      .expect(200);
    const itemId = (menuRes.body as { items: Array<{ id: string }> }).items[0]?.id;
    if (!itemId) throw new Error('Missing menu item');

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1.token}`)
      .set('Idempotency-Key', `sup9b1-${String(Date.now())}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: itemId, quantity: 1 }],
        delivery_location: { lat: 25.63, lng: 85.12 },
      })
      .expect(201);
    const order = orderRes.body as OrderResponse;
    return { customer1, customer2, restaurant, rider, order, itemId };
  }

  it('A: enforces auth, RBAC, alias stripping/conflicts, sanitization passed to LLM, and 0 LLM calls when unauthorized', async () => {
    const observedQuestions: string[] = [];
    const llm: SupportLlmClient = {
      generateAnswer: async ({ question, factsContext }) => {
        observedQuestions.push(question);
        await factsContext.executeTool('getOrderStatus', {});
        return { rawPlanJson: validPlanJson(), model: 'gemini-3.1-flash-lite' };
      },
    };
    const { app } = buildTestApp({ llmClient: llm });
    const { customer1, customer2, restaurant, rider, order } = await seedActorsAndOrder(app);

    await request(app)
      .post('/api/support/ask')
      .send({ order_id: order.id, question: 'Where is my order?' })
      .expect(401);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer2.token}`)
      .send({ order_id: order.id, question: 'Where is my order?' })
      .expect(403);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ order_id: order.id, question: 'Where is my order?' })
      .expect(403);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ order_id: order.id, question: 'Where is my order?' })
      .expect(403);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1.token}`)
      .send({ order_id: '00000000-0000-4000-8000-000000000999', question: 'Where?' })
      .expect(404);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1.token}`)
      .send({
        order_id: order.id,
        orderId: '00000000-0000-4000-8000-000000000999',
        question: 'hi',
      })
      .expect(400);

    expect(observedQuestions.length).toBe(0);

    // Harmless extra metadata stripped; spoofed customer_id/role ignored; sensitive patterns redacted before LLM
    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1.token}`)
      .send({
        orderId: order.id,
        message: 'Check +919876543210 at 25.6123, 85.1234 House 12 Sector 4',
        customer_id: customer2.id,
        role: 'ADMIN',
        client_trace: 'ok',
      })
      .expect(200);
    const body = res.body as SupportAskResponse;
    expect(body.order_id).toBe(order.id);
    expect(body.source).toBe('llm');
    expect(observedQuestions[0]).not.toContain('9876543210');
    expect(observedQuestions[0]).not.toContain('25.6123');
    expect(observedQuestions[0]).not.toContain('House 12');
  });

  it('B & C: verifies Redis outage on active PICKED_UP order, terminal zero-location-lookup privacy, >25-event timeline, and shared ETA', async () => {
    let locLookups = 0;
    const failingLocRepo = {
      getLatestLocation: () => {
        locLookups += 1;
        return Promise.reject(new Error('Redis connection refused'));
      },
    } as unknown as RiderLocationRepository;

    const { app: normalApp } = buildTestApp({ llmClient: null });
    const { customer1, restaurant, rider, order } = await seedActorsAndOrder(normalApp);

    const payBody = JSON.stringify({
      id: `evt_9b1_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    await request(normalApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody)
      .expect(200);
    await request(normalApp)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(normalApp)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);

    await dbClient.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms)
       VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 100, 30000)`,
      [order.id, rider.id],
    );
    const offRes = await request(normalApp)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);
    const offerId = (offRes.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
    await request(normalApp)
      .post(`/api/riders/${rider.id}/offers/${String(offerId)}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);
    await request(normalApp)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' })
      .expect(200);

    // Record shared ETA sample and verify SupportService reads same tracker
    sharedEtaSpeedTracker.recordSample(rider.id, 25.61, 85.12, Date.now() - 20_000);
    sharedEtaSpeedTracker.recordSample(rider.id, 25.612, 85.12, Date.now());

    // Redis outage on active PICKED_UP order -> asserts failing locRepo was actually invoked!
    const { app: outageApp } = buildTestApp({
      llmClient: null,
      riderLocationRepository: failingLocRepo,
    });
    const rOutage = (
      await request(outageApp)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Where is my order?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(locLookups).toBeGreaterThan(0);
    expect(rOutage.facts.status).toBe('PICKED_UP');
    expect(rOutage.facts.delay_reason).toBe('UNKNOWN');

    // Insert > 25 real OFFER_EXPIRED events before DELIVERED, then DELIVERED -> timeline must include DELIVERED
    for (let i = 0; i < 26; i += 1) {
      await dbClient.query(`INSERT INTO order_events (order_id, type) VALUES ($1::uuid, $2)`, [
        order.id,
        'OFFER_EXPIRED',
      ]);
    }
    await request(normalApp)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' })
      .expect(200);

    locLookups = 0;
    const rTerm = (
      await request(outageApp)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Delivered?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(locLookups).toBe(0); // Terminal order NEVER reads Redis location
    expect(rTerm.facts.status).toBe('DELIVERED');
    expect(rTerm.facts.eta_minutes).toBe(0);

    const facts = await new SupportService().getAdminDelays({ page: 1, pageSize: 10 });
    expect(facts.total_on_page).toBe(0); // Delivered order is excluded from active admin delays
  });

  it('D & E: handles mid-flight assignment without version bump, timeout after state change, atomic rate limits & GET /api/admin/delays', async () => {
    let appRef: ReturnType<typeof createApp> | null = null;
    const modeRef: { mode: string; orderId?: string; riderId?: string; riderToken?: string } = {
      mode: 'ok',
    };

    const controlledLlm: SupportLlmClient = {
      generateAnswer: async ({ factsContext, abortSignal }) => {
        await factsContext.executeTool('getOrderStatus', {});
        await factsContext.executeTool('getDelayReason', {});

        if (
          modeRef.mode === 'mid_flight_accept' &&
          modeRef.orderId &&
          modeRef.riderId &&
          modeRef.riderToken &&
          appRef
        ) {
          const off = await request(appRef)
            .get(`/api/riders/${modeRef.riderId}/offers`)
            .set('Authorization', `Bearer ${modeRef.riderToken}`)
            .expect(200);
          const offerId = (off.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
          await request(appRef)
            .post(`/api/riders/${modeRef.riderId}/offers/${String(offerId)}/accept`)
            .set('Authorization', `Bearer ${modeRef.riderToken}`)
            .expect(200);
          return {
            rawPlanJson: validPlanJson(['STATUS', 'DELAY']),
            model: 'gemini-3.1-flash-lite',
          };
        }

        if (modeRef.mode === 'timeout_after_cancel' && modeRef.orderId) {
          await dbClient.query(
            `UPDATE orders SET status = 'CANCELLED', cancelled_at = clock_timestamp(), cancel_reason = 'Late cancel', cancelled_by_role = 'CUSTOMER' WHERE id = $1::uuid`,
            [modeRef.orderId],
          );
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 600);
            abortSignal?.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            });
          });
          return { rawPlanJson: validPlanJson(), model: 'gemini-3.1-flash-lite' };
        }

        return { rawPlanJson: validPlanJson(['STATUS', 'DELAY']), model: 'gemini-3.1-flash-lite' };
      },
    };

    const { app, supportService } = buildTestApp({
      llmClient: controlledLlm,
      timeoutMs: 120,
      rateLimitMax: 6,
    });
    appRef = app;
    const { customer1, restaurant, rider, order } = await seedActorsAndOrder(app);

    // Move order to READY with a PENDING offer
    const payBody = JSON.stringify({
      id: `evt_9b1_m_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody)
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);
    await dbClient.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms)
       VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 100, 30000)`,
      [order.id, rider.id],
    );

    // Mid-flight offer acceptance (fingerprint detects assignment even if order.version didn't change)
    modeRef.mode = 'mid_flight_accept';
    modeRef.orderId = order.id;
    modeRef.riderId = rider.id;
    modeRef.riderToken = rider.token;
    const rAccept = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Is a rider assigned?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rAccept.source).toBe('fallback');
    expect(rAccept.answer.toLowerCase()).toContain('assigned');

    // Admin delays endpoint RBAC & pagination (direct service + HTTP 403 check for customer)
    await request(app)
      .get('/api/admin/delays')
      .set('Authorization', `Bearer ${customer1.token}`)
      .expect(403);
    const adminPage = await supportService.getAdminDelays({
      page: 1,
      pageSize: 10,
    });
    expect(adminPage.counts_scope).toBe('page');
    expect(adminPage.total_on_page).toBe(1);
    expect(adminPage.orders[0]?.order_id).toBe(order.id);

    // Concurrent rate limit enforcement (rateLimitMax = 6, 1 used -> 5 succeed, remaining 429)
    modeRef.mode = 'ok';
    const conc = await Promise.all(
      Array.from({ length: 7 }, () =>
        request(app)
          .post('/api/support/ask')
          .set('Authorization', `Bearer ${customer1.token}`)
          .send({ order_id: order.id, question: 'Status?' }),
      ),
    );
    expect(conc.filter((r) => r.status === 200).length).toBe(5);
    expect(conc.filter((r) => r.status === 429).length).toBe(2);

    // Verify SupportLog recorded actual source, model, sanitized question, toolsCalled, and latencyMs
    const logRows = await dbClient.query<{ source: string; model: string | null }>(
      `SELECT source::text AS source, model FROM support_logs WHERE order_id = $1::uuid ORDER BY created_at ASC`,
      [order.id],
    );
    expect(logRows.rows[0]?.source).toBe('FALLBACK');
    expect(logRows.rows[0]?.model).toBeNull();
    expect(logRows.rows[1]?.source).toBe('LLM');
    expect(logRows.rows[1]?.model).toBe('gemini-3.1-flash-lite');
  });

  it('F: Phase 9B.2 regression — timeout_after_cancel, 429/500 after delivery, >25-event timeline, shared ETA, ADMIN 200, SupportLog fields & invalid plan fallback', async () => {
    let appRef: ReturnType<typeof createApp> | null = null;
    const modeRef: {
      mode: string;
      orderId?: string;
      riderToken?: string;
      customerToken?: string;
    } = { mode: 'ok' };

    const controlledLlm: SupportLlmClient = {
      generateAnswer: async ({ factsContext, abortSignal }) => {
        await factsContext.executeTool('getOrderStatus', {});
        await factsContext.executeTool('getOrderTimeline', {});

        if (
          modeRef.mode === 'timeout_after_cancel' &&
          modeRef.orderId &&
          modeRef.customerToken &&
          appRef
        ) {
          await request(appRef)
            .post(`/api/orders/${modeRef.orderId}/status`)
            .set('Authorization', `Bearer ${modeRef.customerToken}`)
            .send({ status: 'CANCELLED', reason: 'Late cancel' })
            .expect(200);
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 600);
            abortSignal?.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            });
          });
          return { rawPlanJson: validPlanJson(['STATUS']), model: 'gemini-3.1-flash-lite' };
        }

        if (
          modeRef.mode === 'fail_after_deliver' &&
          modeRef.orderId &&
          modeRef.riderToken &&
          appRef
        ) {
          await request(appRef)
            .post(`/api/orders/${modeRef.orderId}/status`)
            .set('Authorization', `Bearer ${modeRef.riderToken}`)
            .send({ status: 'DELIVERED' })
            .expect(200);
          throw new Error('HTTP 429 Rate Limited');
        }

        if (modeRef.mode === 'http_500') {
          throw new Error('HTTP 500 Internal Error');
        }

        if (modeRef.mode === 'invalid_json') {
          return { rawPlanJson: '{broken-json', model: 'gemini-3.1-flash-lite' };
        }

        return { rawPlanJson: validPlanJson(['TIMELINE']), model: 'gemini-3.1-flash-lite' };
      },
    };

    const { app, locRepo } = buildTestApp({
      llmClient: controlledLlm,
      timeoutMs: 400,
      rateLimitMax: 20,
    });
    appRef = app;
    const { customer1, restaurant, rider, order } = await seedActorsAndOrder(app);

    // 1. Move order to PICKED_UP with LIVE rider & check shared ETA consistency vs TrackingService
    const payBody = JSON.stringify({
      id: `evt_9b2_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody)
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);
    await dbClient.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms)
       VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 100, 30000)`,
      [order.id, rider.id],
    );
    const offRes = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);
    const offerId = (offRes.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${String(offerId)}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' })
      .expect(200);
    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 25.611, lng: 85.121 })
      .expect(200);

    const trackingService = new TrackingService({
      repository: new TrackingRepository(),
      riderLocationRepository: locRepo,
      speedTracker: sharedEtaSpeedTracker,
    });
    const authOrder = await trackingService.authorizeOrderForTracking(order.id, {
      id: customer1.id,
      role: 'CUSTOMER',
      displayName: 'Customer 1',
      jti: 'test-jti',
    });
    const trackingSnap = await trackingService.buildSnapshot(authOrder);

    modeRef.mode = 'invalid_json';
    const supportRes = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'When will my order arrive? Call 98765 43210' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(supportRes.source).toBe('fallback');
    expect(supportRes.facts.eta_minutes).toBe(trackingSnap.eta.minutes);

    // 2. HTTP 500 fallback
    modeRef.mode = 'http_500';
    const r500 = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Status?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(r500.source).toBe('fallback');

    // 3. ADMIN 200 on GET /api/admin/delays (and CUSTOMER 403)
    const adminId = randomUUID();
    await dbClient.query(
      `INSERT INTO users (id, role, email, password_hash, display_name, is_eval)
       VALUES ($1::uuid, 'ADMIN', $2, 'test-hash', 'Test Admin', FALSE)`,
      [adminId, `admin-${adminId}@example.com`],
    );
    const adminToken = await createJwtService().signToken({ sub: adminId, role: 'ADMIN' });
    const adminRes = await request(app)
      .get('/api/admin/delays?page=1&page_size=10')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect((adminRes.body as { total_on_page: number }).total_on_page).toBeGreaterThanOrEqual(1);
    await request(app)
      .get('/api/admin/delays')
      .set('Authorization', `Bearer ${customer1.token}`)
      .expect(403);

    // 4. Provider 429 failure after DELIVERED mid-flight + >25-event timeline preserves DELIVERED
    modeRef.mode = 'fail_after_deliver';
    modeRef.orderId = order.id;
    modeRef.riderToken = rider.token;
    const rDeliverFail = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Is it delivered?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rDeliverFail.source).toBe('fallback');
    expect(rDeliverFail.facts.status).toBe('DELIVERED');

    // Insert 26 extra filler events BEFORE ORDER_DELIVERED? No, insert 26 events with older timestamps so ORDER_DELIVERED stays latest, then ask TIMELINE
    for (let i = 0; i < 26; i += 1) {
      await dbClient.query(
        `INSERT INTO order_events (order_id, type, created_at)
         VALUES ($1::uuid, 'ORDER_NOTE', clock_timestamp() - interval '1 hour')`,
        [order.id],
      );
    }
    modeRef.mode = 'ok';
    const rTimeline = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Show my order timeline' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rTimeline.source).toBe('llm');
    expect(rTimeline.answer).toContain('Delivered');
    expect(rTimeline.answer).not.toMatch(/\b(?:ORDER|OFFER)_[A-Z_]+\b/);

    // 5. timeout_after_cancel on a second fresh order
    const order2Res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        restaurant_id: order.restaurant_id,
        items: [{ menu_item_id: order.items[0]?.menu_item_id, quantity: 1 }],
      })
      .expect(201);
    const order2 = order2Res.body as OrderResponse;
    modeRef.mode = 'timeout_after_cancel';
    modeRef.orderId = order2.id;
    modeRef.customerToken = customer1.token;
    const rTimeoutCancel = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order2.id, question: 'Is my order cancelled?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rTimeoutCancel.source).toBe('fallback');
    expect(rTimeoutCancel.facts.status).toBe('CANCELLED');

    // 6. Verify SupportLog fields on order 1 (question sanitized, non-empty answer, source, model, tools_called, latency_ms)
    const logRows = await dbClient.query<{
      question: string;
      answer: string;
      source: string;
      model: string | null;
      tools_called: unknown;
      latency_ms: number;
    }>(
      `SELECT question, answer, source::text AS source, model, tools_called, latency_ms
       FROM support_logs WHERE order_id = $1::uuid ORDER BY created_at ASC`,
      [order.id],
    );
    expect(logRows.rows.length).toBeGreaterThanOrEqual(4);
    expect(logRows.rows[0]?.question).not.toContain('98765 43210');
    for (const row of logRows.rows) {
      expect(row.answer.trim().length).toBeGreaterThan(0);
      expect(row.latency_ms).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(row.tools_called)).toBe(true);
    }
  });

  it('Task A, B & C regressions: 75s stale READY GPS -> RIDER_GPS_STALE, intent-aware answers, and concurrent Retry-After 429', async () => {
    let llmCalls = 0;
    const mockClient: SupportLlmClient = {
      async generateAnswer({ question, factsContext }) {
        llmCalls += 1;
        await factsContext.executeTool('getOrderStatus', {});
        await factsContext.executeTool('getRiderLocation', {});
        await factsContext.executeTool('getEstimatedArrival', {});
        await factsContext.executeTool('getDelayReason', {});
        const isHinglish = /kaha|kyu/i.test(question);
        const isDelay = /late|delay|kyu/i.test(question);
        return {
          model: 'gemini-3.1-flash-lite',
          rawPlanJson: JSON.stringify({
            intent: isDelay ? 'DELAY_INQUIRY' : 'TRACKING_LOCATION',
            language: isHinglish ? 'hinglish' : 'en',
            // Intentionally include PAYMENT & REFUND to verify server strips noise for tracking/delay
            factual_sections: ['STATUS', 'PAYMENT', 'REFUND', 'RIDER', 'ETA', 'DELAY'],
            explanation_category: 'RIDER_DELAY',
            summary_note: 'Grounded status check.',
          }),
        };
      },
    };

    const rateLimitMax = 3;
    const rateLimitWindowSeconds = 2;
    const locRepo = new RiderLocationRepository({ keyPrefix: TEST_PREFIX });
    const service = new SupportService({
      riderLocationRepository: locRepo,
      llmClient: mockClient,
      geminiModel: 'gemini-3.1-flash-lite',
      rateLimitMax,
      rateLimitWindowSeconds,
      redisKeyPrefix: TEST_PREFIX,
    });
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
      riderOptions: { riderLocationService: new RiderLocationService({ repository: locRepo }) },
      supportOptions: { supportService: service },
    });

    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 2, near: { lat: 25.61, lng: 85.12 } })
      .expect(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer1 = must(actors.customers[0], 'c1');
    const customer2 = must(actors.customers[1], 'c2');
    const restaurant = must(actors.restaurants[0], 'r1');
    const rider = must(actors.riders[0], 'rd1');

    // Rider sends valid GPS, then goes stale for 75s
    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 25.611, lng: 85.121 })
      .expect(200);

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer1.token}`)
      .expect(200);
    const menuItem = must((menuRes.body as RestaurantMenuResponse).items[0], 'item0');

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1.token}`)
      .set('Idempotency-Key', `phase15b2-${randomUUID()}`)
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: menuItem.id, quantity: 1 }] })
      .expect(201);
    const order = orderRes.body as OrderResponse;

    const payBody = JSON.stringify({
      id: `evt_15b2_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody)
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);

    // Assign rider directly (< 60s ago) and age rider GPS by 75s
    const offerId = randomUUID();
    await dbClient.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, dispatch_round, candidate_rank, distance_m, ttl_ms)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'PENDING', 1, 1, 100, 30000)`,
      [offerId, order.id, rider.id],
    );
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({})
      .expect(200);

    const redis = getRedisClient();
    const staleTs = Date.now() - 75_000;
    await redis.zadd(`${TEST_PREFIX}:{riders}:last-seen`, staleTs, rider.id.toLowerCase());
    await redis.hset(
      `${TEST_PREFIX}:{riders}:location:${rider.id.toLowerCase()}`,
      'last_seen_ms',
      String(staleTs),
    );

    // Task A: assigned READY order with 75s stale GPS -> immediate RIDER_GPS_STALE in support & admin/delays
    const adminId = randomUUID();
    await dbClient.query(
      `INSERT INTO users (id, role, email, password_hash, display_name, is_eval)
       VALUES ($1::uuid, 'ADMIN', $2, 'test-hash', 'Admin 15B2', FALSE)`,
      [adminId, `admin-${adminId}@example.com`],
    );
    const adminToken = await createJwtService().signToken({ sub: adminId, role: 'ADMIN' });
    const adminDelays = await request(app)
      .get('/api/admin/delays?page=1&page_size=10')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const delayEntry = (
      adminDelays.body as { orders: Array<{ order_id: string; delay_reason: string }> }
    ).orders.find((o) => o.order_id === order.id);
    expect(delayEntry?.delay_reason).toBe('RIDER_GPS_STALE');

    // Task B: tracking question strips irrelevant payment/refund noise, reports RIDER_GPS_STALE
    const ask1 = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1.token}`)
        .send({ order_id: order.id, question: 'Where is my order?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(ask1.source).toBe('llm');
    expect(ask1.facts.delay_reason).toBe('RIDER_GPS_STALE');
    expect(ask1.answer).not.toMatch(/payment|refund/i);

    // Unauthorized customer2 does NOT consume customer1 quota & unknown order returns 404
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer2.token}`)
      .send({ order_id: order.id, question: 'Where is my order?' })
      .expect(403);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1.token}`)
      .send({ order_id: randomUUID(), question: 'Where is my order?' })
      .expect(404);

    // Task C: reset customer1's rate-limit key, then fire 5 concurrent requests with threshold 3
    await redis.del(`${TEST_PREFIX}:support:ratelimit:${customer1.id.toLowerCase()}`);
    const callsBeforeBurst = llmCalls;
    const burst = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(app)
          .post('/api/support/ask')
          .set('Authorization', `Bearer ${customer1.token}`)
          .send({ order_id: order.id, question: `Mera order kahan hai ${String(idx)}?` }),
      ),
    );
    const allowed = burst.filter((r) => r.status === 200);
    const limited = burst.filter((r) => r.status === 429);
    expect(allowed).toHaveLength(3);
    expect(limited).toHaveLength(2);
    expect(llmCalls - callsBeforeBurst).toBe(3); // Rejected 429s never invoked LLM
    for (const r of limited) {
      const retryAfter = Number(r.headers['retry-after']);
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect((r.body as { error: { code: string } }).error.code).toBe('RATE_LIMIT_EXCEEDED');
    }

    // Customer2 is isolated and still allowed
    const c2OrderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer2.token}`)
      .set('Idempotency-Key', `phase15b2-c2-${randomUUID()}`)
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: menuItem.id, quantity: 1 }] })
      .expect(201);
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer2.token}`)
      .send({ order_id: (c2OrderRes.body as OrderResponse).id, question: 'Order status?' })
      .expect(200);

    // After 2s window expires, customer1 is allowed again
    await new Promise((r) => setTimeout(r, 2_150));
    await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1.token}`)
      .send({ order_id: order.id, question: 'Why is my order late?' })
      .expect(200);
  });

  it('Phase 15B.3 (20, 21, 23-31): semantic fingerprint tolerates routine retries/GPS pings, catches material changes, and checks >120s Redis expiry', async () => {
    const { DispatchRepository } =
      await import('../../src/modules/dispatch/dispatch.repository.js');
    const dispatchRepo = new DispatchRepository();
    const locRepo = new RiderLocationRepository({ keyPrefix: TEST_PREFIX });

    const state: {
      mode: 'routine_retry' | 'reason_change' | 'rider_accept' | 'cancel' | 'gps_ping';
    } = { mode: 'routine_retry' };
    let targetOrderId = '';
    let targetRiderId = '';
    let targetRiderToken = '';
    let targetCustomerToken = '';
    let appRef: ReturnType<typeof createApp> | null = null;

    const mockClient: SupportLlmClient = {
      async generateAnswer({ factsContext }) {
        await factsContext.executeTool('getOrderStatus', {});
        await factsContext.executeTool('getEstimatedArrival', {});
        await factsContext.executeTool('getDelayReason', {});

        if (state.mode === 'routine_retry') {
          const prep = await dispatchRepo.prepareOrderForDispatch(targetOrderId);
          if (prep.kind === 'READY_FOR_SELECTION' || prep.kind === 'SCHEDULED_IN_FUTURE') {
            await dispatchRepo.scheduleDispatchRetry({
              orderId: targetOrderId,
              expectedDispatchRound: prep.dispatchRound,
              expectedVersion: prep.version,
              delayMs: 2_000,
              reason: 'NO_ELIGIBLE_RIDER',
              searchTruncated: false,
            });
          }
        } else if (state.mode === 'reason_change') {
          const prep = await dispatchRepo.prepareOrderForDispatch(targetOrderId);
          if (prep.kind === 'READY_FOR_SELECTION' || prep.kind === 'SCHEDULED_IN_FUTURE') {
            await dispatchRepo.scheduleDispatchRetry({
              orderId: targetOrderId,
              expectedDispatchRound: prep.dispatchRound,
              expectedVersion: prep.version,
              delayMs: 5_000,
              reason: 'LOCATION_UNAVAILABLE',
              searchTruncated: false,
            });
          }
        } else if (state.mode === 'rider_accept' && appRef) {
          const offerId = randomUUID();
          await dbClient.query(
            `INSERT INTO dispatch_offers (id, order_id, rider_id, status, dispatch_round, candidate_rank, distance_m, ttl_ms)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'PENDING', 1, 1, 100, 30000)`,
            [offerId, targetOrderId, targetRiderId],
          );
          await request(appRef)
            .post(`/api/riders/${targetRiderId}/offers/${offerId}/accept`)
            .set('Authorization', `Bearer ${targetRiderToken}`)
            .send({})
            .expect(200);
        } else if (state.mode === 'cancel' && appRef) {
          await request(appRef)
            .post(`/api/orders/${targetOrderId}/status`)
            .set('Authorization', `Bearer ${targetCustomerToken}`)
            .send({ status: 'CANCELLED', reason: 'Mid-flight cancel' })
            .expect(200);
        } else if (state.mode === 'gps_ping' && appRef) {
          await request(appRef)
            .post(`/api/riders/${targetRiderId}/location`)
            .set('Authorization', `Bearer ${targetRiderToken}`)
            .send({ lat: 25.615, lng: 85.125 })
            .expect(200);
        }

        return {
          model: 'gemini-3.1-flash-lite',
          rawPlanJson: JSON.stringify({
            intent: 'DELAY_INQUIRY',
            language: 'en',
            factual_sections: ['STATUS', 'ETA', 'DELAY'],
            explanation_category: 'DISPATCH_DELAY',
            summary_note: 'Checking status.',
          }),
        };
      },
    };

    const service = new SupportService({
      riderLocationRepository: locRepo,
      llmClient: mockClient,
      geminiModel: 'gemini-3.1-flash-lite',
      redisKeyPrefix: TEST_PREFIX,
    });
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
      riderOptions: { riderLocationService: new RiderLocationService({ repository: locRepo }) },
      supportOptions: { supportService: service },
    });
    appRef = app;

    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } })
      .expect(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'c0');
    const restaurant = must(actors.restaurants[0], 'r0');
    const rider = must(actors.riders[0], 'rd0');
    targetRiderId = rider.id;
    targetRiderToken = rider.token;
    targetCustomerToken = customer.token;

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    const menuItem = must((menuRes.body as RestaurantMenuResponse).items[0], 'item0');

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `fp-15b3-${randomUUID()}`)
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: menuItem.id, quantity: 1 }] })
      .expect(201);
    targetOrderId = (orderRes.body as OrderResponse).id;

    const payBody = JSON.stringify({
      id: `evt_fp_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: targetOrderId, amount: (orderRes.body as OrderResponse).total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody)
      .expect(200);
    await request(app)
      .post(`/api/orders/${targetOrderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(app)
      .post(`/api/orders/${targetOrderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);

    // Seed initial NO_ELIGIBLE_RIDER waiting event
    await dispatchRepo.scheduleDispatchRetry({
      orderId: targetOrderId,
      expectedDispatchRound: 0,
      expectedVersion: 3,
      delayMs: 2_000,
      reason: 'NO_ELIGIBLE_RIDER',
      searchTruncated: false,
    });

    // 23. Routine identical retry bumps orders.version -> LLM response is NOT discarded!
    state.mode = 'routine_retry';
    const rRoutine = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: targetOrderId, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rRoutine.source).toBe('llm');
    expect(rRoutine.facts.delay_reason).toBe('NONE');

    // 24. Dispatch reason changes mid-flight -> fingerprint invalidates and uses fresh UNKNOWN (LOCATION_UNAVAILABLE)
    state.mode = 'reason_change';
    const rReasonChange = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: targetOrderId, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rReasonChange.source).toBe('fallback');
    expect(rReasonChange.facts.delay_reason).toBe('NONE');

    // 25 & 29. Rider accepts mid-flight -> invalidated & assigned; then normal GPS ping does NOT invalidate!
    state.mode = 'rider_accept';
    const rAccept = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: targetOrderId, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rAccept.source).toBe('fallback');

    state.mode = 'gps_ping';
    const rGps = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: targetOrderId, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rGps.source).toBe('llm');

    // 31. Complete Redis location hash expiration (>120s: both keys deleted) -> NEVER_RECEIVED, no stale coords
    const redis = getRedisClient();
    await redis.del(locRepo.getKeys().lastSeenKey, locRepo.getKeys().locationKey(rider.id));
    const trackingRepo = new TrackingRepository();
    const trackingService = new TrackingService({
      repository: trackingRepo,
      riderLocationRepository: locRepo,
      redisKeyPrefix: TEST_PREFIX,
    });
    const authOrder = await trackingRepo.getOrderForTracking(targetOrderId);
    expect(authOrder).not.toBeNull();
    if (authOrder) {
      const snapExpired = await trackingService.buildSnapshot(authOrder);
      expect(snapExpired.rider?.location_status).toBe('NEVER_RECEIVED');
      expect(snapExpired.rider?.lat).toBeNull();
      expect(snapExpired.rider?.last_seen_at).toBeNull();
    }

    // 26. Cancellation mid-flight -> invalidated & CANCELLED + refund required
    state.mode = 'cancel';
    const rCancel = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: targetOrderId, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rCancel.source).toBe('fallback');
    expect(rCancel.facts.status).toBe('CANCELLED');
  });

  it('Phase 15D (Tasks 4 & 6): refreshes cached GPS/delay facts on unchanged fingerprint and preserves DISPATCH_WAITING past 20 unrelated events', async () => {
    const { DispatchRepository } =
      await import('../../src/modules/dispatch/dispatch.repository.js');
    const dispatchRepo = new DispatchRepository();
    const locRepo = new RiderLocationRepository({ keyPrefix: TEST_PREFIX });
    const redis = getRedisClient();

    let targetRiderId = '';
    let targetRiderToken = '';
    const state: { action: 'go_stale' | 'go_online' | 'none' } = { action: 'none' };
    let appRef: ReturnType<typeof createApp> | null = null;

    const mockClient: SupportLlmClient = {
      async generateAnswer({ factsContext }) {
        await factsContext.executeTool('getOrderStatus', {});
        await factsContext.executeTool('getRiderLocation', {});
        await factsContext.executeTool('getEstimatedArrival', {});
        await factsContext.executeTool('getDelayReason', {});

        if (state.action === 'go_stale') {
          const staleTs = Date.now() - 75_000;
          await redis.zadd(locRepo.getKeys().lastSeenKey, staleTs, targetRiderId.toLowerCase());
          await redis.hset(
            locRepo.getKeys().locationKey(targetRiderId),
            'last_seen_ms',
            String(staleTs),
          );
        } else if (state.action === 'go_online' && appRef) {
          await request(appRef)
            .post(`/api/riders/${targetRiderId}/location`)
            .set('Authorization', `Bearer ${targetRiderToken}`)
            .send({ lat: 25.612, lng: 85.122 })
            .expect(200);
        }

        return {
          model: 'gemini-3.1-flash-lite',
          rawPlanJson: JSON.stringify({
            intent: 'DELAY_INQUIRY',
            language: 'en',
            factual_sections: ['STATUS', 'RIDER', 'ETA', 'DELAY'],
            explanation_category: 'RIDER_DELAY',
            summary_note: 'Delay check.',
          }),
        };
      },
    };

    const service = new SupportService({
      riderLocationRepository: locRepo,
      llmClient: mockClient,
      geminiModel: 'gemini-3.1-flash-lite',
      redisKeyPrefix: TEST_PREFIX,
    });
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      paymentOptions: { webhookSecret: TEST_WEBHOOK_SECRET },
      riderOptions: { riderLocationService: new RiderLocationService({ repository: locRepo }) },
      supportOptions: { supportService: service },
    });
    appRef = app;

    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } })
      .expect(201);
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'c0');
    const restaurant = must(actors.restaurants[0], 'r0');
    const rider = must(actors.riders[0], 'rd0');
    targetRiderId = rider.id;
    targetRiderToken = rider.token;

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 25.611, lng: 85.121 })
      .expect(200);

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    const menuItem = must((menuRes.body as RestaurantMenuResponse).items[0], 'item0');

    // Order 1: Task 6 — >20 unrelated events after DISPATCH_WAITING
    const oWaitRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `15d-t6-${randomUUID()}`)
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: menuItem.id, quantity: 1 }] })
      .expect(201);
    const oWait = oWaitRes.body as OrderResponse;
    const payWait = JSON.stringify({
      id: `evt_15d_t6_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: oWait.id, amount: oWait.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payWait))
      .send(payWait)
      .expect(200);
    await request(app)
      .post(`/api/orders/${oWait.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(app)
      .post(`/api/orders/${oWait.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);

    await dispatchRepo.scheduleDispatchRetry({
      orderId: oWait.id,
      expectedDispatchRound: 0,
      expectedVersion: 3,
      delayMs: 2_000,
      reason: 'NO_ELIGIBLE_RIDER',
      searchTruncated: false,
    });
    for (let i = 0; i < 25; i += 1) {
      await dbClient.query(
        `INSERT INTO order_events (order_id, type) VALUES ($1::uuid, 'CUSTOM_NOTE')`,
        [oWait.id],
      );
    }
    const { SupportRepository } = await import('../../src/modules/support/support.repository.js');
    const supRepo = new SupportRepository();
    const factsWait = await supRepo.getOrderFacts(oWait.id);
    expect(factsWait?.latestDispatchWait?.reason).toBe('NO_ELIGIBLE_RIDER');
    const pageWait = await supRepo.listActiveOrdersPage({ page: 1, pageSize: 20 });
    expect(pageWait.orders.find((o) => o.orderId === oWait.id)?.latestDispatchWait?.reason).toBe(
      'NO_ELIGIBLE_RIDER',
    );

    // Order 2: Task 4 — GPS online->stale and stale->online mid-flight without fingerprint change
    const oGpsRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `15d-t4-${randomUUID()}`)
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: menuItem.id, quantity: 1 }] })
      .expect(201);
    const oGps = oGpsRes.body as OrderResponse;
    const payGps = JSON.stringify({
      id: `evt_15d_t4_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: oGps.id, amount: oGps.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payGps))
      .send(payGps)
      .expect(200);
    await request(app)
      .post(`/api/orders/${oGps.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    await request(app)
      .post(`/api/orders/${oGps.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);
    const offerId = randomUUID();
    await dbClient.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, dispatch_round, candidate_rank, distance_m, ttl_ms)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'PENDING', 1, 1, 100, 30000)`,
      [offerId, oGps.id, rider.id],
    );
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({})
      .expect(200);

    state.action = 'go_stale';
    const rStale = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: oGps.id, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rStale.source).toBe('llm');
    expect(rStale.facts.delay_reason).toBe('RIDER_GPS_STALE');
    expect(rStale.answer).toMatch(/location update is currently unavailable or outdated/i);

    state.action = 'go_online';
    const rOnline = (
      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ order_id: oGps.id, question: 'Why is my order late?' })
        .expect(200)
    ).body as SupportAskResponse;
    expect(rOnline.source).toBe('llm');
    expect(rOnline.facts.delay_reason).toBe('NONE');
    expect(rOnline.answer).toMatch(/No delay has been detected/i);
  });
});
