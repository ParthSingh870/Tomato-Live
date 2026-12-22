import { pathToFileURL } from 'node:url';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { closePrismaClient, getPrismaClient } from '../src/infrastructure/database/prisma.js';
import { loginBodySchema } from '../src/modules/auth/auth.schemas.js';
import { hashPassword } from '../src/modules/auth/password.service.js';

export interface SeedAdminInput {
  email: string;
  password: string;
  displayName?: string;
  nodeEnv?: string;
  allowProdSeed?: boolean;
}

export interface SeedAdminResult {
  action: 'created' | 'noop_existing_admin';
  id: string;
  role: 'ADMIN';
}

export async function seedAdmin(input: SeedAdminInput): Promise<SeedAdminResult> {
  const nodeEnv = input.nodeEnv ?? env.NODE_ENV;
  if (nodeEnv === 'production' && !input.allowProdSeed) {
    throw new Error('Refusing to run seed-admin in production without ALLOW_PROD_SEED=true');
  }

  const parsed = loginBodySchema.safeParse({
    email: input.email.trim().toLowerCase(),
    password: input.password,
  });

  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => i.message).join('; ');
    throw new Error(`Invalid admin seed credentials: ${details}`);
  }

  const normalizedEmail = parsed.data.email;
  const displayName = input.displayName?.trim() || 'Tomato Admin';
  const prisma = getPrismaClient();

  const existing = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true, role: true },
  });

  if (existing) {
    if (existing.role === 'ADMIN') {
      return { action: 'noop_existing_admin', id: existing.id, role: 'ADMIN' };
    }
    throw new Error(
      `Refusing to seed admin: account with this email already exists with role ${existing.role}`,
    );
  }

  const passwordHash = await hashPassword(parsed.data.password);
  const created = await prisma.user.create({
    data: {
      role: 'ADMIN',
      email: normalizedEmail,
      passwordHash,
      displayName,
      isEval: false,
    },
    select: { id: true, role: true },
  });

  return { action: 'created', id: created.id, role: 'ADMIN' };
}

async function main(): Promise<void> {
  const email = process.env['SEED_ADMIN_EMAIL'] ?? '';
  const password = process.env['SEED_ADMIN_PASSWORD'] ?? '';
  const displayName = process.env['SEED_ADMIN_NAME'] ?? 'Tomato Admin';
  const allowProdSeed = process.env['ALLOW_PROD_SEED'] === 'true';

  const result = await seedAdmin({
    email,
    password,
    displayName,
    allowProdSeed,
  });

  if (result.action === 'noop_existing_admin') {
    logger.info({ id: result.id, role: result.role }, 'Seed admin account already exists');
  } else {
    logger.info({ id: result.id, role: result.role }, 'Created seed admin account');
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  main()
    .catch((err: unknown) => {
      logger.error(
        { errMessage: err instanceof Error ? err.message : 'Seed failed' },
        'Admin seed failed',
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePrismaClient();
    });
}
