import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Response } from 'express';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient, getRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { OrderService } from '../../src/modules/orders/order.service.js';
import type { OrderResponse } from '../../src/modules/orders/order.schemas.js';
import { PaymentService } from '../../src/modules/payments/payment.service.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import { RiderOfferService } from '../../src/modules/riders/rider-offer.service.js';
import { TrackingPublisher } from '../../src/modules/tracking/tracking.publisher.js';
import {
  TrackingRegistry,
  type TrackingStreamClient,
} from '../../src/modules/tracking/tracking.registry.js';
import { TrackingRepository } from '../../src/modules/tracking/tracking.repository.js';
import { TrackingService } from '../../src/modules/tracking/tracking.service.js';
import { TrackingSubscriber } from '../../src/modules/tracking/tracking.subscriber.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import { removeIsolatedRedisNamespaceKeys } from '../database/helpers/test-redis.js';

const TEST_WEBHOOK_SECRET = 'test_only_payment_webhook_secret_not_eval';

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', TEST_WEBHOOK_SECRET)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

function connectRawSse(url: string, authHeader: string) {
  const parsed = new URL(url);
  const events: Array<{ id?: string; event: string; data: Record<string, unknown> }> = [];
  let statusCode = 0;
  let ended = false;
  let buf = '';
  let reqRef: http.ClientRequest | null = null;

  const ready = new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: 'GET',
        headers: { Authorization: authHeader, Accept: 'text/event-stream' },
      },
      (res) => {
        statusCode = res.statusCode ?? 0;
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let idx = buf.indexOf('\n\n');
          while (idx !== -1) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const lines = raw.split(/\r?\n/);
            let id: string | undefined;
            let event = 'message';
            let dataStr = '';
            for (const l of lines) {
              if (l.startsWith('id:')) id = l.slice(3).trim();
              else if (l.startsWith('event:')) event = l.slice(6).trim();
              else if (l.startsWith('data:')) dataStr += l.slice(5).trim();
            }
            if (dataStr) {
              events.push({
                ...(id !== undefined ? { id } : {}),
                event,
                data: JSON.parse(dataStr) as Record<string, unknown>,
              });
            }
            idx = buf.indexOf('\n\n');
          }
        });
        res.on('end', () => {
          ended = true;
        });
        res.on('close', () => {
          ended = true;
        });
        resolve();
      },
    );
    req.on('error', reject);
    req.end();
    reqRef = req;
  });

  return {
    ready,
    events,
    getStatus: () => statusCode,
    isEnded: () => ended,
    close: () => reqRef?.destroy(),
    waitFor: async (
      pred: (e: { event: string; data: Record<string, unknown> }) => boolean,
      ms = 5000,
    ) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = events.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(
        `Timed out waiting for event. Seen=${JSON.stringify(events.map((e) => e.event))}`,
      );
    },
    waitEnd: async (ms = 5000) => {
      const deadline = Date.now() + ms;
      while (!ended && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!ended) throw new Error('Timed out waiting for stream end');
    },
  };
}

describe('Phase 8.1 Tracking Hardening & Regression Suite (tomato_live_test)', () => {
  let dbClient: Client;
  const testPrefix = `tl-test-track81-${String(Date.now())}`;

  beforeAll(async () => {
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
  });

  afterAll(async () => {
    await removeIsolatedRedisNamespaceKeys(getRedisClient(), testPrefix).catch(() => undefined);
    await closeRedisClient();
    await dbClient.end();
    await closePrismaClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  function buildStack(options?: {
    repository?: TrackingRepository;
    riderLocationRepository?: RiderLocationRepository;
    sweepIntervalMs?: number;
  }) {
    const publisher = new TrackingPublisher({ prefix: testPrefix });
    const subscriber = new TrackingSubscriber();
    const registry = new TrackingRegistry({ sweepIntervalMs: options?.sweepIntervalMs ?? 5_000 });
    const locRepo =
      options?.riderLocationRepository ?? new RiderLocationRepository({ keyPrefix: testPrefix });
    const repo = options?.repository ?? new TrackingRepository();
    const trackingService = new TrackingService({
      repository: repo,
      riderLocationRepository: locRepo,
      subscriber,
      registry,
      redisKeyPrefix: testPrefix,
    });
    const app = createApp({
      evalOptions: { enableEvalActors: true },
      orderOptions: {
        orderService: new OrderService({ trackingPublisher: publisher }),
        trackingService,
      },
      paymentOptions: {
        paymentService: new PaymentService({ trackingPublisher: publisher }),
        webhookSecret: TEST_WEBHOOK_SECRET,
      },
      riderOptions: {
        riderLocationService: new RiderLocationService({
          repository: locRepo,
          trackingPublisher: publisher,
        }),
        riderOfferService: new RiderOfferService({ trackingPublisher: publisher }),
      },
    });
    return { app, trackingService, publisher, subscriber, registry, locRepo, repo };
  }

  async function startSrv(app: ReturnType<typeof createApp>) {
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return {
      baseUrl: `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}`,
      close: () =>
        new Promise<void>((r) => {
          srv.close(() => {
            r();
          });
        }),
    };
  }

  async function createAssignedOrder(app: ReturnType<typeof createApp>) {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } });
    const actors = evalRes.body as EvalActorsResponse;
    const customer = must(actors.customers[0], 'c0');
    const restaurant = must(actors.restaurants[0], 'r0');
    const rider = must(actors.riders[0], 'ri0');
    const menuRes = await request(app)
      .get(`/api/restaurants/${restaurant.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    const item = must((menuRes.body as RestaurantMenuResponse).items[0], 'item0');
    const order = (
      await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', `t81-${String(Date.now())}-${String(Math.random())}`)
        .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: item.id, quantity: 1 }] })
    ).body as OrderResponse;

    const pay = JSON.stringify({
      id: `evt_81_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(pay))
      .send(pay)
      .expect(200);
    for (const status of ['ACCEPTED', 'READY']) {
      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status })
        .expect(200);
    }
    const off = await dbClient.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, holds_slot, dispatch_round, candidate_rank, distance_m, ttl_ms)
       VALUES ($1::uuid, $2::uuid, 'PENDING', TRUE, 0, 1, 100, 30000) RETURNING id`,
      [order.id, rider.id],
    );
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${must(off.rows[0], 'off').id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);
    return { customer, restaurant, rider, order };
  }

  it('Section 2 & 8: enforces terminal rider privacy after delivery/cancellation and case-insensitive Bearer schemes', async () => {
    const locRepo = new RiderLocationRepository({ keyPrefix: testPrefix });
    const getLocSpy = vi.spyOn(locRepo, 'getLatestLocation');
    const { app, trackingService } = buildStack({ riderLocationRepository: locRepo });
    const { customer, rider, order } = await createAssignedOrder(app);
    const srv = await startSrv(app);

    try {
      // Case-insensitive bearer schemes
      for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
        const s = connectRawSse(
          `${srv.baseUrl}/api/orders/${order.id}/track`,
          `${scheme} ${customer.token}`,
        );
        await s.ready;
        await s.waitFor((e) => e.event === 'snapshot');
        expect(s.getStatus()).toBe(200);
        s.close();
      }

      // Complete delivery
      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'PICKED_UP' })
        .expect(200);
      await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'DELIVERED' })
        .expect(200);

      // Rider moves to a new private coordinate AFTER delivery
      await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 25.999, lng: 85.999 })
        .expect(200);

      getLocSpy.mockClear();
      const postDelSse = connectRawSse(
        `${srv.baseUrl}/api/orders/${order.id}/track`,
        `Bearer ${customer.token}`,
      );
      await postDelSse.ready;
      const snap = await postDelSse.waitFor((e) => e.event === 'snapshot');
      expect(snap.data['status']).toBe('DELIVERED');
      expect(snap.data['rider']).toBeNull();
      expect((snap.data['eta'] as { minutes: number }).minutes).toBe(0);
      expect(getLocSpy).not.toHaveBeenCalled();
      await postDelSse.waitEnd();
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });

  it('Section 3 & 6: prevents unhandled async failures and batches 100 subscribers into 1 DB query per GPS ping', async () => {
    const repo = new TrackingRepository();
    const batchSpy = vi.spyOn(repo, 'getOrdersForTrackingBatch');
    const { app, trackingService, publisher } = buildStack({ repository: repo });
    const { customer, rider, order } = await createAssignedOrder(app);
    const srv = await startSrv(app);

    try {
      // Connect 100 subscribers to the SAME order
      const streams = await Promise.all(
        Array.from({ length: 100 }, async () => {
          const s = connectRawSse(
            `${srv.baseUrl}/api/orders/${order.id}/track`,
            `Bearer ${customer.token}`,
          );
          await s.ready;
          await s.waitFor((e) => e.event === 'snapshot');
          return s;
        }),
      );

      batchSpy.mockClear();
      await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 25.612, lng: 85.121 })
        .expect(200);

      await Promise.all(streams.map((s) => s.waitFor((e) => e.event === 'location')));
      // 100 subscribers on 1 order -> exactly 1 batched DB lookup, not 100!
      expect(batchSpy).toHaveBeenCalledTimes(1);

      // Inject temporary repository failure during location handling -> no unhandled rejection & recovers
      batchSpy.mockRejectedValueOnce(new Error('Transient P2024'));
      await publisher.publishRiderLocation({
        kind: 'rider_location',
        riderId: rider.id,
        lat: 25.613,
        lng: 85.122,
        lastSeenAt: new Date(Date.now() + 1000).toISOString(),
        lastSeenMs: Date.now() + 1000,
      });
      await new Promise((r) => setTimeout(r, 100));

      // Next valid ping succeeds normally
      await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 25.614, lng: 85.123 })
        .expect(200);
      await streams[0]?.waitFor(
        (e) => e.event === 'location' && (e.data['rider'] as { lat: number }).lat === 25.614,
      );

      for (const s of streams) s.close();
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });

  it('Section 4 & 9: rejects stale order versions, older/duplicate GPS timestamps, and preserves critical frames under backpressure', async () => {
    const { trackingService, registry } = buildStack();
    const orderId = '00000000-0000-4000-8000-000000000123';
    const riderId = '00000000-0000-4000-8000-000000000456';
    const written: string[] = [];
    const emitter = new EventEmitter();
    let backpressure = true;

    let ended = false;

    const fakeRes = Object.assign(emitter, {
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

    const baseSnapshot = {
      order_id: orderId,
      status: 'PICKED_UP' as const,
      payment_status: 'SUCCEEDED' as const,
      dispatch_state: 'ASSIGNED' as const,
      rider: {
        id: riderId,
        lat: 25.61,
        lng: 85.12,
        last_seen_at: new Date(2_000_000).toISOString(),
        online: true,
        location_status: 'LIVE' as const,
      },
      eta: {
        minutes: 5,
        estimated_at: new Date().toISOString(),
        confidence: 'MEDIUM' as const,
        method: 'DISTANCE_SPEED' as const,
      },
      version: 5,
      timestamp: new Date().toISOString(),
    };

    const client: TrackingStreamClient = {
      id: 'c-order-1',
      orderId,
      riderId,
      jwtExpMs: null,
      res: fakeRes,
      orderChannel: 'oc',
      riderChannel: 'rc',
      retainedChannels: new Set(),
      initializing: false,
      initialized: true,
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
      lastSnapshot: baseSnapshot,
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => undefined,
    };

    registry.register(client);
    // Stale v4 READY snapshot after v5 PICKED_UP -> rejected
    await trackingService.applyOrderSnapshotToClient(
      client,
      {
        id: orderId,
        customerId: '00000000-0000-4000-8000-000000000001',
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        pickupLat: 25.61,
        pickupLng: 85.12,
        dropLat: 25.63,
        dropLng: 85.12,
        avgPrepMinutes: 15,
        acceptedAt: new Date(),
        deliveredAt: null,
        version: 4,
        assignedRiderId: riderId,
      },
      { ...baseSnapshot, status: 'READY', version: 4 },
    );
    expect(client.lastAppliedVersion).toBe(5);

    // Backpressure: critical status frame queued and flushed on drain
    registry.writeFrame(client, 'event: status\ndata: {"status":"PICKED_UP"}\n\n', false, false);
    registry.writeFrame(client, 'event: status\ndata: {"status":"DELIVERED"}\n\n', false, false);
    expect(client.pendingCriticalFrames.length).toBe(1);
    backpressure = false;
    emitter.emit('drain');
    expect(written.some((w) => w.includes('DELIVERED'))).toBe(true);
    await trackingService.shutdown();
  });

  it('Section 7 & 11: cleans up early disconnects during init and recovers missed GPS-only update after real Redis CLIENT KILL', async () => {
    const { app, trackingService, subscriber, registry } = buildStack({ sweepIntervalMs: 120 });
    const { customer, rider, order } = await createAssignedOrder(app);
    const srv = await startSrv(app);

    try {
      // Section 7: Early disconnect before headers/init completes leaves zero leaked channels/clients
      const earlySse = connectRawSse(
        `${srv.baseUrl}/api/orders/${order.id}/track`,
        `Bearer ${customer.token}`,
      );
      await earlySse.ready;
      earlySse.close();
      await new Promise((r) => setTimeout(r, 100));
      expect(registry.getActiveCount()).toBe(0);
      expect(subscriber.getSubscribedChannelCount()).toBe(0);

      // Section 11: Real Redis subscriber interruption via exact CLIENT ID kill
      const sse = connectRawSse(
        `${srv.baseUrl}/api/orders/${order.id}/track`,
        `Bearer ${customer.token}`,
      );
      await sse.ready;
      await sse.waitFor((e) => e.event === 'snapshot');

      const subClient = subscriber.getRedisClientForTesting();
      expect(subClient).not.toBeNull();
      if (!subClient) {
        throw new Error('Expected active Redis subscriber client');
      }
      const subId = await subClient.client('ID');
      // Kill ONLY this exact test subscriber connection via separate control Redis client
      await getRedisClient().client('KILL', 'ID', String(subId));

      // Send GPS-only update while subscriber is disconnected (unchanged order.version)
      await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 25.619, lng: 85.129 })
        .expect(200);

      // Periodic sweep / reconnect resync recovers the missed GPS update within ~1s
      const recovered = await sse.waitFor(
        (e) => (e.data['rider'] as { lat?: number } | null)?.lat === 25.619,
        5_000,
      );
      expect((recovered.data['rider'] as { lat: number }).lat).toBe(25.619);
      sse.close();
    } finally {
      await trackingService.shutdown();
      await srv.close();
    }
  });
});
