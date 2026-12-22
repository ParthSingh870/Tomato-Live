import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedAdmin } from '../../scripts/seed-admin.js';
import { closePrismaClient, getPrismaClient } from '../../src/infrastructure/database/prisma.js';
import { hashPassword, verifyPassword } from '../../src/modules/auth/password.service.js';
import { openTestClient, truncateTestTables } from '../database/helpers/test-database.js';

describe('seedAdmin script verification (tomato_live_test)', () => {
  let dbClient: Client;

  beforeAll(async () => {
    dbClient = await openTestClient();
  });

  afterAll(async () => {
    await dbClient.end();
    await closePrismaClient();
  });

  beforeEach(async () => {
    await truncateTestTables(dbClient);
  });

  it('creates an ADMIN, is idempotent on existing ADMIN, and refuses to promote a non-admin', async () => {
    const created = await seedAdmin({
      email: 'admin.test@tomato.local',
      password: 'TestAdminPassword123!',
      displayName: 'Test Admin',
      nodeEnv: 'test',
    });
    expect(created.action).toBe('created');
    expect(created.role).toBe('ADMIN');

    const prisma = getPrismaClient();
    const dbUser = await prisma.user.findUnique({ where: { id: created.id } });
    expect(dbUser?.passwordHash).toBeTruthy();
    expect(await verifyPassword('TestAdminPassword123!', dbUser?.passwordHash ?? '')).toBe(true);

    // Safe no-op on existing ADMIN
    const noop = await seedAdmin({
      email: 'ADMIN.TEST@tomato.local',
      password: 'TestAdminPassword123!',
      nodeEnv: 'test',
    });
    expect(noop.action).toBe('noop_existing_admin');
    expect(noop.id).toBe(created.id);

    // Existing non-admin with same email -> explicit failure, no promotion
    await prisma.user.create({
      data: {
        role: 'CUSTOMER',
        email: 'customer.existing@tomato.local',
        passwordHash: await hashPassword('CustomerPass123!'),
        displayName: 'Existing Customer',
        isEval: false,
      },
    });

    await expect(
      seedAdmin({
        email: 'customer.existing@tomato.local',
        password: 'SomePassword123!',
        nodeEnv: 'test',
      }),
    ).rejects.toThrow(/already exists with role CUSTOMER/);

    const stillCustomer = await prisma.user.findUnique({
      where: { email: 'customer.existing@tomato.local' },
    });
    expect(stillCustomer?.role).toBe('CUSTOMER');
  });

  it('enforces production guard and credential validation', async () => {
    await expect(
      seedAdmin({
        email: 'admin@tomato.local',
        password: 'StrongPassword123!',
        nodeEnv: 'production',
        allowProdSeed: false,
      }),
    ).rejects.toThrow(/Refusing to run seed-admin in production/);

    await expect(
      seedAdmin({
        email: 'not-an-email',
        password: 'StrongPassword123!',
        nodeEnv: 'test',
      }),
    ).rejects.toThrow(/Invalid admin seed credentials/);
  });
});
