import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { PrismaClient } from '../../generated/prisma/client.js';

export interface PrismaClientBundle {
  prisma: PrismaClient;
  pool: Pool;
}

let singletonBundle: PrismaClientBundle | null = null;

export function createPrismaClient(
  connectionString: string = env.DATABASE_URL,
  poolMax: number = env.DATABASE_POOL_MAX,
): PrismaClientBundle {
  const pool = new Pool({
    connectionString,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
  });

  pool.on('error', (err: Error) => {
    logger.warn({ errName: err.name }, 'PostgreSQL pool background error');
  });

  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  return { prisma, pool };
}

export function getPrismaClient(): PrismaClient {
  if (!singletonBundle) {
    singletonBundle = createPrismaClient();
  }
  return singletonBundle.prisma;
}

export async function closePrismaClient(): Promise<void> {
  if (!singletonBundle) {
    return;
  }

  const { prisma, pool } = singletonBundle;
  singletonBundle = null;

  await prisma.$disconnect();
  await pool.end();
}
