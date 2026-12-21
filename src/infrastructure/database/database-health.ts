import { getPrismaClient } from './prisma.js';
import type { DependencyStatus } from '../../shared/types/http.js';

export interface DatabaseHealthOptions {
  queryFn?: () => Promise<unknown>;
  timeoutMs?: number;
}

export async function checkDatabaseHealth(
  options: DatabaseHealthOptions = {},
): Promise<DependencyStatus> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const runQuery =
    options.queryFn ??
    (() => {
      const prisma = getPrismaClient();
      return prisma.$queryRaw`SELECT 1`;
    });

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      runQuery(),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('Database health check timed out'));
        }, timeoutMs);
        timeoutHandle.unref();
      }),
    ]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}
