import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

let singletonRedis: Redis | null = null;

export interface CreateRedisOptions {
  url?: string;
  connectionName?: string;
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
}

export function createRedisClient(options: CreateRedisOptions = {}): Redis {
  const client = new Redis(options.url ?? env.REDIS_URL, {
    connectionName: options.connectionName ?? 'tomato-live-api',
    connectTimeout: options.connectTimeoutMs ?? 2_000,
    commandTimeout: options.commandTimeoutMs ?? 2_000,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: (times: number) => Math.min(times * 200, 2_000),
  });

  client.on('error', (err: Error) => {
    logger.warn({ errName: err.name }, 'Redis client error');
  });

  return client;
}

export function getRedisClient(): Redis {
  if (!singletonRedis) {
    singletonRedis = createRedisClient();
  }
  return singletonRedis;
}

export async function closeRedisClient(): Promise<void> {
  if (!singletonRedis) {
    return;
  }

  const client = singletonRedis;
  singletonRedis = null;

  try {
    await Promise.race([
      client.quit(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          client.disconnect();
          resolve();
        }, 2_000);
        timer.unref();
      }),
    ]);
  } catch {
    client.disconnect();
  }
}
