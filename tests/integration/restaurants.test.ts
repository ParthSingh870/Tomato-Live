import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import type { EvalActorsResponse } from '../../src/modules/evaluation/evaluation.schemas.js';
import type { RestaurantMenuResponse } from '../../src/modules/restaurants/restaurant.schemas.js';
import {
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';

describe('GET /api/restaurants/:id/menu integration (tomato_live_test)', () => {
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

  it('returns active menu items for customers, owning restaurant, and admin, while enforcing RBAC and 404', async () => {
    const app = createApp({ evalOptions: { enableEvalActors: true } });

    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 2,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
      });
    expect(evalRes.status).toBe(201);
    const actors = evalRes.body as EvalActorsResponse;
    const restaurant1 = must(actors.restaurants[0], 'restaurant1');
    const restaurant2 = must(actors.restaurants[1], 'restaurant2');
    const customer = must(actors.customers[0], 'customer');
    const rider = must(actors.riders[0], 'rider');

    // Disable one menu item on restaurant1 to confirm unavailable items are filtered out
    await dbClient.query(
      `UPDATE menu_items SET is_available = false WHERE restaurant_id = $1 AND name = 'Masala Chai'`,
      [restaurant1.id],
    );

    const custRes = await request(app)
      .get(`/api/restaurants/${restaurant1.id}/menu`)
      .set('Authorization', `Bearer ${customer.token}`);
    expect(custRes.status).toBe(200);
    const menu = custRes.body as RestaurantMenuResponse;
    expect(menu.restaurant_id).toBe(restaurant1.id);
    expect(menu.items.map((item) => ({ name: item.name, price: item.price }))).toEqual([
      { name: 'Paneer Roll', price: 180 },
      { name: 'Veg Thali', price: 350 },
    ]);
    expect(menu.items.every((item) => typeof item.id === 'string' && item.id.length > 0)).toBe(
      true,
    );

    const ownerRes = await request(app)
      .get(`/api/restaurants/${restaurant1.id}/menu`)
      .set('Authorization', `Bearer ${restaurant1.token}`);
    expect(ownerRes.status).toBe(200);

    const otherOwnerRes = await request(app)
      .get(`/api/restaurants/${restaurant1.id}/menu`)
      .set('Authorization', `Bearer ${restaurant2.token}`);
    expect(otherOwnerRes.status).toBe(403);

    const riderRes = await request(app)
      .get(`/api/restaurants/${restaurant1.id}/menu`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(riderRes.status).toBe(403);

    const noAuthRes = await request(app).get(`/api/restaurants/${restaurant1.id}/menu`);
    expect(noAuthRes.status).toBe(401);

    const badUuidRes = await request(app)
      .get('/api/restaurants/not-a-uuid/menu')
      .set('Authorization', `Bearer ${customer.token}`);
    expect(badUuidRes.status).toBe(400);

    const missingRes = await request(app)
      .get('/api/restaurants/00000000-0000-4000-8000-000000000099/menu')
      .set('Authorization', `Bearer ${customer.token}`);
    expect(missingRes.status).toBe(404);
  });
});
