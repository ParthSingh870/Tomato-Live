import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { requireAuth } from '../../src/middleware/authenticate.js';
import { requireRoles, requireSelfOrAdmin } from '../../src/middleware/authorize.js';
import { jwtService } from '../../src/modules/auth/jwt.service.js';
import { hashPassword } from '../../src/modules/auth/password.service.js';
import type { ErrorResponseBody } from '../../src/shared/types/http.js';
import {
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../database/helpers/test-database.js';

describe('Authentication and RBAC integration (tomato_live_test)', () => {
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

  function createAppWithTestRbacRoutes(customLogger = createLogger({ level: 'silent' })) {
    return createApp({
      logger: customLogger,
      registerTestRoutes: (app) => {
        app.get('/test-rbac/customer', requireAuth, requireRoles('CUSTOMER'), (req, res) => {
          res.status(200).json({ role: req.user?.role });
        });
        app.get('/test-rbac/restaurant', requireAuth, requireRoles('RESTAURANT'), (req, res) => {
          res.status(200).json({ role: req.user?.role });
        });
        app.get('/test-rbac/rider', requireAuth, requireRoles('RIDER'), (req, res) => {
          res.status(200).json({ role: req.user?.role });
        });
        app.get('/test-rbac/admin', requireAuth, requireRoles('ADMIN'), (req, res) => {
          res.status(200).json({ role: req.user?.role });
        });
        app.get(
          '/test-rbac/users/:userId',
          requireAuth,
          requireSelfOrAdmin((req) =>
            typeof req.params['userId'] === 'string' ? req.params['userId'] : undefined,
          ),
          (req, res) => {
            res.status(200).json({ target: req.params['userId'] });
          },
        );
      },
    });
  }

  it('rejects missing authorization header and invalid bearer formats with 401', async () => {
    const app = createAppWithTestRbacRoutes();

    const missingRes = await request(app).get('/api/auth/me');
    expect(missingRes.status).toBe(401);
    expect((missingRes.body as ErrorResponseBody).error.code).toBe('UNAUTHORIZED');

    const badFormatRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Basic abcdef');
    expect(badFormatRes.status).toBe(401);
    expect((badFormatRes.body as ErrorResponseBody).error.code).toBe('UNAUTHORIZED');

    const emptyBearerRes = await request(app).get('/api/auth/me').set('Authorization', 'Bearer   ');
    expect(emptyBearerRes.status).toBe(401);
    expect((emptyBearerRes.body as ErrorResponseBody).error.code).toBe('UNAUTHORIZED');

    const multiSegmentRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer tokenOne tokenTwo');
    expect(multiSegmentRes.status).toBe(401);
    expect((multiSegmentRes.body as ErrorResponseBody).error.code).toBe('UNAUTHORIZED');
  });

  it('supports case-insensitive Bearer schemes (Bearer, bearer, BEARER)', async () => {
    const prisma = getPrismaClient();
    const app = createAppWithTestRbacRoutes();
    const customer = await prisma.user.create({
      data: { role: 'CUSTOMER', displayName: 'Case Test Customer', isEval: false },
    });
    const token = await jwtService.signToken({ sub: customer.id, role: 'CUSTOMER' });

    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      const res = await request(app).get('/api/auth/me').set('Authorization', `${scheme} ${token}`);
      expect(res.status).toBe(200);
      expect((res.body as { id: string }).id).toBe(customer.id);
    }
  });

  it('rejects nonexistent user and token role inconsistent with database identity', async () => {
    const prisma = getPrismaClient();
    const app = createAppWithTestRbacRoutes();

    const ghostToken = await jwtService.signToken({ sub: randomUUID(), role: 'CUSTOMER' });
    const ghostRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${ghostToken}`);
    expect(ghostRes.status).toBe(401);
    expect((ghostRes.body as ErrorResponseBody).error.code).toBe('INVALID_TOKEN');

    const customer = await prisma.user.create({
      data: { role: 'CUSTOMER', displayName: 'Real Customer', isEval: false },
    });
    const forgedRoleToken = await jwtService.signToken({ sub: customer.id, role: 'ADMIN' });
    const mismatchRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${forgedRoleToken}`);
    expect(mismatchRes.status).toBe(401);
    expect((mismatchRes.body as ErrorResponseBody).error.code).toBe('INVALID_TOKEN');
  });

  it('enforces role-based and self-or-admin authorization for CUSTOMER, RESTAURANT, RIDER, and ADMIN', async () => {
    const prisma = getPrismaClient();
    const app = createAppWithTestRbacRoutes();

    const [customer, restaurant, rider, admin] = await Promise.all([
      prisma.user.create({ data: { role: 'CUSTOMER', displayName: 'Cust 1', isEval: false } }),
      prisma.user.create({ data: { role: 'RESTAURANT', displayName: 'Rest 1', isEval: false } }),
      prisma.user.create({ data: { role: 'RIDER', displayName: 'Rider 1', isEval: false } }),
      prisma.user.create({ data: { role: 'ADMIN', displayName: 'Admin 1', isEval: false } }),
    ]);

    const [custToken, restToken, riderToken, adminToken] = await Promise.all([
      jwtService.signToken({ sub: customer.id, role: 'CUSTOMER' }),
      jwtService.signToken({ sub: restaurant.id, role: 'RESTAURANT' }),
      jwtService.signToken({ sub: rider.id, role: 'RIDER' }),
      jwtService.signToken({ sub: admin.id, role: 'ADMIN' }),
    ]);

    // Valid role access
    expect(
      (await request(app).get('/test-rbac/customer').set('Authorization', `Bearer ${custToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get('/test-rbac/restaurant').set('Authorization', `Bearer ${restToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get('/test-rbac/rider').set('Authorization', `Bearer ${riderToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get('/test-rbac/admin').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(200);

    // Unauthorized role rejected (403)
    const forbiddenRes = await request(app)
      .get('/test-rbac/admin')
      .set('Authorization', `Bearer ${custToken}`);
    expect(forbiddenRes.status).toBe(403);
    expect((forbiddenRes.body as ErrorResponseBody).error.code).toBe('FORBIDDEN');

    // Cross-user access rejected (403), self allowed (200), admin allowed (200)
    const selfRes = await request(app)
      .get(`/test-rbac/users/${customer.id}`)
      .set('Authorization', `Bearer ${custToken}`);
    expect(selfRes.status).toBe(200);

    const crossRes = await request(app)
      .get(`/test-rbac/users/${rider.id}`)
      .set('Authorization', `Bearer ${custToken}`);
    expect(crossRes.status).toBe(403);
    expect((crossRes.body as ErrorResponseBody).error.code).toBe('FORBIDDEN');

    const adminOverrideRes = await request(app)
      .get(`/test-rbac/users/${customer.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminOverrideRes.status).toBe(200);
  });

  it('handles login credentials, /api/auth/me safe response, and excludes tokens/hashes from logs', async () => {
    const prisma = getPrismaClient();
    const passwordHash = await hashPassword('DemoSecret123!');
    const user = await prisma.user.create({
      data: {
        role: 'CUSTOMER',
        email: 'demo.customer@tomato.local',
        passwordHash,
        displayName: 'Demo Customer',
        isEval: false,
      },
    });

    const logChunks: string[] = [];
    const memoryStream = new Writable({
      write(chunk: Buffer | string, _enc, cb) {
        logChunks.push(chunk.toString());
        cb();
      },
    });
    const app = createAppWithTestRbacRoutes(
      createLogger({ level: 'info', destination: memoryStream }),
    );

    // Invalid credentials -> 401
    const badLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'demo.customer@tomato.local', password: 'WrongPassword!' });
    expect(badLogin.status).toBe(401);
    expect((badLogin.body as ErrorResponseBody).error.code).toBe('INVALID_CREDENTIALS');

    // Valid credentials -> 200 without passwordHash
    const goodLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'demo.customer@tomato.local', password: 'DemoSecret123!' });
    expect(goodLogin.status).toBe(200);
    const loginBody = goodLogin.body as {
      token: string;
      user: { id: string; role: string; display_name: string };
    };
    expect(loginBody.user).toEqual({
      id: user.id,
      role: 'CUSTOMER',
      display_name: 'Demo Customer',
    });
    expect(JSON.stringify(loginBody)).not.toContain('passwordHash');
    expect(JSON.stringify(loginBody)).not.toContain(passwordHash);

    const token = loginBody.token;
    const meRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body).toEqual({
      id: user.id,
      role: 'CUSTOMER',
      display_name: 'Demo Customer',
    });

    const logs = logChunks.join('\n');
    expect(logs).not.toContain(token);
    expect(logs).not.toContain('DemoSecret123!');
    expect(logs).not.toContain(passwordHash);
  });
});
