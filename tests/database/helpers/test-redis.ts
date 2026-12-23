import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';

const EXPECTED_TEST_REDIS_PORT = '6380';
const ALLOWED_PREFIXES = ['tl-test-', 'tl-bench-', 'tomato-live-test'] as const;
const EXPECTED_DISPATCH_QUEUE_NAME = 'tl-dispatch';

export function getVerifiedTestRedisConfig(): { url: string; host: string; port: number } {
  const urlStr = process.env['REDIS_URL'];
  if (!urlStr || urlStr.trim() === '') {
    throw new Error('REDIS_URL is not set. Refusing to run isolated Redis test/benchmark.');
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('REDIS_URL is not a valid URL.');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use redis:// or rediss:// protocol.');
  }

  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing non-local Redis host "${parsed.hostname}" for isolated tests.`);
  }

  const port = parsed.port || '6379';
  if (port !== EXPECTED_TEST_REDIS_PORT) {
    throw new Error(
      `Refusing Redis port "${port}" for isolated tests. Expected "${EXPECTED_TEST_REDIS_PORT}".`,
    );
  }

  return {
    url: urlStr,
    host: parsed.hostname,
    port: Number(port),
  };
}

export function assertIsolatedRedisNamespace(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed || trimmed === 'tomato-live') {
    throw new Error(`Refusing production or empty Redis namespace "${prefix}".`);
  }
  const allowed = ALLOWED_PREFIXES.some((p) => trimmed.startsWith(p));
  if (!allowed) {
    throw new Error(
      `Refusing unisolated Redis namespace "${prefix}". Must start with one of: ${ALLOWED_PREFIXES.join(', ')}.`,
    );
  }
  return trimmed;
}

export async function removeIsolatedRedisNamespaceKeys(
  redis: Redis,
  prefix: string,
): Promise<number> {
  const safePrefix = assertIsolatedRedisNamespace(prefix);
  const geoKey = `${safePrefix}:{riders}:geo`;
  const lastSeenKey = `${safePrefix}:{riders}:last-seen`;
  const locationPattern = `${safePrefix}:{riders}:location:*`;
  const toDelete: string[] = [geoKey, lastSeenKey];
  let cursor = '0';

  do {
    const [nextCursor, found] = await redis.scan(cursor, 'MATCH', locationPattern, 'COUNT', 500);
    cursor = nextCursor;
    if (found.length > 0) {
      toDelete.push(...found);
    }
  } while (cursor !== '0');

  let deleted = 0;
  for (let i = 0; i < toDelete.length; i += 500) {
    const chunk = toDelete.slice(i, i + 500);
    if (chunk.length > 0) {
      deleted += await redis.del(...chunk);
    }
  }
  return deleted;
}

export async function obliterateIsolatedBullMqQueue(
  queue: Queue,
  redisKeyPrefix: string,
  expectedQueueName: string = EXPECTED_DISPATCH_QUEUE_NAME,
): Promise<void> {
  const safePrefix = assertIsolatedRedisNamespace(redisKeyPrefix);
  const expectedBullPrefix = `${safePrefix}-bull`;
  const actualPrefix = queue.opts.prefix;
  if (!actualPrefix || actualPrefix !== expectedBullPrefix) {
    throw new Error(
      `Refusing BullMQ obliterate: queue prefix "${String(actualPrefix)}" does not match expected "${expectedBullPrefix}".`,
    );
  }
  if (queue.name !== expectedQueueName) {
    throw new Error(
      `Refusing BullMQ obliterate: queue name "${queue.name}" does not match expected "${expectedQueueName}".`,
    );
  }
  await queue.obliterate({ force: true });
}
