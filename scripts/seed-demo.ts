import { pathToFileURL } from 'node:url';
import { env } from '../src/config/env.js';
import type { UserRole } from '../src/shared/types/auth.js';
import { closePrismaClient, getPrismaClient } from '../src/infrastructure/database/prisma.js';
import { hashPassword } from '../src/modules/auth/password.service.js';

export interface SeedDemoResult {
  customerId: string;
  restaurantId: string;
  menuItemsCount: number;
  riderId: string;
}

/**
 * Idempotently seeds synthetic non-admin demo accounts (CUSTOMER, RESTAURANT + 3 menu items, RIDER)
 * using credentials supplied via environment variables (never hardcoded in source).
 */
export async function seedDemo(options?: {
  password?: string;
  nodeEnv?: string;
  allowProdSeed?: boolean;
}): Promise<SeedDemoResult> {
  const nodeEnv = options?.nodeEnv ?? env.NODE_ENV;
  if (nodeEnv === 'production' && !options?.allowProdSeed) {
    throw new Error('Refusing to run seed-demo in production without ALLOW_PROD_SEED=true');
  }

  const rawPassword = options?.password ?? process.env['DEMO_USER_PASSWORD'] ?? '';
  if (rawPassword.length < 12) {
    throw new Error('DEMO_USER_PASSWORD must be provided and at least 12 characters long');
  }

  const prisma = getPrismaClient();
  const passwordHash = await hashPassword(rawPassword);

  const customerEmail = 'demo.customer@tomato-live.local';
  const restaurantEmail = 'demo.restaurant@tomato-live.local';
  const riderEmail = 'demo.rider@tomato-live.local';

  async function upsertRoleUser(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    email: string,
    role: UserRole,
    displayName: string,
  ): Promise<{ id: string }> {
    const existing = await tx.user.findUnique({
      where: { email },
      select: { id: true, role: true },
    });
    if (existing && existing.role !== role) {
      throw new Error(
        `Refusing to overwrite existing account ${email} with role ${existing.role} as ${role}`,
      );
    }
    return tx.user.upsert({
      where: { email },
      update: { passwordHash, displayName, isEval: false },
      create: {
        role,
        email,
        passwordHash,
        displayName,
        isEval: false,
      },
      select: { id: true },
    });
  }

  return prisma.$transaction(
    async (tx) => {
      const customerUser = await upsertRoleUser(tx, customerEmail, 'CUSTOMER', 'Demo Customer');
      await tx.customer.upsert({
        where: { id: customerUser.id },
        update: { homeLat: 25.612, homeLng: 85.123 },
        create: {
          id: customerUser.id,
          role: 'CUSTOMER',
          homeLat: 25.612,
          homeLng: 85.123,
        },
      });

      const restaurantUser = await upsertRoleUser(
        tx,
        restaurantEmail,
        'RESTAURANT',
        'Demo Kitchen',
      );
      const restaurant = await tx.restaurant.upsert({
        where: { id: restaurantUser.id },
        update: {
          name: 'Demo Spice Kitchen',
          lat: 25.61,
          lng: 85.12,
          avgPrepMinutes: 15,
        },
        create: {
          id: restaurantUser.id,
          role: 'RESTAURANT',
          name: 'Demo Spice Kitchen',
          lat: 25.61,
          lng: 85.12,
          avgPrepMinutes: 15,
        },
        select: { id: true },
      });

      const existingItems = await tx.menuItem.findMany({
        where: { restaurantId: restaurant.id },
        select: { id: true },
      });
      let menuItemsCount = existingItems.length;
      if (menuItemsCount === 0) {
        await tx.menuItem.createMany({
          data: [
            {
              restaurantId: restaurant.id,
              name: 'Paneer Tikka Bowl',
              pricePaise: 24900,
              isAvailable: true,
            },
            {
              restaurantId: restaurant.id,
              name: 'Masala Dosa Combo',
              pricePaise: 17900,
              isAvailable: true,
            },
            {
              restaurantId: restaurant.id,
              name: 'Mango Lassi',
              pricePaise: 8900,
              isAvailable: true,
            },
          ],
        });
        menuItemsCount = 3;
      }

      const riderUser = await upsertRoleUser(tx, riderEmail, 'RIDER', 'Demo Rider');
      const rider = await tx.rider.upsert({
        where: { id: riderUser.id },
        update: { capacity: 2 },
        create: {
          id: riderUser.id,
          role: 'RIDER',
          capacity: 2,
        },
        select: { id: true },
      });

      return {
        customerId: customerUser.id,
        restaurantId: restaurant.id,
        menuItemsCount,
        riderId: rider.id,
      };
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}

async function main(): Promise<void> {
  const allowProdSeed = process.env['ALLOW_PROD_SEED'] === 'true';
  const result = await seedDemo({ allowProdSeed });
  console.log(JSON.stringify(result, null, 2));
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main()
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : 'Demo seed failed');
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePrismaClient();
    });
}
