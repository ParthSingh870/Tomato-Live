import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeRedisClient, getRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import { checkRedisHealth } from '../../src/infrastructure/redis/redis-health.js';

describe('Redis infrastructure integration', () => {
  const createdKeys: string[] = [];

  afterAll(async () => {
    if (createdKeys.length > 0) {
      const redis = getRedisClient();
      await redis.del(...createdKeys);
    }
    await closeRedisClient();
  });

  it('responds PONG to PING and reports health as up', async () => {
    const redis = getRedisClient();
    const pong = await redis.ping();
    expect(pong).toBe('PONG');

    const status = await checkRedisHealth();
    expect(status).toBe('up');
  });

  it('supports namespaced SET, GET, and TTL behavior', async () => {
    const redis = getRedisClient();
    const key = `tomato:test:kv:${randomUUID()}`;
    createdKeys.push(key);

    await redis.set(key, 'phase2a-ok', 'EX', 60);
    const value = await redis.get(key);
    const ttl = await redis.ttl(key);

    expect(value).toBe('phase2a-ok');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('supports GEOADD and GEOSEARCH on namespaced test keys', async () => {
    const redis = getRedisClient();
    const geoKey = `tomato:test:geo:${randomUUID()}`;
    createdKeys.push(geoKey);

    await redis.geoadd(geoKey, 77.5946, 12.9716, 'rider-1');
    await redis.geoadd(geoKey, 77.6101, 12.9352, 'rider-2');

    const nearby = await redis.geosearch(
      geoKey,
      'FROMLONLAT',
      77.595,
      12.971,
      'BYRADIUS',
      2,
      'km',
      'ASC',
    );

    expect(nearby).toContain('rider-1');
    expect(nearby).not.toContain('rider-2');
  });
});
