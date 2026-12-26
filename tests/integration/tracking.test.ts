import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient, getRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import { createJwtService } from '../../src/modules/auth/jwt.service.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import { RiderOfferService } from '../../src/modules/riders/rider-offer.service.js';
import { TrackingPublisher } from '../../src/modules/tracking/tracking.publisher.js';
import { TrackingRegistry } from '../../src/modules/tracking/tracking.registry.js';
import { TrackingService } from '../../src/modules/tracking/tracking.service.js';
import { TrackingSubscriber } from '../../src/modules/tracking/tracking.subscriber.js';
import type { TrackingSnapshotPayload } from '../../src/modules/tracking/tracking.types.js';
import { OrderService } from '../../src/modules/orders/order.service.js';
import { PaymentService } from '../../src/modules/payments/payment.service.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import { removeIsolatedRedisNamespaceKeys } from '../database/helpers/test-redis.js';

const TEST_WEBHOOK_SECRET = 'test_only_payment_webhook_secret_not_eval';

interface ParsedSseEvent {
  id: string | undefined;
  event: string;
  data: Record<string, unknown>;
}

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', TEST_WEBHOOK_SECRET)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

class SseTestClient {
  public readonly events: ParsedSseEvent[] = [];
  public readonly comments: string[] = [];
  public readonly retryValues: number[] = [];
  public statusCode = 0;
  public headers: http.IncomingHttpHeaders = {};
  public ended = false;

  private req: http.ClientRequest | null = null;
  private res: http.IncomingMessage | null = null;
  private buffer = '';
  private waiters: Array<() => void> = [];

  public async connect(
    url: string,
    token: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<void> {
    const parsed = new URL(url);
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
            ...extraHeaders,
          },
        },
        (res) => {
          this.statusCode = res.statusCode ?? 0;
          this.headers = res.headers;
          this.res = res;

          res.on('data', (chunk: Buffer) => {
            this.buffer += chunk.toString('utf8');
            this.drainBuffer();
          });
          res.on('end', () => {
            this.ended = true;
            this.notifyWaiters();
          });
          res.on('close', () => {
            this.ended = true;
            this.notifyWaiters();
          });
          resolve();
        },
      );
      req.on('error', reject);
      req.end();
      this.req = req;
    });
  }

  public async waitForEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs = 5_000,
  ): Promise<ParsedSseEvent> {
    const existing = this.events.find(predicate);
    if (existing) return existing;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            resolve();
          },
          Math.min(remaining, 100),
        );
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const match = this.events.find(predicate);
      if (match) return match;
    }
    throw new Error(
      `Timed out waiting for SSE event. Received=${JSON.stringify(this.events.map((e) => e.event))}`,
    );
  }

  private isEnded(): boolean {
    return this.ended;
  }

  public async waitForEnd(timeoutMs = 5_000): Promise<void> {
    if (this.isEnded()) return;
    const deadline = Date.now() + timeoutMs;
    while (!this.isEnded() && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (!this.isEnded()) {
      throw new Error('Timed out waiting for SSE stream to end');
    }
  }

  public async waitForComment(timeoutMs = 3_000): Promise<string> {
    if (this.comments.length > 0) {
      return this.comments[0] ?? '';
    }
    const deadline = Date.now() + timeoutMs;
    while (this.comments.length === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (this.comments.length === 0) {
      throw new Error('Timed out waiting for SSE heartbeat comment');
    }
    return this.comments[0] ?? '';
  }

  public close(): void {
    this.req?.destroy();
    this.res?.destroy();
    this.ended = true;
  }

  private notifyWaiters(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w();
  }

  private drainBuffer(): void {
    let idx = this.buffer.indexOf('\n\n');
    while (idx !== -1) {
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.parseFrame(frame);
      idx = this.buffer.indexOf('\n\n');
    }
    this.notifyWaiters();
  }

  private parseFrame(frame: string): void {
    const lines = frame.split(/\r?\n/);
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith(':')) {
        this.comments.push(line.slice(1).trim());
      } else if (line.startsWith('retry:')) {
        const val = Number(line.slice(6).trim());
        if (Number.isFinite(val)) this.retryValues.push(val);
      } else if (line.startsWith('id:')) {
        id = line.slice(3).trim();
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length > 0) {
      const rawData = dataLines.join('\n');
      const parsed = JSON.parse(rawData) as Record<string, unknown>;
      this.events.push({ id, event, data: parsed });
    }
  }
}

describe('Phase 8 Real-Time Order Tracking SSE (tomato_live_test)', () => {
  let dbClient: Client;
  const testPrefix = `tl-test-track-${String(Date.now())}`;

  beforeAll(async () => {
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
  });

  afterAll(async () => {
    const redis = getRedisClient();
    await removeIsolatedRedisNamespaceKeys(redis, testPrefix).catch(() => undefined);
    await closeRedisClient();
    await dbClient.end();
    await closePrismaClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  function buildIsolatedStack(options?: {
    heartbeatIntervalMs?: number;
    sweepIntervalMs?: number;
  }) {
    const publisher = new TrackingPublisher({ prefix: testPrefix });
    const subscriber = new TrackingSubscriber();
    const registry = new TrackingRegistry({
      heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 15_000,
      sweepIntervalMs: options?.sweepIntervalMs ?? 5_000,
    });
    const locRepo = new RiderLocationRepository({ keyPrefix: testPrefix });
    const trackingService = new TrackingService({
      riderLocationRepository: locRepo,
      subscriber,
      registry,
      redisKeyPrefix: testPrefix,
    });
    const orderService = new OrderService({ trackingPublisher: publisher });
    const paymentService = new PaymentService({ trackingPublisher: publisher });
    const riderOfferService = new RiderOfferService({ trackingPublisher: publisher });
    const riderLocationService = new RiderLocationService({
      repository: locRepo,
      trackingPublisher: publisher,
    });

    const app = createApp({
      evalOptions: { enableEvalActors: true },
      orderOptions: { orderService, trackingService },
      paymentOptions: { paymentService, webhookSecret: TEST_WEBHOOK_SECRET },
      riderOptions: {
        riderLocationService,
        riderOfferService,
      },
    });

    return { app, trackingService, publisher, locRepo };
  }

  async function startHttpServer(app: ReturnType<typeof createApp>) {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    return {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  async function seedActorsAndOrder(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 2, near: { lat: 25.61, lng: 85.12 } });
    const actors = evalRes.body as EvalActorsResponse;
    const customer1 = must(actors.customers[0], 'customer1');
    const customer2 = must(actors.customers[1], 'customer2');
    const restaurant = must(actors.restaurants[0], 'restaurant');
    const rider1 = must(actors.riders[0], 'rider1');
    const rider2 = must(actors.riders[1], 'rider2');

    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer1.token}`);
    const item = must((menuRes.body as RestaurantMenuResponse).items[0], 'item0');

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1.token}`)
      .set('Idempotency-Key', `track-${String(Date.now())}-${String(Math.random())}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: item.id, quantity: 1 }],
        delivery_location: { lat: 25.63, lng: 85.12 },
      });
    const order = orderRes.body as OrderResponse;

    return { customer1, customer2, restaurant, rider1, rider2, item, order };
  }

  it('T1-T12: enforces auth/RBAC, UUID validation, 404, initial snapshot, unassigned rider: null, and PENDING privacy', async () => {
    const { app, trackingService } = buildIsolatedStack();
    const { customer1, customer2, restaurant, rider1, order } = await seedActorsAndOrder(app);
    const srv = await startHttpServer(app);

    try {
      // T2, T3, T4, T5, T6, T8, T9
      const missingJwt = await request(app).get(`/api/orders/${order.id}/track`);
      expect(missingJwt.status).toBe(401);

      const invalidJwt = await request(app)
        .get(`/api/orders/${order.id}/track`)
        .set('Authorization', 'Bearer invalid.jwt.token');
      expect(invalidJwt.status).toBe(401);

      const invalidUuid = await request(app)
        .get('/api/orders/not-a-uuid/track')
        .set('Authorization', `Bearer ${customer1.token}`);
      expect(invalidUuid.status).toBe(400);

      const missingOrder = await request(app)
        .get('/api/orders/00000000-0000-4000-8000-000000000099/track')
        .set('Authorization', `Bearer ${customer1.token}`);
      expect(missingOrder.status).toBe(404);

      const otherCust = await request(app)
        .get(`/api/orders/${order.id}/track`)
        .set('Authorization', `Bearer ${customer2.token}`);
      expect(otherCust.status).toBe(403);

      const riderDenied = await request(app)
        .get(`/api/orders/${order.id}/track`)
        .set('Authorization', `Bearer ${rider1.token}`);
      expect(riderDenied.status).toBe(403);

      const restDenied = await request(app)
        .get(`/api/orders/${order.id}/track`)
        .set('Authorization', `Bearer ${restaurant.token}`);
      expect(restDenied.status).toBe(403);

      // T1, T10, T11: Owner CUSTOMER connects on PLACED order -> rider: null, UNAVAILABLE ETA
      const ssePlaced = new SseTestClient();
      await ssePlaced.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      expect(ssePlaced.statusCode).toBe(200);
      expect(ssePlaced.headers['content-type']).toContain('text/event-stream');
      expect(ssePlaced.headers['cache-control']).toBe('no-cache, no-transform');
      const placedSnap = (await ssePlaced.waitForEvent((e) => e.event === 'snapshot'))
        .data as unknown as TrackingSnapshotPayload;
      expect(placedSnap.order_id).toBe(order.id);
      expect(placedSnap.status).toBe('PLACED');
      expect(placedSnap.rider).toBeNull();
      expect(placedSnap.eta.confidence).toBe('UNAVAILABLE');
      expect(ssePlaced.retryValues).toContain(3000);
      ssePlaced.close();

      // Transition order to READY and insert a PENDING offer to verify T12 (PENDING candidate privacy)
      const payBody = JSON.stringify({
        id: `evt_t12_${order.id}`,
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
         VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 200, 30000)`,
        [order.id, rider1.id],
      );

      // T12: Customer connects on READY order with PENDING offer -> rider remains null (no candidate leak)
      const sse = new SseTestClient();
      await sse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      const snap = await sse.waitForEvent((e) => e.event === 'snapshot');
      const payload = snap.data as unknown as TrackingSnapshotPayload;
      expect(payload.status).toBe('READY');
      expect(payload.dispatch_state).toBe('WAITING_FOR_RIDER');
      expect(payload.rider).toBeNull();
      expect(payload.eta.confidence).toBe('LOW');
      sse.close();

      // T7: ADMIN access allowed (must exist in PostgreSQL users table)
      const adminId = '00000000-0000-4000-8000-000000000777';
      await dbClient.query(
        `INSERT INTO users (id, role, display_name, is_eval) VALUES ($1::uuid, 'ADMIN', 'Test Admin', true)`,
        [adminId],
      );
      const jwtService = createJwtService();
      const adminToken = await jwtService.signToken({ sub: adminId, role: 'ADMIN' });
      const adminSse = new SseTestClient();
      await adminSse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, adminToken);
      expect(adminSse.statusCode).toBe(200);
      await adminSse.waitForEvent((e) => e.event === 'snapshot');
      adminSse.close();
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });

  it('T13-T18, T24-T25, T31: streams assignment, live GPS/ETA updates, pickup, delivery, terminal close, and reconnects', async () => {
    const { app, trackingService } = buildIsolatedStack();
    const { customer1, restaurant, rider1, order } = await seedActorsAndOrder(app);
    const srv = await startHttpServer(app);

    try {
      const sse = new SseTestClient();
      await sse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      await sse.waitForEvent((e) => e.event === 'snapshot');

      // Payment webhook -> ACCEPTED -> READY
      const payBody = JSON.stringify({
        id: `evt_track_${order.id}`,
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

      await sse.waitForEvent((e) => e.event === 'status' && e.data['status'] === 'ACCEPTED');

      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' })
        .expect(200);

      await sse.waitForEvent((e) => e.event === 'status' && e.data['status'] === 'READY');

      // Create PENDING offer & accept via HTTP -> T13 assigned without reconnect
      const offerIns = await dbClient.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms)
         VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 150, 30000)
         RETURNING id`,
        [order.id, rider1.id],
      );
      const offerId = must(offerIns.rows[0], 'offer0').id;

      await request(app)
        .post(`/api/riders/${rider1.id}/offers/${offerId}/accept`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .expect(200);

      const assignedEv = await sse.waitForEvent((e) => e.event === 'assigned');
      expect((assignedEv.data['rider'] as { id: string }).id).toBe(rider1.id);

      // T14, T15: Live rider GPS updates -> location + eta events
      await request(app)
        .post(`/api/riders/${rider1.id}/location`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ lat: 25.611, lng: 85.12 })
        .expect(200);

      const locEv = await sse.waitForEvent((e) => e.event === 'location');
      expect((locEv.data['rider'] as { lat: number }).lat).toBe(25.611);

      // T24, T25: Disconnect and reconnect with Last-Event-ID
      const lastId = locEv.id ?? '';
      sse.close();

      await request(app)
        .post(`/api/riders/${rider1.id}/location`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ lat: 25.618, lng: 85.12 })
        .expect(200);

      const sse2 = new SseTestClient();
      await sse2.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token, {
        'Last-Event-ID': lastId,
      });
      const reconSnap = await sse2.waitForEvent((e) => e.event === 'snapshot');
      expect((reconSnap.data['rider'] as { lat: number }).lat).toBe(25.618);

      // T16: PICKED_UP -> DELIVERED -> stream closes cleanly
      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'PICKED_UP' })
        .expect(200);
      await sse2.waitForEvent((e) => e.event === 'status' && e.data['status'] === 'PICKED_UP');

      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ status: 'DELIVERED' })
        .expect(200);
      const delEv = await sse2.waitForEvent(
        (e) => e.event === 'status' && e.data['status'] === 'DELIVERED',
      );
      expect((delEv.data['eta'] as { minutes: number }).minutes).toBe(0);
      await sse2.waitForEnd();

      // T18: Subscribing to an already-terminal order delivers snapshot and closes immediately
      const termSse = new SseTestClient();
      await termSse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      const termSnap = await termSse.waitForEvent((e) => e.event === 'snapshot');
      expect(termSnap.data['status']).toBe('DELIVERED');
      await termSse.waitForEnd();

      // T31: Registry returns to 0 after disconnect/completion
      expect(trackingService.getRegistry().getActiveCount()).toBe(0);
      expect(trackingService.getSubscriber().getSubscribedChannelCount()).toBe(0);
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });

  it('T17, T19-T23, T27-T30, T33-T36: handles cancellation, offline/reactivation, 2 orders per rider, multi-subscribers, heartbeat, JWT expiry, rollback, and cross-process Pub/Sub', async () => {
    const { app, trackingService, publisher } = buildIsolatedStack({
      heartbeatIntervalMs: 120,
      sweepIntervalMs: 100,
    });
    const { customer1, customer2, restaurant, rider1, item, order } = await seedActorsAndOrder(app);
    const srv = await startHttpServer(app);

    // Second independent API instance (T36 cross-process propagation)
    const stackB = buildIsolatedStack();
    const srvB = await startHttpServer(stackB.app);

    try {
      // Pay & READY order1 and create order2 for customer2
      const payBody = JSON.stringify({
        id: `evt_${order.id}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(payBody))
        .send(payBody)
        .expect(200);

      const o2Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer2.token}`)
        .set('Idempotency-Key', `track-o2-${String(Date.now())}`)
        .send({
          restaurant_id: restaurant.id,
          items: [{ menu_item_id: item.id, quantity: 1 }],
          delivery_location: { lat: 25.64, lng: 85.13 },
        });
      const order2 = o2Res.body as OrderResponse;

      // Pay order2 & assign BOTH orders to rider1 (T22)
      const pay2 = JSON.stringify({
        id: `evt_${order2.id}`,
        type: 'payment.succeeded',
        data: { order_id: order2.id, amount: order2.total },
      });
      await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(pay2))
        .send(pay2)
        .expect(200);

      for (const oid of [order.id, order2.id]) {
        await request(app)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' })
          .expect(200);
        await request(app)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'READY' })
          .expect(200);
        const off = await dbClient.query<{ id: string }>(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms)
           VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 100, 30000) RETURNING id`,
          [oid, rider1.id],
        );
        await request(app)
          .post(`/api/riders/${rider1.id}/offers/${must(off.rows[0], 'off').id}/accept`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .expect(200);
      }

      // T21, T22, T23, T36: Customer1 connects to API A (x2 subscribers), Customer2 connects to API A
      const s1a = new SseTestClient();
      const s1b = new SseTestClient();
      const s2 = new SseTestClient();
      await s1a.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      await s1b.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      await s2.connect(`${srv.baseUrl}/api/orders/${order2.id}/track`, customer2.token);
      await Promise.all([
        s1a.waitForEvent((e) => e.event === 'snapshot'),
        s1b.waitForEvent((e) => e.event === 'snapshot'),
        s2.waitForEvent((e) => e.event === 'snapshot'),
      ]);

      // Shared 1 order channel subscription for 2 subscribers on order1 + 1 on order2 + 1 rider1 channel = 3
      expect(trackingService.getSubscriber().getSubscribedChannelCount()).toBe(3);

      // T30: Heartbeat : ping delivered
      await s1a.waitForComment(2_000);

      // T36: Update rider location via API B -> propagates over Redis Pub/Sub to API A clients for BOTH orders
      await request(srvB.baseUrl)
        .post(`/api/riders/${rider1.id}/location`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ lat: 25.615, lng: 85.125 })
        .expect(200);

      await Promise.all([
        s1a.waitForEvent((e) => e.event === 'location'),
        s1b.waitForEvent((e) => e.event === 'location'),
        s2.waitForEvent((e) => e.event === 'location'),
      ]);

      // T19 & T20: Simulate stale rider (>60s) in Redis ZSET -> sweep emits offline; then resume ping -> live
      const redis = getRedisClient();
      const staleTs = Date.now() - 65_000;
      await redis.zadd(
        `${testPrefix}:{riders}:last-seen`,
        String(staleTs),
        rider1.id.toLowerCase(),
      );
      await redis.hset(
        `${testPrefix}:{riders}:location:${rider1.id.toLowerCase()}`,
        'updated_at',
        String(staleTs),
      );
      const offEv = await s1a.waitForEvent((e) => e.event === 'offline', 3_000);
      expect((offEv.data['rider'] as { online: boolean; location_status: string }).online).toBe(
        false,
      );
      expect((offEv.data['rider'] as { location_status: string }).location_status).toBe('OFFLINE');

      await request(srvB.baseUrl)
        .post(`/api/riders/${rider1.id}/location`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ lat: 25.616, lng: 85.126 })
        .expect(200);
      const backEv = await s1a.waitForEvent(
        (e) => e.event === 'location' && (e.data['rider'] as { lat: number }).lat === 25.616,
      );
      expect((backEv.data['rider'] as { online: boolean }).online).toBe(true);

      // T27, T28: Missed notification recovery via resyncAllActiveOrders() & duplicate/stale suppression
      await dbClient.query(
        `UPDATE orders SET status = 'PICKED_UP', version = version + 1 WHERE id = $1::uuid`,
        [order.id],
      );
      await trackingService.resyncAllActiveOrders();
      await s1a.waitForEvent((e) => e.event === 'status' && e.data['status'] === 'PICKED_UP');
      // Duplicate publish does not re-emit status
      const countBeforeDupe = s1a.events.filter((e) => e.event === 'status').length;
      await publisher.publishOrderEvent({
        kind: 'order_event',
        eventType: 'status',
        orderId: order.id,
        status: 'PICKED_UP',
        emittedAtMs: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(s1a.events.filter((e) => e.event === 'status').length).toBe(countBeforeDupe);

      // T17: Cancel order2 -> CANCELLED emitted & stream closed
      await request(app)
        .post(`/api/orders/${order2.id}/status`)
        .set('Authorization', `Bearer ${customer2.token}`)
        .send({ status: 'CANCELLED', reason: 'Changed mind' })
        .expect(200);
      const cancelEv = await s2.waitForEvent(
        (e) => e.event === 'status' && e.data['status'] === 'CANCELLED',
      );
      expect((cancelEv.data['eta'] as { confidence: string }).confidence).toBe('UNAVAILABLE');
      await s2.waitForEnd();

      // T35: Short-lived JWT expiry during stream -> TOKEN_EXPIRED error + close
      const jwtService = createJwtService();
      const shortJwt = await jwtService.signToken({
        sub: customer1.id,
        role: 'CUSTOMER',
        expiresInSeconds: 2,
      });
      const expSse = new SseTestClient();
      await expSse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, shortJwt);
      await expSse.waitForEvent((e) => e.event === 'snapshot');
      const expErr = await expSse.waitForEvent((e) => e.event === 'error', 3_500);
      expect(expErr.data['code']).toBe('TOKEN_EXPIRED');
      await expSse.waitForEnd();
      const errIdx = expSse.events.findIndex((e) => e.event === 'error');
      expect(errIdx).toBeGreaterThan(0);
      expect(expSse.events.slice(errIdx + 1)).toHaveLength(0);

      // T33: Graceful shutdown closes remaining active streams cleanly
      await trackingService.shutdown();
      await Promise.all([s1a.waitForEnd(), s1b.waitForEnd()]);
      expect(trackingService.getRegistry().getActiveCount()).toBe(0);
    } finally {
      await trackingService.shutdown();
      await stackB.trackingService.shutdown();
      await srv.close();
      await srvB.close();
    }
  });

  it('T26, T32, T34: handles Redis unavailability without false offline, slow consumer coalescing/close, and rollback without false events', async () => {
    const { app, trackingService } = buildIsolatedStack();
    const { customer1, restaurant, rider1, order } = await seedActorsAndOrder(app);
    const srv = await startHttpServer(app);

    try {
      // T34: Illegal/rolled-back transition (READY before payment) produces no tracking event
      const sse = new SseTestClient();
      await sse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      await sse.waitForEvent((e) => e.event === 'snapshot');
      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' })
        .expect(409);
      await new Promise((r) => setTimeout(r, 150));
      expect(sse.events.filter((e) => e.event === 'status')).toHaveLength(0);
      sse.close();

      // T26: Redis failure during snapshot returns LOCATION_UNAVAILABLE (not OFFLINE)
      const failingRepo = {
        getLatestLocation: () => Promise.reject(new Error('Simulated Redis outage')),
      } as unknown as RiderLocationRepository;
      const outageService = new TrackingService({ riderLocationRepository: failingRepo });
      const snapOutage = await outageService.buildSnapshot({
        id: order.id,
        customerId: customer1.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        pickupLat: 25.61,
        pickupLng: 85.12,
        dropLat: 25.63,
        dropLng: 85.12,
        avgPrepMinutes: 15,
        acceptedAt: new Date(),
        deliveredAt: null,
        version: 3,
        assignedRiderId: rider1.id,
      });
      expect(snapOutage.rider?.location_status).toBe('LOCATION_UNAVAILABLE');
      expect(snapOutage.rider?.online).toBe(false);
      expect(snapOutage.eta.confidence).toBe('LOW');
      await outageService.shutdown();

      // T32: Slow consumer coalescing + timeout cleanup
      const slowRegistry = new TrackingRegistry({ slowConsumerTimeoutMs: 80 });
      let ended = false;
      const fakeRes = {
        writableEnded: false,
        destroyed: false,
        write: () => false, // simulate backpressure
        once: () => undefined,
        end: () => {
          ended = true;
        },
      } as unknown as import('express').Response;
      const slowClient = {
        id: 'slow-1',
        orderId: order.id,
        riderId: rider1.id,
        jwtExpMs: null,
        res: fakeRes,
        orderChannel: 'c1',
        riderChannel: null,
        retainedChannels: new Set<string>(),
        initializing: false,
        initialized: true,
        closed: false,
        draining: false,
        pendingCoalescedFrame: null,
        pendingCriticalFrames: [],
        drainTimeout: null,
        eventCounter: 0,
        lastAppliedVersion: 0,
        lastRiderLocationMs: null,
        lastEmittedStatus: null,
        lastEmittedRiderOnline: null,
        lastSnapshot: null,
        refreshInFlight: false,
        queuedRefresh: false,
        onCleanup: () => undefined,
      };
      slowRegistry.register(slowClient);
      expect(slowRegistry.writeFrame(slowClient, 'event: location\ndata: {"a":1}\n\n', true)).toBe(
        true,
      );
      expect(slowRegistry.writeFrame(slowClient, 'event: location\ndata: {"a":2}\n\n', true)).toBe(
        true,
      );
      expect(slowClient.pendingCoalescedFrame).toContain('"a":2');
      await new Promise((r) => setTimeout(r, 150));
      expect(ended).toBe(true);
      expect(slowRegistry.getActiveCount()).toBe(0);
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });

  it('Task A: new SSE connection after rider GPS becomes stale (75s) classifies OFFLINE with last_seen_at instead of NEVER_RECEIVED', async () => {
    const { app, trackingService, locRepo } = buildIsolatedStack();
    const { customer1, restaurant, rider1, order } = await seedActorsAndOrder(app);
    const srv = await startHttpServer(app);

    try {
      await request(app)
        .post(`/api/riders/${rider1.id}/location`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ lat: 25.612, lng: 85.122 })
        .expect(200);

      const payBody = JSON.stringify({
        id: `evt_15b2_track_${randomUUID()}`,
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

      const offerId = randomUUID();
      await dbClient.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, dispatch_round, candidate_rank, distance_m, ttl_ms)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'PENDING', 1, 1, 100, 30000)`,
        [offerId, order.id, rider1.id],
      );
      await request(app)
        .post(`/api/riders/${rider1.id}/offers/${offerId}/accept`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({})
        .expect(200);

      // Age both last_seen zset and location hash by 75s (> 60s offline threshold, < 120s TTL)
      const redis = getRedisClient();
      const keys = locRepo.getKeys();
      const staleTs = Date.now() - 75_000;
      await redis.zadd(keys.lastSeenKey, staleTs, rider1.id.toLowerCase());
      await redis.hset(keys.locationKey(rider1.id), 'last_seen_ms', String(staleTs));

      const sse = new SseTestClient();
      await sse.connect(`${srv.baseUrl}/api/orders/${order.id}/track`, customer1.token);
      const snap = await sse.waitForEvent((e) => e.event === 'snapshot');
      const riderSnap = snap.data['rider'] as {
        online: boolean;
        location_status: string;
        lat: number | null;
        lng: number | null;
        last_seen_at: string | null;
      };
      expect(riderSnap.online).toBe(false);
      expect(riderSnap.location_status).toBe('OFFLINE');
      expect(riderSnap.lat).toBeNull();
      expect(riderSnap.lng).toBeNull();
      expect(riderSnap.last_seen_at).toBe(new Date(staleTs).toISOString());
      sse.close();
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });
});
