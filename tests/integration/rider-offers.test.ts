import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { Redis } from 'ioredis';
import { SignJWT } from 'jose';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import { RiderLocationRepository } from '../../src/modules/riders/rider-location.repository.js';
import { RiderLocationService } from '../../src/modules/riders/rider-location.service.js';
import { RiderOfferRepository } from '../../src/modules/riders/rider-offer.repository.js';
import { RiderOfferService } from '../../src/modules/riders/rider-offer.service.js';
import {
  createCustomer,
  createPendingOffer,
  createPlacedOrder,
  createRestaurant,
  createRider,
  markOrderPaid,
} from '../database/helpers/fixtures.js';
import { assertAllInvariantsHold } from '../database/helpers/invariants.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  removeIsolatedRedisNamespaceKeys,
} from '../database/helpers/test-redis.js';

describe('Rider Offer Discovery & Atomic Acceptance A1-A50 (tomato_live_test)', () => {
  let dbClient: Client;
  let app: Express;
  const redisPrefix = `tl-test-offers-${randomUUID().slice(0, 8)}`;
  let locationRepo: RiderLocationRepository;

  beforeAll(async () => {
    getVerifiedTestRedisConfig();
    dbClient = await openTestClient();
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    locationRepo = new RiderLocationRepository({ keyPrefix: redisPrefix });
    app = createApp({
      evalOptions: { enableEvalActors: true },
      riderOptions: {
        riderLocationService: new RiderLocationService({ repository: locationRepo }),
      },
    });
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  afterAll(async () => {
    const { ensureRedisConnected, getRedisClient } =
      await import('../../src/infrastructure/redis/redis-client.js');
    const redis = await ensureRedisConnected(getRedisClient()).catch(() => null);
    if (redis) {
      await removeIsolatedRedisNamespaceKeys(redis, redisPrefix).catch(() => undefined);
    }
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  });

  async function setupEvalActors(riderCount = 2, capacity = 2): Promise<EvalActorsResponse> {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: riderCount,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: capacity,
      });
    expect(res.status).toBe(201);
    return res.body as EvalActorsResponse;
  }

  async function createReadyOrder(customerId: string, restaurantId: string): Promise<string> {
    const oid = await createPlacedOrder(dbClient, customerId, restaurantId);
    await markOrderPaid(dbClient, oid);
    await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [oid]);
    await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [oid]);
    return oid;
  }

  async function signRiderToken(userId: string, expiresIn = '1h'): Promise<string> {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    return new SignJWT({ role: 'RIDER' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(env.JWT_ISSUER)
      .setAudience(env.JWT_AUDIENCE)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(secret);
  }

  it('A1-A9: lists only own unexpired PENDING offers for READY orders in deterministic order', async () => {
    const actors = await setupEvalActors(2, 5);
    const rider1 = must(actors.riders[0]);
    const rider2 = must(actors.riders[1]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    // A1: Empty list
    const emptyRes = await request(app)
      .get(`/api/riders/${rider1.id}/offers`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers['cache-control']).toBe('no-store');
    expect(emptyRes.body).toEqual({ offers: [] });

    // Create 3 pending offers for rider1 with different TTLs and 1 for rider2
    const oLater = await createReadyOrder(customer.id, restaurant.id);
    const oSooner = await createReadyOrder(customer.id, restaurant.id);
    const oOtherRider = await createReadyOrder(customer.id, restaurant.id);

    const offLater = await createPendingOffer(dbClient, oLater, rider1.id, { ttlMs: 30_000 });
    const offSooner = await createPendingOffer(dbClient, oSooner, rider1.id, { ttlMs: 15_000 });
    await createPendingOffer(dbClient, oOtherRider, rider2.id, { ttlMs: 10_000 });

    // A4: Expired but unswept PENDING offer is hidden
    const oExp = await createReadyOrder(customer.id, restaurant.id);
    await createPendingOffer(dbClient, oExp, rider1.id, { ttlMs: 1_000 });

    // A5-A8: Accepted, Completed, Cancelled, Rejected offers are hidden
    const oAcc = await createReadyOrder(customer.id, restaurant.id);
    const offAcc = await createPendingOffer(dbClient, oAcc, rider1.id, { ttlMs: 30_000 });
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      offAcc.offerId,
    ]);

    const oRej = await createReadyOrder(customer.id, restaurant.id);
    const offRej = await createPendingOffer(dbClient, oRej, rider1.id, { ttlMs: 30_000 });
    await dbClient.query(`UPDATE dispatch_offers SET status = 'REJECTED' WHERE id = $1::uuid`, [
      offRej.offerId,
    ]);

    const oCanc = await createReadyOrder(customer.id, restaurant.id);
    const offCanc = await createPendingOffer(dbClient, oCanc, rider1.id, { ttlMs: 30_000 });
    await dbClient.query(
      `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED' WHERE id = $1::uuid`,
      [offCanc.offerId],
    );

    const oComp = await createReadyOrder(customer.id, restaurant.id);
    const offComp = await createPendingOffer(dbClient, oComp, rider1.id, { ttlMs: 30_000 });
    await dbClient.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1::uuid`, [
      offComp.offerId,
    ]);
    await dbClient.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1::uuid`, [oComp]);
    await dbClient.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1::uuid`, [
      offComp.offerId,
    ]);

    // Wait 1.1s so oExp is expired (still PENDING in DB)
    await new Promise((r) => setTimeout(r, 1_100));

    // A2, A3, A9: Exact minimal fields, own offers only, deterministic expires_at ASC ordering
    const listRes = await request(app)
      .get(`/api/riders/${rider1.id}/offers`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toEqual({
      offers: [
        { offer_id: offSooner.offerId, order_id: oSooner },
        { offer_id: offLater.offerId, order_id: oLater },
      ],
    });
    for (const item of (listRes.body as { offers: Array<Record<string, unknown>> }).offers) {
      expect(Object.keys(item).sort()).toEqual(['offer_id', 'order_id']);
    }

    // Read-only guarantee: unswept expired offer remains PENDING in DB
    const expRow = await dbClient.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE order_id = $1::uuid`,
      [oExp],
    );
    expect(expRow.rows[0]?.status).toBe('PENDING');
  });

  it('A10-A20: enforces authentication, RBAC, self-only ownership, UUID validation, and generic 404', async () => {
    const actors = await setupEvalActors(2, 2);
    const rider1 = must(actors.riders[0]);
    const rider2 = must(actors.riders[1]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    const oid = await createReadyOrder(customer.id, restaurant.id);
    const off = await createPendingOffer(dbClient, oid, rider1.id, { ttlMs: 30_000 });

    // Create ADMIN user directly
    const adminId = randomUUID();
    await dbClient.query(
      `INSERT INTO users (id, email, password_hash, role, display_name) VALUES ($1::uuid, $2, 'hash', 'ADMIN', 'Admin')`,
      [adminId, `admin-${adminId.slice(0, 8)}@test.local`],
    );
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const adminToken = await new SignJWT({ role: 'ADMIN' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(adminId)
      .setIssuer(env.JWT_ISSUER)
      .setAudience(env.JWT_AUDIENCE)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secret);

    const expiredRiderToken = await signRiderToken(rider1.id, '-10s');

    // A10-A12: 401 checks
    expect((await request(app).get(`/api/riders/${rider1.id}/offers`)).status).toBe(401);
    expect(
      (
        await request(app)
          .get(`/api/riders/${rider1.id}/offers`)
          .set('Authorization', 'Bearer invalid.jwt.token')
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get(`/api/riders/${rider1.id}/offers`)
          .set('Authorization', `Bearer ${expiredRiderToken}`)
      ).status,
    ).toBe(401);

    // A13-A15: Wrong roles -> 403
    for (const badToken of [customer.token, restaurant.token, adminToken]) {
      expect(
        (
          await request(app)
            .get(`/api/riders/${rider1.id}/offers`)
            .set('Authorization', `Bearer ${badToken}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post(`/api/riders/${rider1.id}/offers/${off.offerId}/accept`)
            .set('Authorization', `Bearer ${badToken}`)
        ).status,
      ).toBe(403);
    }

    // A16-A17: Another rider cannot access or accept rider1's URL or offer
    expect(
      (
        await request(app)
          .get(`/api/riders/${rider1.id}/offers`)
          .set('Authorization', `Bearer ${rider2.token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/offers/${off.offerId}/accept`)
          .set('Authorization', `Bearer ${rider2.token}`)
      ).status,
    ).toBe(403);

    // Rider2 using own URL with rider1's offerId -> generic 404 (no disclosure)
    const crossOfferRes = await request(app)
      .post(`/api/riders/${rider2.id}/offers/${off.offerId}/accept`)
      .set('Authorization', `Bearer ${rider2.token}`);
    expect(crossOfferRes.status).toBe(404);
    expect((crossOfferRes.body as { error: { code: string } }).error.code).toBe('OFFER_NOT_FOUND');

    // A18-A20: Invalid UUIDs -> 400, missing offer -> 404
    expect(
      (
        await request(app)
          .get('/api/riders/not-a-uuid/offers')
          .set('Authorization', `Bearer ${rider1.token}`)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/offers/not-a-uuid/accept`)
          .set('Authorization', `Bearer ${rider1.token}`)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/offers/${randomUUID()}/accept`)
          .set('Authorization', `Bearer ${rider1.token}`)
      ).status,
    ).toBe(404);
  });

  it('A21-A38: atomic acceptance, capacity=2 full reservation acceptance, idempotent replay, and terminal rejections', async () => {
    const actors = await setupEvalActors(1, 2);
    const rider = must(actors.riders[0]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    const o1 = await createReadyOrder(customer.id, restaurant.id);
    const o2 = await createReadyOrder(customer.id, restaurant.id);
    const off1 = await createPendingOffer(dbClient, o1, rider.id, { ttlMs: 30_000 });
    const off2 = await createPendingOffer(dbClient, o2, rider.id, { ttlMs: 30_000 });

    // Rider is at full reserved capacity: reserved=2, active_load=0
    const beforeCap = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider.id],
    );
    expect(beforeCap.rows[0]).toEqual({ reserved: 2, active_load: 0 });

    // A21, A23, A29: Accept first offer with NO body at full reserved capacity
    const acc1 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off1.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acc1.status).toBe(200);
    expect(acc1.headers['cache-control']).toBe('no-store');
    const body1 = acc1.body as {
      offer_id: string;
      order_id: string;
      rider_id: string;
      status: string;
      accepted_at: string;
    };
    expect(body1).toMatchObject({
      offer_id: off1.offerId,
      order_id: o1,
      rider_id: rider.id,
      status: 'ACCEPTED',
    });

    // A22, A30: Accept second offer with empty {} body
    const acc2 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off2.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({});
    expect(acc2.status).toBe(200);

    // A28: reserved=0, active_load=2
    const afterCap = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider.id],
    );
    expect(afterCap.rows[0]).toEqual({ reserved: 0, active_load: 2 });

    // A24, A25, A26, A27: Order stays READY, customer sees rider_id, 1 OFFER_ACCEPTED event, accepted_at < expires_at
    const ordGet = await request(app)
      .get(`/api/orders/${o1}`)
      .set('Authorization', `Bearer ${customer.token}`);
    expect(ordGet.status).toBe(200);
    expect((ordGet.body as { status: string; rider_id: string }).status).toBe('READY');
    expect((ordGet.body as { rider_id: string }).rider_id).toBe(rider.id);

    const evRows = await dbClient.query<{ id: string }>(
      `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_ACCEPTED'`,
      [o1],
    );
    expect(evRows.rows).toHaveLength(1);

    const off1Row = await dbClient.query<{ accepted_at: Date; expires_at: Date }>(
      `SELECT accepted_at, expires_at FROM dispatch_offers WHERE id = $1::uuid`,
      [off1.offerId],
    );
    expect(must(off1Row.rows[0]).accepted_at.getTime()).toBeLessThan(
      must(off1Row.rows[0]).expires_at.getTime(),
    );

    // A31, A32: Idempotent repeat preserves accepted_at and does not duplicate events
    const rep1 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off1.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(rep1.status).toBe(200);
    expect((rep1.body as { accepted_at: string }).accepted_at).toBe(body1.accepted_at);
    expect(
      (
        await dbClient.query(
          `SELECT id FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_ACCEPTED'`,
          [o1],
        )
      ).rows,
    ).toHaveLength(1);

    // A34, A35: Unswept expired offer -> 409 OFFER_EXPIRED; swept expired offer -> 409 OFFER_EXPIRED
    await dbClient.query(`UPDATE riders SET capacity = 3 WHERE id = $1::uuid`, [rider.id]);
    const oExp = await createReadyOrder(customer.id, restaurant.id);
    const offExp = await createPendingOffer(dbClient, oExp, rider.id, { ttlMs: 1_000 });
    await new Promise((r) => setTimeout(r, 1_100));
    const unsweptExpRes = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offExp.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(unsweptExpRes.status).toBe(409);
    expect((unsweptExpRes.body as { error: { code: string } }).error.code).toBe('OFFER_EXPIRED');

    await dbClient.query(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1::uuid`, [
      offExp.offerId,
    ]);
    const sweptExpRes = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offExp.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(sweptExpRes.status).toBe(409);
    expect((sweptExpRes.body as { error: { code: string } }).error.code).toBe('OFFER_EXPIRED');

    // A36, A37: Cancelled and Rejected offers -> 409 OFFER_NOT_ACTIVE
    const oCanc = await createReadyOrder(customer.id, restaurant.id);
    const offCanc = await createPendingOffer(dbClient, oCanc, rider.id, { ttlMs: 30_000 });
    await dbClient.query(
      `UPDATE dispatch_offers SET status = 'CANCELLED', end_reason = 'ORDER_CANCELLED' WHERE id = $1::uuid`,
      [offCanc.offerId],
    );
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider.id}/offers/${offCanc.offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      ).status,
    ).toBe(409);

    const oRej = await createReadyOrder(customer.id, restaurant.id);
    const offRej = await createPendingOffer(dbClient, oRej, rider.id, { ttlMs: 30_000 });
    await dbClient.query(`UPDATE dispatch_offers SET status = 'REJECTED' WHERE id = $1::uuid`, [
      offRej.offerId,
    ]);
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider.id}/offers/${offRej.offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      ).status,
    ).toBe(409);

    // A33 & A38: Complete o1 -> replay acceptance returns 200 COMPLETED without mutating counters
    await request(app)
      .post(`/api/orders/${o1}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });
    await request(app)
      .post(`/api/orders/${o1}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });

    const capBeforeReplay = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider.id],
    );
    const compReplay = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off1.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(compReplay.status).toBe(200);
    expect((compReplay.body as { status: string }).status).toBe('COMPLETED');
    const capAfterReplay = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider.id],
    );
    expect(capAfterReplay.rows[0]).toEqual(capBeforeReplay.rows[0]);

    // A33: Already-accepted offer remains idempotent even after original expires_at passes
    const oPast = await createReadyOrder(customer.id, restaurant.id);
    const offPast = await createPendingOffer(dbClient, oPast, rider.id, { ttlMs: 1_000 });
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider.id}/offers/${offPast.offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      ).status,
    ).toBe(200);
    await new Promise((r) => setTimeout(r, 1_100));
    const pastReplay = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offPast.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(pastReplay.status).toBe(200);
    expect((pastReplay.body as { status: string }).status).toBe('ACCEPTED');

    await assertAllInvariantsHold(dbClient);
  });

  it('A39-A50: location-service failure tolerance, stale location policy, full delivery, cancellation, rollback, and final invariants', async () => {
    const actors = await setupEvalActors(2, 2);
    const rider1 = must(actors.riders[0]);
    const rider2 = must(actors.riders[1]);
    const customer = must(actors.customers[0]);
    const restaurant = must(actors.restaurants[0]);

    const oid = await createReadyOrder(customer.id, restaurant.id);
    const off = await createPendingOffer(dbClient, oid, rider1.id, { ttlMs: 30_000 });

    // A42: Pending (not yet accepted) rider cannot view order details
    expect(
      (await request(app).get(`/api/orders/${oid}`).set('Authorization', `Bearer ${rider1.token}`))
        .status,
    ).toBe(403);

    // A39, A40, A41: Location-service dependency failure & stale location do not block offer discovery or acceptance
    // (Offer repository is PostgreSQL-backed and does not depend on Redis)
    const brokenRedis = new Redis({
      host: '127.0.0.1',
      port: 6399,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
    });
    const brokenRedisRepo = new RiderLocationRepository({
      keyPrefix: redisPrefix,
      redis: brokenRedis,
    });
    const isolatedApp = createApp({
      riderOptions: {
        riderLocationService: new RiderLocationService({ repository: brokenRedisRepo }),
      },
    });
    try {
      expect(
        (
          await request(isolatedApp)
            .get(`/api/riders/${rider1.id}/offers`)
            .set('Authorization', `Bearer ${rider1.token}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(isolatedApp)
            .post(`/api/riders/${rider1.id}/offers/${off.offerId}/accept`)
            .set('Authorization', `Bearer ${rider1.token}`)
        ).status,
      ).toBe(200);
    } finally {
      brokenRedis.disconnect();
    }

    // A43-A46: Assigned rider picks up and delivers; duplicate delivery does not double-release
    expect(
      (await request(app).get(`/api/orders/${oid}`).set('Authorization', `Bearer ${rider2.token}`))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ status: 'PICKED_UP' })
      ).status,
    ).toBe(200);

    // A48: Cancellation after pickup is rejected
    expect(
      (
        await request(app)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${customer.token}`)
          .send({ status: 'CANCELLED', reason: 'too late' })
      ).status,
    ).toBe(409);

    expect(
      (
        await request(app)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ status: 'DELIVERED' })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/orders/${oid}/status`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ status: 'DELIVERED' })
      ).status,
    ).toBe(200);

    const riderAfterDel = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider1.id],
    );
    expect(riderAfterDel.rows[0]).toEqual({ reserved: 0, active_load: 0 });

    // A47: Cancellation before pickup releases accepted assignment & marks refund REQUIRED
    const oCanc = await createReadyOrder(customer.id, restaurant.id);
    const offCanc = await createPendingOffer(dbClient, oCanc, rider1.id, { ttlMs: 30_000 });
    await request(app)
      .post(`/api/riders/${rider1.id}/offers/${offCanc.offerId}/accept`)
      .set('Authorization', `Bearer ${rider1.token}`);
    const cancRes = await request(app)
      .post(`/api/orders/${oCanc}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'CANCELLED', reason: 'changed mind' });
    expect(cancRes.status).toBe(200);
    expect((cancRes.body as { refund_status: string }).refund_status).toBe('REQUIRED');
    expect(
      (
        await dbClient.query<{ reserved: number; active_load: number }>(
          `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
          [rider1.id],
        )
      ).rows[0],
    ).toEqual({ reserved: 0, active_load: 0 });

    // A49: Event insertion failure rolls back acceptance completely
    const oRollback = await createReadyOrder(customer.id, restaurant.id);
    const offRollback = await createPendingOffer(dbClient, oRollback, rider1.id, { ttlMs: 30_000 });
    const faultApp = createApp({
      riderOptions: {
        riderOfferService: new RiderOfferService({
          repository: new RiderOfferRepository({
            faultHooks: {
              onBeforeOfferAcceptEvent: () => Promise.reject(new Error('Simulated event error')),
            },
          }),
        }),
      },
    });
    const faultRes = await request(faultApp)
      .post(`/api/riders/${rider1.id}/offers/${offRollback.offerId}/accept`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(faultRes.status).toBe(500);

    const rolledBackOffer = await dbClient.query<{ status: string; accepted_at: Date | null }>(
      `SELECT status, accepted_at FROM dispatch_offers WHERE id = $1::uuid`,
      [offRollback.offerId],
    );
    expect(rolledBackOffer.rows[0]).toEqual({ status: 'PENDING', accepted_at: null });
    expect(
      (
        await dbClient.query<{ reserved: number; active_load: number }>(
          `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
          [rider1.id],
        )
      ).rows[0],
    ).toEqual({ reserved: 1, active_load: 0 });

    // A50: Direct customer/restaurant/rider sanity & final invariant verification
    const c2 = await createCustomer(dbClient);
    const rest2 = await createRestaurant(dbClient);
    const r2 = await createRider(dbClient, 1, 'ExtraR');
    expect(c2 && rest2 && r2).toBeTruthy();

    // Part 9: Isolated TIMESTAMPTZ(3) storage rounding vs clock_timestamp() precision experiment
    const precisionRes = await dbClient.query<{
      raw_gt: boolean;
      rounded_eq: boolean;
    }>(`
      WITH sample AS (
        SELECT
          '2026-12-24 06:00:00.100400+00'::timestamptz AS accepted_raw,
          '2026-12-24 06:00:00.100450+00'::timestamptz AS expires_raw
      )
      SELECT
        (expires_raw > accepted_raw) AS raw_gt,
        (accepted_raw::timestamptz(3) = expires_raw::timestamptz(3)) AS rounded_eq
      FROM sample
    `);
    expect(precisionRes.rows[0]).toEqual({ raw_gt: true, rounded_eq: true });

    await assertAllInvariantsHold(dbClient);
  });
});
