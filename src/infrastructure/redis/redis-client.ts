import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

let singletonRedis: Redis | null = null;
let singletonLocationRedis: Redis | null = null;
const pendingConnects = new WeakMap<Redis, Promise<Redis>>();

export interface CreateRedisOptions {
  url?: string;
  connectionName?: string;
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
  enableOfflineQueue?: boolean;
  autoResendUnfulfilledCommands?: boolean;
}

export function createRedisClient(options: CreateRedisOptions = {}): Redis {
  const client = new Redis(options.url ?? env.REDIS_URL, {
    connectionName: options.connectionName ?? 'tomato-live-api',
    connectTimeout: options.connectTimeoutMs ?? 2_000,
    commandTimeout: options.commandTimeoutMs ?? 2_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: options.enableOfflineQueue ?? true,
    autoResendUnfulfilledCommands: options.autoResendUnfulfilledCommands ?? true,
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

function waitForRedisReady(redis: Redis, timeoutMs: number): Promise<void> {
  if (redis.status === 'ready') {
    return Promise.resolve();
  }
  if (redis.status === 'end') {
    return Promise.reject(new Error('Redis connection is closed'));
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      redis.off('ready', onReady);
      redis.off('error', onError);
      redis.off('close', onClose);
      redis.off('end', onEnd);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      fail(err);
    };
    const onClose = () => {
      fail(new Error('Redis connection closed before ready'));
    };
    const onEnd = () => {
      fail(new Error('Redis connection ended before ready'));
    };

    const timer = setTimeout(() => {
      fail(new Error(`Redis connection timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    timer.unref();

    redis.on('ready', onReady);
    redis.on('error', onError);
    redis.on('close', onClose);
    redis.on('end', onEnd);
  });
}

export async function ensureRedisConnected(redis: Redis): Promise<Redis> {
  if (redis.status === 'ready') {
    return redis;
  }
  if (redis.status === 'end') {
    throw new Error('Redis connection is closed');
  }
  if (
    (redis.status === 'reconnecting' || redis.status === 'close') &&
    redis.options.enableOfflineQueue === false
  ) {
    throw new Error('Redis connection is temporarily unavailable');
  }

  const existing = pendingConnects.get(redis);
  if (existing) {
    return existing;
  }

  const timeoutMs = (redis.options.connectTimeout ?? 2_000) + 500;
  const connectPromise = (async () => {
    try {
      const readyPromise = waitForRedisReady(redis, timeoutMs);
      // Prevent transient unhandledRejection if connect() rejects before readyPromise is awaited
      readyPromise.catch(() => undefined);
      if (redis.status === 'wait') {
        await redis.connect();
      }
      await readyPromise;
      return redis;
    } finally {
      pendingConnects.delete(redis);
    }
  })();

  pendingConnects.set(redis, connectPromise);
  return connectPromise;
}

export function getLocationRedisClient(): Redis {
  if (!singletonLocationRedis) {
    singletonLocationRedis = createRedisClient({
      connectionName: 'tomato-live-location',
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
    });
  }
  return singletonLocationRedis;
}

export async function closeRedisClient(): Promise<void> {
  const clients = [singletonRedis, singletonLocationRedis].filter((c): c is Redis => c !== null);
  singletonRedis = null;
  singletonLocationRedis = null;

  for (const client of clients) {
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
}
