import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { jwtService } from '../../src/modules/auth/jwt.service.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import {
  createEvaluationActors,
  EVAL_DEFAULT_MENU_ITEMS,
  samplePointWithinRadius,
} from '../../src/modules/evaluation/evaluation.service.js';
import type { ErrorResponseBody } from '../../src/shared/types/http.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';

const uuidSchema = z.uuid();

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

describe('POST /api/eval/actors integration (tomato_live_test)', () => {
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

  it('returns 404 when disabled by default or explicitly false', async () => {
    const defaultApp = createApp();
    const resDefault = await request(defaultApp)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    expect(resDefault.status).toBe(404);

    const disabledApp = createApp({ evalOptions: { enableEvalActors: false } });
    const resDisabled = await request(disabledApp)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    expect(resDisabled.status).toBe(404);

    const prisma = getPrismaClient();
    expect(await prisma.user.count()).toBe(0);
  });

  it('validates counts, coordinates, capacity, resource limits, rejects protected fields, and strips harmless metadata', async () => {
    const app = createApp({
      evalOptions: {
        enableEvalActors: true,
        limits: { maxRiders: 100, maxRestaurants: 10, maxCustomers: 300 },
      },
    });

    const invalidPayloads: Array<Record<string, unknown>> = [
      {
        riders: -1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        rider_capacity: 2,
      },
      {
        riders: 1.5,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        rider_capacity: 2,
      },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 95, lng: 85.1 }, rider_capacity: 2 },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 185 }, rider_capacity: 2 },
      {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        rider_capacity: 0,
      },
      {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        rider_capacity: 11,
      },
      {
        riders: 101,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        rider_capacity: 2,
      },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 85.1 }, admins: 1 },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 85.1 }, admin: true },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 85.1 }, isAdmin: true },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 85.1 }, role: 'ADMIN' },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 85.1 }, roles: ['ADMIN'] },
      {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        passwordHash: 'x',
      },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.6, lng: 85.1 }, isEval: false },
      {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.6, lng: 85.1 },
        permissions: ['*'],
      },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app).post('/api/eval/actors').send(payload);
      expect(res.status).toBe(400);
      expect((res.body as ErrorResponseBody).error.code).toBe('VALIDATION_ERROR');
    }

    // Harmless unknown metadata stripped and rider_capacity defaults to 2 when omitted
    const compatibleRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 0,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        harmlessMeta: 'sim-run-1',
      });
    expect(compatibleRes.status).toBe(201);
    const body = compatibleRes.body as EvalActorsResponse;
    expect(must(body.riders[0]).capacity).toBe(2);

    // Zero restaurants -> zero menu items
    const prisma = getPrismaClient();
    expect(await prisma.menuItem.count()).toBe(0);
  });

  it('rolls back all records on token generation, profile insert, and menu insert failures', async () => {
    const prisma = getPrismaClient();

    // 1. Injected token generation failure -> 0 records created
    await expect(
      createEvaluationActors(
        {
          riders: 2,
          restaurants: 1,
          customers: 2,
          near: { lat: 25.61, lng: 85.12 },
          rider_capacity: 2,
        },
        {
          jwt: {
            signToken: () => Promise.reject(new Error('Injected JWT signing failure')),
            verifyToken: jwtService.verifyToken,
          },
        },
      ),
    ).rejects.toThrow(/Injected JWT signing failure/);
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.menuItem.count()).toBe(0);

    // 2. Mid-transaction profile insertion failure -> complete rollback
    const failProfileApp = createApp({
      evalOptions: {
        enableEvalActors: true,
        serviceDeps: {
          faultInjector: {
            afterUsersInsert: () => Promise.reject(new Error('Injected profile insert failure')),
          },
        },
      },
    });
    const profileFailRes = await request(failProfileApp)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    expect(profileFailRes.status).toBe(500);
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.rider.count()).toBe(0);
    expect(await prisma.restaurant.count()).toBe(0);
    expect(await prisma.customer.count()).toBe(0);
    expect(await prisma.menuItem.count()).toBe(0);

    // 3. Menu insertion failure -> complete rollback of users, profiles, and menu items
    const failMenuApp = createApp({
      evalOptions: {
        enableEvalActors: true,
        serviceDeps: {
          faultInjector: {
            afterProfilesInsert: () => Promise.reject(new Error('Injected menu insert failure')),
          },
        },
      },
    });
    const menuFailRes = await request(failMenuApp)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });
    expect(menuFailRes.status).toBe(500);
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.rider.count()).toBe(0);
    expect(await prisma.restaurant.count()).toBe(0);
    expect(await prisma.customer.count()).toBe(0);
    expect(await prisma.menuItem.count()).toBe(0);
  });

  it('verifies 2D geographical distribution, determinism under fixed seed, and pole/dateline boundaries', async () => {
    const near = { lat: 25.61, lng: 85.12 };
    const r1 = await createEvaluationActors(
      { riders: 0, restaurants: 10, customers: 300, near, rider_capacity: 2 },
      { seed: 123456, radiusMeters: 2_000 },
    );
    const prisma = getPrismaClient();

    const dbRestaurants = await prisma.restaurant.findMany({
      where: { id: { in: r1.restaurants.map((r) => r.id) } },
    });
    const firstRestaurant = dbRestaurants.find((r) => r.id === r1.restaurants[0]?.id);
    expect(firstRestaurant?.lat).toBe(25.61);
    expect(firstRestaurant?.lng).toBe(85.12);

    const dbCustomers = await prisma.customer.findMany({
      where: { id: { in: r1.customers.map((c) => c.id) } },
    });
    const distinctCoords = new Set(
      dbCustomers.map((c) => `${String(c.homeLat)},${String(c.homeLng)}`),
    );
    const distinctRatio = distinctCoords.size / dbCustomers.length;
    expect(distinctRatio).toBeGreaterThanOrEqual(0.95);

    for (const c of dbCustomers) {
      const dist = haversineMeters(near.lat, near.lng, c.homeLat, c.homeLng);
      expect(dist).toBeLessThanOrEqual(2_015); // 2000m + coordinate rounding tolerance
    }

    // Deterministic under fixed seed
    await truncateTestTables(dbClient);
    const d1 = await createEvaluationActors(
      { riders: 0, restaurants: 2, customers: 5, near, rider_capacity: 2 },
      { seed: 999 },
    );
    const d1Customers = await prisma.customer.findMany({ orderBy: { homeLat: 'asc' } });
    await truncateTestTables(dbClient);
    const d2 = await createEvaluationActors(
      { riders: 0, restaurants: 2, customers: 5, near, rider_capacity: 2 },
      { seed: 999 },
    );
    const d2Customers = await prisma.customer.findMany({ orderBy: { homeLat: 'asc' } });
    expect(d1.customers.length).toBe(d2.customers.length);
    expect(d1Customers.map((c) => [c.homeLat, c.homeLng])).toEqual(
      d2Customers.map((c) => [c.homeLat, c.homeLng]),
    );

    // Pole and dateline boundary handling (no NaN / division by zero)
    let state = 42;
    const rng = () => {
      state = (1664525 * state + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    const polePoint = samplePointWithinRadius({ lat: 89.995, lng: 179.995 }, 2_000, rng);
    expect(Number.isFinite(polePoint.lat)).toBe(true);
    expect(Number.isFinite(polePoint.lng)).toBe(true);
    expect(polePoint.lat).toBeGreaterThanOrEqual(-90);
    expect(polePoint.lat).toBeLessThanOrEqual(90);
    expect(polePoint.lng).toBeGreaterThanOrEqual(-180);
    expect(polePoint.lng).toBeLessThanOrEqual(180);
  });

  it('verifies full 410-actor + 30-menu-item evaluation payload, JWTs, DB records, and /api/auth/me', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });

    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 100,
        restaurants: 10,
        customers: 300,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      });

    expect(res.status).toBe(201);
    const body = res.body as EvalActorsResponse;
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(body.riders).toHaveLength(100);
    expect(body.restaurants).toHaveLength(10);
    expect(body.customers).toHaveLength(300);

    const allIds = [
      ...body.riders.map((r) => r.id),
      ...body.restaurants.map((r) => r.id),
      ...body.customers.map((c) => c.id),
    ];
    expect(new Set(allIds).size).toBe(410);
    for (const id of allIds) {
      expect(uuidSchema.safeParse(id).success).toBe(true);
    }

    // Verify all 410 JWTs
    await Promise.all([
      ...body.riders.map(async (r) => {
        expect(r.capacity).toBe(2);
        const claims = await jwtService.verifyToken(r.token);
        expect(claims.sub).toBe(r.id);
        expect(claims.role).toBe('RIDER');
      }),
      ...body.restaurants.map(async (r) => {
        const claims = await jwtService.verifyToken(r.token);
        expect(claims.sub).toBe(r.id);
        expect(claims.role).toBe('RESTAURANT');
      }),
      ...body.customers.map(async (c) => {
        const claims = await jwtService.verifyToken(c.token);
        expect(claims.sub).toBe(c.id);
        expect(claims.role).toBe('CUSTOMER');
      }),
    ]);

    const prisma = getPrismaClient();
    const [dbUsers, dbRiders, dbRestaurants, dbCustomers, dbMenuItems] = await Promise.all([
      prisma.user.findMany(),
      prisma.rider.findMany(),
      prisma.restaurant.findMany(),
      prisma.customer.findMany(),
      prisma.menuItem.findMany(),
    ]);

    expect(dbUsers).toHaveLength(410);
    expect(dbUsers.every((u) => u.isEval && u.passwordHash === null && u.role !== 'ADMIN')).toBe(
      true,
    );
    expect(dbRiders).toHaveLength(100);
    expect(dbRiders.every((r) => r.capacity === 2 && r.reserved === 0 && r.activeLoad === 0)).toBe(
      true,
    );
    expect(dbRestaurants).toHaveLength(10);
    expect(dbCustomers).toHaveLength(300);
    expect(dbMenuItems).toHaveLength(30);

    // 3 distinct items per restaurant with exact paise pricing
    for (const rest of dbRestaurants) {
      const items = dbMenuItems.filter((m) => m.restaurantId === rest.id);
      expect(items).toHaveLength(3);
      expect(items.map((m) => [m.name, m.pricePaise]).sort()).toEqual(
        EVAL_DEFAULT_MENU_ITEMS.map((m) => [m.name, m.pricePaise]).sort(),
      );
    }

    // Representative HTTP /api/auth/me calls for all 3 roles
    const custMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${must(body.customers[0]).token}`);
    expect(custMe.status).toBe(200);
    expect((custMe.body as { role: string }).role).toBe('CUSTOMER');

    const restMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${must(body.restaurants[0]).token}`);
    expect(restMe.status).toBe(200);
    expect((restMe.body as { role: string }).role).toBe('RESTAURANT');

    const riderMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${must(body.riders[0]).token}`);
    expect(riderMe.status).toBe(200);
    expect((riderMe.body as { role: string }).role).toBe('RIDER');
  });

  it('handles simultaneous POST /api/eval/actors requests without overwriting records or duplicating menu items', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });

    const requests = [
      {
        riders: 4,
        restaurants: 2,
        customers: 6,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      },
      {
        riders: 5,
        restaurants: 3,
        customers: 7,
        near: { lat: 25.62, lng: 85.13 },
        rider_capacity: 3,
      },
      {
        riders: 3,
        restaurants: 1,
        customers: 5,
        near: { lat: 25.6, lng: 85.11 },
        rider_capacity: 2,
      },
    ];

    const responses = await Promise.all(
      requests.map((payload) => request(app).post('/api/eval/actors').send(payload)),
    );

    const allActorIds: string[] = [];
    for (let i = 0; i < responses.length; i++) {
      const res = must(responses[i]);
      const reqPayload = must(requests[i]);
      expect(res.status).toBe(201);
      const body = res.body as EvalActorsResponse;
      expect(body.riders).toHaveLength(reqPayload.riders);
      expect(body.restaurants).toHaveLength(reqPayload.restaurants);
      expect(body.customers).toHaveLength(reqPayload.customers);

      for (const r of body.riders) {
        const claims = await jwtService.verifyToken(r.token);
        expect(claims.sub).toBe(r.id);
        expect(claims.role).toBe('RIDER');
        allActorIds.push(r.id);
      }
      for (const r of body.restaurants) {
        const claims = await jwtService.verifyToken(r.token);
        expect(claims.sub).toBe(r.id);
        expect(claims.role).toBe('RESTAURANT');
        allActorIds.push(r.id);
      }
      for (const c of body.customers) {
        const claims = await jwtService.verifyToken(c.token);
        expect(claims.sub).toBe(c.id);
        expect(claims.role).toBe('CUSTOMER');
        allActorIds.push(c.id);
      }
    }

    // 12 riders + 6 restaurants + 18 customers = 36 unique actors
    expect(new Set(allActorIds).size).toBe(36);

    const prisma = getPrismaClient();
    const [users, riders, restaurants, customers, menuItems] = await Promise.all([
      prisma.user.findMany(),
      prisma.rider.findMany(),
      prisma.restaurant.findMany(),
      prisma.customer.findMany(),
      prisma.menuItem.findMany(),
    ]);

    expect(users).toHaveLength(36);
    expect(users.every((u) => u.isEval && u.role !== 'ADMIN')).toBe(true);
    expect(riders).toHaveLength(12);
    expect(restaurants).toHaveLength(6);
    expect(customers).toHaveLength(18);
    expect(menuItems).toHaveLength(18); // 6 restaurants * 3 menu items each

    for (const rest of restaurants) {
      const items = menuItems.filter((m) => m.restaurantId === rest.id);
      expect(items).toHaveLength(3);
      expect(new Set(items.map((m) => m.name)).size).toBe(3);
    }
  });
});
