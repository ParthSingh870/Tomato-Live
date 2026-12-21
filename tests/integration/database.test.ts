import { afterAll, describe, expect, it } from 'vitest';
import { checkDatabaseHealth } from '../../src/infrastructure/database/database-health.js';
import {
  closePrismaClient,
  createPrismaClient,
  getPrismaClient,
} from '../../src/infrastructure/database/prisma.js';

describe('PostgreSQL infrastructure integration', () => {
  afterAll(async () => {
    await closePrismaClient();
  });

  it('connects to PostgreSQL and executes SELECT 1', async () => {
    const prisma = getPrismaClient();
    const rows = await prisma.$queryRaw<Array<{ result: number }>>`SELECT 1 AS result`;

    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.result)).toBe(1);
  });

  it('reports database health as up when PostgreSQL is reachable', async () => {
    const status = await checkDatabaseHealth();
    expect(status).toBe('up');
  });

  it('handles database connection errors safely without throwing', async () => {
    const badBundle = createPrismaClient(
      'postgresql://invalid:invalid@127.0.0.1:59999/nonexistent',
    );
    try {
      const status = await checkDatabaseHealth({
        queryFn: () => badBundle.prisma.$queryRaw`SELECT 1`,
        timeoutMs: 500,
      });
      expect(status).toBe('down');
    } finally {
      await badBundle.prisma.$disconnect();
      await badBundle.pool.end();
    }
  });
});
