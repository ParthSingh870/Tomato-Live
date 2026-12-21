import { checkDatabaseHealth } from '../../infrastructure/database/database-health.js';
import { checkRedisHealth } from '../../infrastructure/redis/redis-health.js';
import type { DependencyStatus, ReadinessResponseBody } from '../../shared/types/http.js';

export interface ReadinessDependencies {
  checkPostgres?: () => Promise<DependencyStatus>;
  checkRedis?: () => Promise<DependencyStatus>;
}

export async function checkReadiness(
  deps: ReadinessDependencies = {},
): Promise<ReadinessResponseBody> {
  const checkPostgres = deps.checkPostgres ?? (() => checkDatabaseHealth());
  const checkRedis = deps.checkRedis ?? (() => checkRedisHealth());

  const [postgres, redis] = await Promise.all([checkPostgres(), checkRedis()]);
  const isReady = postgres === 'up' && redis === 'up';

  return {
    status: isReady ? 'ready' : 'not_ready',
    dependencies: {
      postgres,
      redis,
    },
    timestamp: new Date().toISOString(),
  };
}
