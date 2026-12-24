import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Response } from 'express';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient, getRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { OrderService } from '../../src/modules/orders/order.service.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import { PaymentService } from '../../src/modules/payments/payment.service.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { TrackingPublisher } from '../../src/modules/tracking/tracking.publisher.js';
import {
  TrackingRegistry,
  type TrackingStreamClient,
} from '../../src/modules/tracking/tracking.registry.js';
import {
  TrackingRepository,
  type AuthoritativeTrackingOrder,
} from '../../src/modules/tracking/tracking.repository.js';
import { TrackingService } from '../../src/modules/tracking/tracking.service.js';
import { TrackingSubscriber } from '../../src/modules/tracking/tracking.subscriber.js';
import type { TrackingSnapshotPayload } from '../../src/modules/tracking/tracking.types.js';
import { openTestClient, truncateTestTables } from '../database/helpers/test-database.js';
import { removeIsolatedRedisNamespaceKeys } from '../database/helpers/test-redis.js';

const TEST_PREFIX = `tl-test-track-p82-${String(process.pid)}`;
const TEST_WEBHOOK_SECRET = 'phase82_test_webhook_secret_12345';

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', TEST_WEBHOOK_SECRET)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

function makeFakeRes(initialBackpressure: boolean): {
  res: Response;
  emitter: EventEmitter;
  written: string[];
  setBackpressure: (v: boolean) => void;
  isEnded: () => boolean;
} {
  const emitter = new EventEmitter();
  const written: string[] = [];
  let backpressure = initialBackpressure;
  let ended = false;

  const res = Object.assign(emitter, {
    get writableEnded() {
      return ended;
    },
    destroyed: false,
    write: (chunk: string) => {
      if (backpressure) return false;
      written.push(chunk);
      return true;
    },
    end: () => {
      ended = true;
    },
  }) as unknown as Response;

  return {
    res,
    emitter,
    written,
    setBackpressure: (v: boolean) => {
      backpressure = v;
    },
    isEnded: () => ended,
  };
}

function makeBaseSnapshot(
  orderId: string,
  riderId: string,
  overrides: Partial<TrackingSnapshotPayload> = {},
): TrackingSnapshotPayload {
  return {
    order_id: orderId,
    status: 'PICKED_UP',
    payment_status: 'SUCCEEDED',
    dispatch_state: 'ASSIGNED',
    rider: {
      id: riderId,
      lat: 25.61,
      lng: 85.12,
      last_seen_at: new Date(2_000_000).toISOString(),
      online: true,
      location_status: 'LIVE',
    },
    eta: {
      minutes: 5,
      estimated_at: new Date().toISOString(),
      confidence: 'MEDIUM',
      method: 'DISTANCE_SPEED',
    },
    version: 5,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function makeAuthOrder(
  orderId: string,
  riderId: string | null,
  overrides: Partial<AuthoritativeTrackingOrder> = {},
): AuthoritativeTrackingOrder {
  return {
    id: orderId,
    customerId: '00000000-0000-4000-8000-000000000001',
    status: 'PICKED_UP',
    paymentStatus: 'SUCCEEDED',
    pickupLat: 25.61,
    pickupLng: 85.12,
    dropLat: 25.63,
    dropLng: 85.12,
    avgPrepMinutes: 15,
    acceptedAt: new Date(),
    deliveredAt: null,
    version: 5,
    assignedRiderId: riderId,
    ...overrides,
  };
}

function connectRawSse(
  url: string,
  authHeader: string,
): {
  frames: Array<{ id?: string; event: string; data: Record<string, unknown> }>;
  ended: Promise<void>;
  waitFor: (
    pred: (f: { id?: string; event: string; data: Record<string, unknown> }) => boolean,
    timeoutMs?: number,
  ) => Promise<{ id?: string; event: string; data: Record<string, unknown> }>;
  close: () => void;
} {
  const parsed = new URL(url);
  const frames: Array<{ id?: string; event: string; data: Record<string, unknown> }> = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  let resolveEnd!: () => void;
  const ended = new Promise<void>((r) => {
    resolveEnd = r;
  });

  const req = http.request(
    {
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname,
      method: 'GET',
      headers: { Authorization: authHeader, Accept: 'text/event-stream' },
    },
    (res) => {
      res.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n\n');
        while (idx !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = raw.split(/\r?\n/);
          let id: string | undefined;
          let ev = '';
          let dataStr = '';
          for (const l of lines) {
            if (l.startsWith('id:')) id = l.slice(3).trim();
            else if (l.startsWith('event:')) ev = l.slice(6).trim();
            else if (l.startsWith('data:')) dataStr += l.slice(5).trim();
          }
          if (dataStr) {
            frames.push({
              ...(id ? { id } : {}),
              event: ev,
              data: JSON.parse(dataStr) as Record<string, unknown>,
            });
            for (const w of waiters.splice(0)) w();
          }
          idx = buf.indexOf('\n\n');
        }
      });
      res.on('end', () => {
        resolveEnd();
      });
      res.on('close', () => {
        resolveEnd();
      });
    },
  );
  req.end();

  return {
    frames,
    ended,
    waitFor: async (pred, timeoutMs = 6_000) => {
      const hit = frames.find(pred);
      if (hit) return hit;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 40);
          waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
        const match = frames.find(pred);
        if (match) return match;
      }
      throw new Error(`SSE waitFor timeout; got=${JSON.stringify(frames.map((f) => f.event))}`);
    },
    close: () => {
      req.destroy();
    },
  };
}

describe('Phase 8.2 Targeted SSE Corrections (tomato_live_test)', () => {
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

  it('Section 1 (A, B, C, D, F): flushes DELIVERED & CANCELLED after drain, rejects post-terminal GPS, and forces cleanup on permanent block', async () => {
    const orderIdA = '00000000-0000-4000-8000-000000000a01';
    const orderIdB = '00000000-0000-4000-8000-000000000b02';
    const orderIdC = '00000000-0000-4000-8000-000000000c03';
    const riderId = '00000000-0000-4000-8000-000000000456';

    // A. DELIVERED while draining, followed by drain
    const registryA = new TrackingRegistry({
      slowConsumerTimeoutMs: 5_000,
      sweepIntervalMs: 60_000,
    });
    const subscriberA = new TrackingSubscriber();
    const serviceA = new TrackingService({
      registry: registryA,
      subscriber: subscriberA,
      redisKeyPrefix: TEST_PREFIX,
    });
    const fakeA = makeFakeRes(true);
    let cleanedA = 0;
    const clientA: TrackingStreamClient = {
      id: 'c-a',
      orderId: orderIdA,
      riderId,
      jwtExpMs: null,
      res: fakeA.res,
      orderChannel: 'oc-a',
      riderChannel: 'rc-a',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 5,
      lastRiderLocationMs: 2_000_000,
      lastEmittedStatus: 'PICKED_UP',
      lastEmittedRiderOnline: true,
      lastSnapshot: makeBaseSnapshot(orderIdA, riderId),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => {
        cleanedA += 1;
      },
    };
    registryA.register(clientA);
    // Trigger backpressure with a GPS frame (write returns false -> draining = true)
    registryA.writeFrame(clientA, 'event: location\ndata: {"seq":1}\n\n', true, false);
    expect(clientA.draining).toBe(true);
    // Queue coalesced GPS frame while draining
    registryA.writeFrame(clientA, 'event: location\ndata: {"seq":2}\n\n', true, false);
    expect(clientA.pendingCoalescedFrame).toContain('"seq":2');

    // Now DELIVERED arrives while draining
    await serviceA.applyOrderSnapshotToClient(
      clientA,
      makeAuthOrder(orderIdA, null, { status: 'DELIVERED', version: 6, deliveredAt: new Date() }),
      makeBaseSnapshot(orderIdA, riderId, {
        status: 'DELIVERED',
        dispatch_state: 'COMPLETED',
        rider: null,
        eta: {
          minutes: 0,
          estimated_at: new Date().toISOString(),
          confidence: 'HIGH',
          method: 'DELIVERED',
        },
        version: 6,
      }),
    );

    expect(clientA.closing).toBe(true);
    expect(clientA.pendingCoalescedFrame).toBeNull();
    expect(clientA.pendingCriticalFrames.some((f) => f.includes('DELIVERED'))).toBe(true);
    expect(fakeA.isEnded()).toBe(false);
    // Reject subsequent GPS/ETA updates after terminal status
    expect(registryA.writeFrame(clientA, 'event: location\ndata: {"seq":3}\n\n', true, false)).toBe(
      false,
    );

    // Drain completes -> DELIVERED frame is written and response ends cleanly
    fakeA.setBackpressure(false);
    fakeA.emitter.emit('drain');
    expect(
      fakeA.written.some(
        (w) =>
          w.includes('event: status') &&
          w.includes('"status":"DELIVERED"') &&
          w.includes('"minutes":0'),
      ),
    ).toBe(true);
    expect(fakeA.written.some((w) => w.includes('"seq":2') || w.includes('"seq":3'))).toBe(false);
    expect(fakeA.isEnded()).toBe(true);
    expect(cleanedA).toBe(1);
    expect(registryA.getActiveCount()).toBe(0);
    await serviceA.shutdown();

    // B. CANCELLED while draining, followed by drain
    const registryB = new TrackingRegistry({
      slowConsumerTimeoutMs: 5_000,
      sweepIntervalMs: 60_000,
    });
    const serviceB = new TrackingService({ registry: registryB, redisKeyPrefix: TEST_PREFIX });
    const fakeB = makeFakeRes(true);
    const clientB: TrackingStreamClient = {
      id: 'c-b',
      orderId: orderIdB,
      riderId,
      jwtExpMs: null,
      res: fakeB.res,
      orderChannel: 'oc-b',
      riderChannel: 'rc-b',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 2,
      lastRiderLocationMs: null,
      lastEmittedStatus: 'READY',
      lastEmittedRiderOnline: null,
      lastSnapshot: makeBaseSnapshot(orderIdB, riderId, { status: 'READY', version: 2 }),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => undefined,
    };
    registryB.register(clientB);
    registryB.writeFrame(clientB, 'event: location\ndata: {"seq":1}\n\n', true, false);
    await serviceB.applyOrderSnapshotToClient(
      clientB,
      makeAuthOrder(orderIdB, null, { status: 'CANCELLED', version: 3 }),
      makeBaseSnapshot(orderIdB, riderId, {
        status: 'CANCELLED',
        dispatch_state: 'CANCELLED',
        rider: null,
        eta: {
          minutes: null,
          estimated_at: null,
          confidence: 'UNAVAILABLE',
          method: 'UNAVAILABLE',
        },
        version: 3,
      }),
    );
    fakeB.setBackpressure(false);
    fakeB.emitter.emit('drain');
    expect(
      fakeB.written.some((w) => w.includes('event: status') && w.includes('"status":"CANCELLED"')),
    ).toBe(true);
    expect(fakeB.isEnded()).toBe(true);
    expect(registryB.getActiveCount()).toBe(0);
    await serviceB.shutdown();

    // C. Terminal event while permanently blocked -> slow-consumer timeout forces cleanup
    const registryC = new TrackingRegistry({ slowConsumerTimeoutMs: 60, sweepIntervalMs: 60_000 });
    const serviceC = new TrackingService({ registry: registryC, redisKeyPrefix: TEST_PREFIX });
    const fakeC = makeFakeRes(true);
    const clientC: TrackingStreamClient = {
      id: 'c-c',
      orderId: orderIdC,
      riderId,
      jwtExpMs: null,
      res: fakeC.res,
      orderChannel: 'oc-c',
      riderChannel: 'rc-c',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 5,
      lastRiderLocationMs: null,
      lastEmittedStatus: 'PICKED_UP',
      lastEmittedRiderOnline: null,
      lastSnapshot: makeBaseSnapshot(orderIdC, riderId),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => undefined,
    };
    registryC.register(clientC);
    registryC.writeFrame(clientC, 'event: location\ndata: {"seq":1}\n\n', true, false);
    await serviceC.applyOrderSnapshotToClient(
      clientC,
      makeAuthOrder(orderIdC, null, { status: 'DELIVERED', version: 6, deliveredAt: new Date() }),
      makeBaseSnapshot(orderIdC, riderId, {
        status: 'DELIVERED',
        dispatch_state: 'COMPLETED',
        rider: null,
        eta: {
          minutes: 0,
          estimated_at: new Date().toISOString(),
          confidence: 'HIGH',
          method: 'DELIVERED',
        },
        version: 6,
      }),
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(fakeC.isEnded()).toBe(true);
    expect(clientC.closed).toBe(true);
    expect(clientC.pendingCriticalFrames.length).toBe(0);
    expect(registryC.getActiveCount()).toBe(0);
    await serviceC.shutdown();
  });

  it('Section 1 (E): terminal reconnection returns authoritative DELIVERED and CANCELLED snapshots', async () => {
    const trackingRepo = new TrackingRepository();
    const subscriber = new TrackingSubscriber();
    const registry = new TrackingRegistry({ sweepIntervalMs: 60_000 });
    const locRepo = new RiderLocationRepository({ keyPrefix: TEST_PREFIX });
    const publisher = new TrackingPublisher({ prefix: TEST_PREFIX });
    const trackingService = new TrackingService({
      repository: trackingRepo,
      riderLocationRepository: locRepo,
      subscriber,
      registry,
      redisKeyPrefix: TEST_PREFIX,
    });
    const orderService = new OrderService({ trackingPublisher: publisher });
    const paymentService = new PaymentService({ trackingPublisher: publisher });

    const app = createApp({
      evalOptions: { enableEvalActors: true },
      orderOptions: { orderService, trackingService },
      paymentOptions: { paymentService, webhookSecret: TEST_WEBHOOK_SECRET },
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

    try {
      const evalRes = await request(app)
        .post('/api/eval/actors')
        .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } })
        .expect(201);
      const actors = evalRes.body as EvalActorsResponse;
      const customer = actors.customers[0];
      const restaurant = actors.restaurants[0];
      const rider = actors.riders[0];
      if (!customer || !restaurant || !rider) throw new Error('Missing actors');

      const menuRes = await request(app)
        .get(`/api/restaurants/${restaurant.id}/menu`)
        .set('Authorization', `Bearer ${customer.token}`)
        .expect(200);
      const itemId = (menuRes.body as { items: Array<{ id: string }> }).items[0]?.id;
      if (!itemId) throw new Error('Missing item');

      // Delivered order
      const o1 = (
        await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', `p82-deliv-${String(Date.now())}`)
          .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }] })
          .expect(201)
      ).body as OrderResponse;
      const payBody = JSON.stringify({
        id: `evt_${o1.id}`,
        type: 'payment.succeeded',
        data: { order_id: o1.id, amount: o1.total },
      });
      await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(payBody))
        .send(payBody)
        .expect(200);
      await request(app)
        .post(`/api/orders/${o1.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' })
        .expect(200);
      await request(app)
        .post(`/api/orders/${o1.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' })
        .expect(200);
      await dbClient.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms) VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 100, 30000)`,
        [o1.id, rider.id],
      );
      const off = await request(app)
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`)
        .expect(200);
      const offerId = (off.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
      await request(app)
        .post(`/api/riders/${rider.id}/offers/${String(offerId)}/accept`)
        .set('Authorization', `Bearer ${rider.token}`)
        .expect(200);
      await request(app)
        .post(`/api/orders/${o1.id}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'PICKED_UP' })
        .expect(200);
      await request(app)
        .post(`/api/orders/${o1.id}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'DELIVERED' })
        .expect(200);

      const sseDeliv = connectRawSse(
        `${baseUrl}/api/orders/${o1.id}/track`,
        `Bearer ${customer.token}`,
      );
      const snapDeliv = await sseDeliv.waitFor((f) => f.event === 'snapshot');
      await sseDeliv.ended;
      expect(snapDeliv.data['status']).toBe('DELIVERED');
      expect(snapDeliv.data['rider']).toBeNull();
      expect((snapDeliv.data['eta'] as { minutes: number }).minutes).toBe(0);

      // Cancelled order
      const o2 = (
        await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', `p82-cancel-${String(Date.now())}`)
          .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }] })
          .expect(201)
      ).body as OrderResponse;
      await request(app)
        .post(`/api/orders/${o2.id}/status`)
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ status: 'CANCELLED', reason: 'Test' })
        .expect(200);

      const sseCancel = connectRawSse(
        `${baseUrl}/api/orders/${o2.id}/track`,
        `Bearer ${customer.token}`,
      );
      const snapCancel = await sseCancel.waitFor((f) => f.event === 'snapshot');
      await sseCancel.ended;
      expect(snapCancel.data['status']).toBe('CANCELLED');
      expect(snapCancel.data['rider']).toBeNull();
      expect((snapCancel.data['eta'] as { confidence: string }).confidence).toBe('UNAVAILABLE');
    } finally {
      await trackingService.shutdown();
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    }
  });

  it('Section 2: blocks GPS emission immediately when JWT expires between sweeps and discards queued frames on drain', async () => {
    const orderId = '00000000-0000-4000-8000-000000000e01';
    const riderId = '00000000-0000-4000-8000-000000000e02';

    const registry = new TrackingRegistry({ sweepIntervalMs: 60_000, heartbeatIntervalMs: 60_000 });
    const subscriber = new TrackingSubscriber();
    const fakeRepo = {
      getOrdersForTrackingBatch: () =>
        Promise.resolve(new Map([[orderId, makeAuthOrder(orderId, riderId)]])),
    } as unknown as TrackingRepository;
    const service = new TrackingService({
      repository: fakeRepo,
      registry,
      subscriber,
      redisKeyPrefix: TEST_PREFIX,
    });

    // 1. Token expires between sweeps, then GPS Pub/Sub message arrives immediately
    const fake1 = makeFakeRes(false);
    const client1: TrackingStreamClient = {
      id: 'exp-1',
      orderId,
      riderId,
      jwtExpMs: Date.now() + 25,
      res: fake1.res,
      orderChannel: 'oc-e1',
      riderChannel: 'rc-e1',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 5,
      lastRiderLocationMs: 2_000_000,
      lastEmittedStatus: 'PICKED_UP',
      lastEmittedRiderOnline: true,
      lastSnapshot: makeBaseSnapshot(orderId, riderId),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => undefined,
    };
    registry.register(client1);
    await new Promise((r) => setTimeout(r, 45));

    subscriber.emit('trackingMessage', 'rc-e1', {
      kind: 'rider_location',
      riderId,
      lat: 25.62,
      lng: 85.13,
      lastSeenAt: new Date(3_000_000).toISOString(),
      lastSeenMs: 3_000_000,
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(fake1.written.some((w) => w.includes('event: location') || w.includes('25.62'))).toBe(
      false,
    );
    expect(fake1.written.filter((w) => w.includes('TOKEN_EXPIRED')).length).toBe(1);
    expect(fake1.isEnded()).toBe(true);
    expect(registry.getActiveCount()).toBe(0);

    // 2. Queued-frame expiry test: draining client expires before drain fires
    const fake2 = makeFakeRes(true);
    const client2: TrackingStreamClient = {
      id: 'exp-2',
      orderId,
      riderId,
      jwtExpMs: Date.now() + 25,
      res: fake2.res,
      orderChannel: 'oc-e2',
      riderChannel: 'rc-e2',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 5,
      lastRiderLocationMs: 2_000_000,
      lastEmittedStatus: 'PICKED_UP',
      lastEmittedRiderOnline: true,
      lastSnapshot: makeBaseSnapshot(orderId, riderId),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => undefined,
    };
    registry.register(client2);
    registry.writeFrame(client2, 'event: status\ndata: {"protected":true}\n\n', false, false);
    expect(client2.draining).toBe(true);

    await new Promise((r) => setTimeout(r, 45));
    fake2.setBackpressure(false);
    fake2.emitter.emit('drain');

    expect(fake2.written.some((w) => w.includes('"protected":true'))).toBe(false);
    expect(fake2.written.filter((w) => w.includes('TOKEN_EXPIRED')).length).toBe(1);
    expect(fake2.isEnded()).toBe(true);
    expect(registry.getActiveCount()).toBe(0);

    await service.shutdown();
  });

  it('Section 3: enforces offline sweep ordering, prevents delayed snapshot GPS regression, and preserves pickup/delivery races', async () => {
    const orderId = '00000000-0000-4000-8000-000000000f01';
    const riderId = '00000000-0000-4000-8000-000000000f02';

    let currentOrder = makeAuthOrder(orderId, riderId, { status: 'READY', version: 4 });
    let locCalls = 0;

    const fakeRepo = {
      getOrdersForTrackingBatch: () => Promise.resolve(new Map([[orderId, currentOrder]])),
    } as unknown as TrackingRepository;

    const fakeLocRepo = {
      getLatestLocation: () => {
        locCalls += 1;
        if (locCalls === 1) {
          // First check in sweep sees offline
          return Promise.resolve({
            riderId,
            lat: null,
            lng: null,
            lastSeenAt: new Date(2_000_000).toISOString(),
            lastSeenMs: 2_000_000,
            online: false,
          });
        }
        // By the time buildSnapshot reads, rider is LIVE again with newer timestamp
        return Promise.resolve({
          riderId,
          lat: 25.618,
          lng: 85.128,
          lastSeenAt: new Date(5_000_000).toISOString(),
          lastSeenMs: 5_000_000,
          online: true,
        });
      },
    } as unknown as RiderLocationRepository;

    const registry = new TrackingRegistry({ sweepIntervalMs: 50, heartbeatIntervalMs: 60_000 });
    const service = new TrackingService({
      repository: fakeRepo,
      riderLocationRepository: fakeLocRepo,
      registry,
      redisKeyPrefix: TEST_PREFIX,
    });

    const fake = makeFakeRes(false);
    const client: TrackingStreamClient = {
      id: 'race-1',
      orderId,
      riderId,
      jwtExpMs: null,
      res: fake.res,
      orderChannel: 'oc-f1',
      riderChannel: 'rc-f1',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 4,
      lastRiderLocationMs: 3_000_000,
      lastEmittedStatus: 'READY',
      lastEmittedRiderOnline: true,
      lastSnapshot: makeBaseSnapshot(orderId, riderId, { status: 'READY', version: 4 }),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => undefined,
    };
    registry.register(client);

    // 1. Offline sweep races fresh GPS update -> must NOT emit OFFLINE, instead emits LIVE 25.618
    await new Promise((r) => setTimeout(r, 90));
    expect(fake.written.some((w) => w.includes('event: offline'))).toBe(false);
    expect(fake.written.some((w) => w.includes('25.618'))).toBe(true);
    expect(client.lastRiderLocationMs).toBe(5_000_000);

    // 2. Delayed snapshot arrives with older GPS timestamp (4_000_000 < 5_000_000) -> rejected
    await service.applyOrderSnapshotToClient(
      client,
      currentOrder,
      makeBaseSnapshot(orderId, riderId, {
        status: 'READY',
        version: 4,
        rider: {
          id: riderId,
          lat: 25.611,
          lng: 85.121,
          last_seen_at: new Date(4_000_000).toISOString(),
          online: true,
          location_status: 'LIVE',
        },
      }),
    );
    expect(client.lastRiderLocationMs).toBe(5_000_000);
    expect(client.lastSnapshot?.rider?.lat).toBe(25.618);

    // 3. PICKED_UP races delayed GPS -> advances status to PICKED_UP without regressing live GPS 25.618
    currentOrder = makeAuthOrder(orderId, riderId, { status: 'PICKED_UP', version: 5 });
    await service.applyOrderSnapshotToClient(
      client,
      currentOrder,
      makeBaseSnapshot(orderId, riderId, {
        status: 'PICKED_UP',
        version: 5,
        rider: {
          id: riderId,
          lat: 25.611,
          lng: 85.121,
          last_seen_at: new Date(4_000_000).toISOString(),
          online: true,
          location_status: 'LIVE',
        },
      }),
    );
    expect(client.lastAppliedVersion).toBe(5);
    expect(client.lastEmittedStatus).toBe('PICKED_UP');
    expect(client.lastRiderLocationMs).toBe(5_000_000);
    expect(client.lastSnapshot?.rider?.lat).toBe(25.618);

    // 4. DELIVERED races an offline refresh -> DELIVERED wins and stale offline refresh is ignored
    currentOrder = makeAuthOrder(orderId, null, {
      status: 'DELIVERED',
      version: 6,
      deliveredAt: new Date(),
    });
    await service.applyOrderSnapshotToClient(
      client,
      currentOrder,
      makeBaseSnapshot(orderId, riderId, {
        status: 'DELIVERED',
        dispatch_state: 'COMPLETED',
        rider: null,
        eta: {
          minutes: 0,
          estimated_at: new Date().toISOString(),
          confidence: 'HIGH',
          method: 'DELIVERED',
        },
        version: 6,
      }),
    );
    // Attempt late offline snapshot after DELIVERED
    await service.applyOrderSnapshotToClient(
      client,
      makeAuthOrder(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
      makeBaseSnapshot(orderId, riderId, {
        status: 'PICKED_UP',
        version: 5,
        rider: {
          id: riderId,
          lat: null,
          lng: null,
          last_seen_at: null,
          online: false,
          location_status: 'OFFLINE',
        },
      }),
    );
    expect(client.lastSnapshot?.status).toBe('DELIVERED');
    expect(client.closed).toBe(true);

    await service.shutdown();
  });

  it('Repeated backpressure: preserves PICKED_UP -> DELIVERED & CANCELLED order across consecutive drains, handles JWT expiry & permanent block with cleanup once', async () => {
    const orderId = '00000000-0000-4000-8000-000000000d01';
    const riderId = '00000000-0000-4000-8000-000000000d02';

    const makeScriptedRes = (writeResults: boolean[]) => {
      const emitter = new EventEmitter();
      const written: string[] = [];
      let ended = false;
      let idx = 0;

      const res = Object.assign(emitter, {
        get writableEnded() {
          return ended;
        },
        destroyed: false,
        write: (chunk: string) => {
          const ok = writeResults[idx] ?? true;
          idx += 1;
          written.push(chunk);
          return ok;
        },
        end: () => {
          ended = true;
        },
      }) as unknown as Response;

      return { res, emitter, written, isEnded: () => ended };
    };

    const makeClient = (
      id: string,
      res: Response,
      jwtExpMs: number | null,
      onCleanup: () => void,
    ): TrackingStreamClient => ({
      id,
      orderId,
      riderId,
      jwtExpMs,
      res,
      orderChannel: `oc-${id}`,
      riderChannel: `rc-${id}`,
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
      closing: false,
      expiryNotified: false,
      cleanupDone: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: 4,
      lastRiderLocationMs: null,
      lastEmittedStatus: 'READY',
      lastEmittedRiderOnline: true,
      lastSnapshot: makeBaseSnapshot(orderId, riderId, { status: 'READY', version: 4 }),
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup,
    });

    // 1. Two consecutive backpressure cycles: initial (false) -> PICKED_UP (false on 1st drain) -> DELIVERED (true on 2nd drain)
    const reg1 = new TrackingRegistry({ slowConsumerTimeoutMs: 5_000, sweepIntervalMs: 60_000 });
    const svc1 = new TrackingService({ registry: reg1, redisKeyPrefix: TEST_PREFIX });
    const s1 = makeScriptedRes([false, false, true]);
    let clean1 = 0;
    const c1 = makeClient('rep-1', s1.res, null, () => {
      clean1 += 1;
    });
    reg1.register(c1);

    reg1.writeFrame(c1, 'event: snapshot\ndata: {"tag":"initial"}\n\n', false, false);
    await svc1.applyOrderSnapshotToClient(
      c1,
      makeAuthOrder(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
      makeBaseSnapshot(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
    );
    await svc1.applyOrderSnapshotToClient(
      c1,
      makeAuthOrder(orderId, null, { status: 'DELIVERED', version: 6, deliveredAt: new Date() }),
      makeBaseSnapshot(orderId, riderId, {
        status: 'DELIVERED',
        dispatch_state: 'COMPLETED',
        rider: null,
        eta: {
          minutes: 0,
          estimated_at: new Date().toISOString(),
          confidence: 'HIGH',
          method: 'DELIVERED',
        },
        version: 6,
      }),
    );

    expect(c1.closing).toBe(true);
    expect(reg1.writeFrame(c1, 'event: location\ndata: {"tag":"after-close"}\n\n', true)).toBe(
      false,
    );

    // 1st drain writes PICKED_UP (returns false -> requeues DELIVERED)
    s1.emitter.emit('drain');
    expect(c1.draining).toBe(true);
    expect(c1.pendingCriticalFrames.length).toBe(1);
    expect(s1.isEnded()).toBe(false);

    // 2nd drain writes DELIVERED and closes stream cleanly
    s1.emitter.emit('drain');
    expect(
      s1.written.map((w) =>
        w.includes('initial')
          ? 'initial'
          : w.includes('PICKED_UP')
            ? 'PICKED_UP'
            : w.includes('DELIVERED')
              ? 'DELIVERED'
              : 'other',
      ),
    ).toEqual(['initial', 'PICKED_UP', 'DELIVERED']);
    expect(s1.isEnded()).toBe(true);
    expect(clean1).toBe(1);
    expect(reg1.getActiveCount()).toBe(0);
    await svc1.shutdown();

    // 2. Two consecutive cycles with CANCELLED
    const reg2 = new TrackingRegistry({ slowConsumerTimeoutMs: 5_000, sweepIntervalMs: 60_000 });
    const svc2 = new TrackingService({ registry: reg2, redisKeyPrefix: TEST_PREFIX });
    const s2 = makeScriptedRes([false, false, true]);
    let clean2 = 0;
    const c2 = makeClient('rep-2', s2.res, null, () => {
      clean2 += 1;
    });
    reg2.register(c2);

    reg2.writeFrame(c2, 'event: snapshot\ndata: {"tag":"initial"}\n\n', false, false);
    await svc2.applyOrderSnapshotToClient(
      c2,
      makeAuthOrder(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
      makeBaseSnapshot(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
    );
    await svc2.applyOrderSnapshotToClient(
      c2,
      makeAuthOrder(orderId, null, { status: 'CANCELLED', version: 6 }),
      makeBaseSnapshot(orderId, riderId, {
        status: 'CANCELLED',
        dispatch_state: 'CANCELLED',
        rider: null,
        eta: {
          minutes: null,
          estimated_at: null,
          confidence: 'UNAVAILABLE',
          method: 'UNAVAILABLE',
        },
        version: 6,
      }),
    );

    s2.emitter.emit('drain');
    expect(s2.isEnded()).toBe(false);
    s2.emitter.emit('drain');
    expect(
      s2.written.map((w) =>
        w.includes('initial')
          ? 'initial'
          : w.includes('PICKED_UP')
            ? 'PICKED_UP'
            : w.includes('CANCELLED')
              ? 'CANCELLED'
              : 'other',
      ),
    ).toEqual(['initial', 'PICKED_UP', 'CANCELLED']);
    expect(s2.isEnded()).toBe(true);
    expect(clean2).toBe(1);
    expect(reg2.getActiveCount()).toBe(0);
    await svc2.shutdown();

    // 3. JWT expires between drain callbacks -> discards queued DELIVERED frame on 2nd drain
    const reg3 = new TrackingRegistry({ slowConsumerTimeoutMs: 5_000, sweepIntervalMs: 60_000 });
    const svc3 = new TrackingService({ registry: reg3, redisKeyPrefix: TEST_PREFIX });
    const s3 = makeScriptedRes([false, false, true]);
    let clean3 = 0;
    const c3 = makeClient('rep-3', s3.res, Date.now() + 35, () => {
      clean3 += 1;
    });
    reg3.register(c3);

    reg3.writeFrame(c3, 'event: snapshot\ndata: {"tag":"initial"}\n\n', false, false);
    await svc3.applyOrderSnapshotToClient(
      c3,
      makeAuthOrder(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
      makeBaseSnapshot(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
    );
    await svc3.applyOrderSnapshotToClient(
      c3,
      makeAuthOrder(orderId, null, { status: 'DELIVERED', version: 6, deliveredAt: new Date() }),
      makeBaseSnapshot(orderId, riderId, {
        status: 'DELIVERED',
        dispatch_state: 'COMPLETED',
        rider: null,
        eta: {
          minutes: 0,
          estimated_at: new Date().toISOString(),
          confidence: 'HIGH',
          method: 'DELIVERED',
        },
        version: 6,
      }),
    );

    // 1st drain writes PICKED_UP before expiry, DELIVERED requeued
    s3.emitter.emit('drain');
    expect(c3.pendingCriticalFrames.length).toBe(1);
    await new Promise((r) => setTimeout(r, 55));
    // 2nd drain sees expired JWT -> discards DELIVERED & closes cleanly
    s3.emitter.emit('drain');
    expect(s3.written.some((w) => w.includes('DELIVERED'))).toBe(false);
    expect(s3.isEnded()).toBe(true);
    expect(clean3).toBe(1);
    expect(reg3.getActiveCount()).toBe(0);
    await svc3.shutdown();

    // 4. Permanently blocked consumer on 2nd cycle -> slowConsumerTimeoutMs forces cleanup once
    const reg4 = new TrackingRegistry({ slowConsumerTimeoutMs: 60, sweepIntervalMs: 60_000 });
    const svc4 = new TrackingService({ registry: reg4, redisKeyPrefix: TEST_PREFIX });
    const s4 = makeScriptedRes([false, false, false]);
    let clean4 = 0;
    const c4 = makeClient('rep-4', s4.res, null, () => {
      clean4 += 1;
    });
    reg4.register(c4);

    reg4.writeFrame(c4, 'event: snapshot\ndata: {"tag":"initial"}\n\n', false, false);
    await svc4.applyOrderSnapshotToClient(
      c4,
      makeAuthOrder(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
      makeBaseSnapshot(orderId, riderId, { status: 'PICKED_UP', version: 5 }),
    );
    await svc4.applyOrderSnapshotToClient(
      c4,
      makeAuthOrder(orderId, null, { status: 'DELIVERED', version: 6, deliveredAt: new Date() }),
      makeBaseSnapshot(orderId, riderId, {
        status: 'DELIVERED',
        dispatch_state: 'COMPLETED',
        rider: null,
        eta: {
          minutes: 0,
          estimated_at: new Date().toISOString(),
          confidence: 'HIGH',
          method: 'DELIVERED',
        },
        version: 6,
      }),
    );

    s4.emitter.emit('drain');
    expect(c4.pendingCriticalFrames.length).toBe(1);
    await new Promise((r) => setTimeout(r, 120));
    expect(c4.closed).toBe(true);
    expect(c4.pendingCriticalFrames.length).toBe(0);
    expect(s4.isEnded()).toBe(true);
    expect(clean4).toBe(1);
    expect(reg4.getActiveCount()).toBe(0);
    await svc4.shutdown();
  });
});
