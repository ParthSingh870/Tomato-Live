import { ensureRedisConnected, getRedisClient } from './redis-client.js';
import type { DependencyStatus } from '../../shared/types/http.js';

export interface RedisHealthOptions {
  pingFn?: () => Promise<string>;
  timeoutMs?: number;
}

export async function checkRedisHealth(
  options: RedisHealthOptions = {},
): Promise<DependencyStatus> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const runPing =
    options.pingFn ?? (() => ensureRedisConnected(getRedisClient()).then((redis) => redis.ping()));

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    const result = await Promise.race([
      runPing(),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('Redis health check timed out'));
        }, timeoutMs);
        timeoutHandle.unref();
      }),
    ]);
    return result === 'PONG' ? 'up' : 'down';
  } catch {
    return 'down';
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}
