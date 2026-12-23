import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { ensureRedisConnected } from '../redis/redis-client.js';

export interface BullMqConnectionOptions {
  url?: string;
  connectionName?: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

/**
 * Dedicated BullMQ producer connection (used by API / reconciler Queue.add).
 * Fail-fast (`enableOfflineQueue: false`, `maxRetriesPerRequest: 1`) so Redis
 * outages never hang HTTP requests or replay stale queued enqueues.
 * Note: Never set ioredis `keyPrefix` with BullMQ; use BullMQ's `prefix` option.
 */
export function createBullMqProducerConnection(options: BullMqConnectionOptions = {}): Redis {
  const client = new Redis(options.url ?? env.REDIS_URL, {
    connectionName: options.connectionName ?? 'tomato-live-dispatch-producer',
    connectTimeout: options.connectTimeoutMs ?? 2_000,
    commandTimeout: options.commandTimeoutMs ?? 2_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    lazyConnect: true,
    retryStrategy: (times: number) => Math.min(times * 200, 2_000),
  });

  client.on('error', (err: Error) => {
    logger.warn({ errName: err.name }, 'BullMQ producer Redis error');
  });

  return client;
}

/**
 * Dedicated BullMQ worker connection.
 * `maxRetriesPerRequest: null` and no generic 2s `commandTimeout` are required
 * because BullMQ Workers issue long-lived blocking BZPOPMIN/XREAD commands.
 */
export function createBullMqWorkerConnection(options: BullMqConnectionOptions = {}): Redis {
  const client = new Redis(options.url ?? env.REDIS_URL, {
    connectionName: options.connectionName ?? 'tomato-live-dispatch-worker',
    connectTimeout: options.connectTimeoutMs ?? 2_000,
    maxRetriesPerRequest: null,
    lazyConnect: true,
    retryStrategy: (times: number) => Math.min(times * 200, 2_000),
  });

  client.on('error', (err: Error) => {
    logger.warn({ errName: err.name }, 'BullMQ worker Redis error');
  });

  return client;
}

export { ensureRedisConnected };

export async function closeBullMqConnection(client: Redis | null | undefined): Promise<void> {
  if (!client || client.status === 'end') {
    return;
  }
  try {
    await Promise.race([
      client.quit(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          client.disconnect(false);
          resolve();
        }, 2_000);
        timer.unref();
      }),
    ]);
  } catch {
    // Ignore quit errors and force disconnect below
  } finally {
    client.disconnect(false);
  }
}
