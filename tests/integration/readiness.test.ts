import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { checkDatabaseHealth } from '../../src/infrastructure/database/database-health.js';
import { closePrismaClient } from '../../src/infrastructure/database/prisma.js';
import { closeRedisClient } from '../../src/infrastructure/redis/redis-client.js';
import { checkRedisHealth } from '../../src/infrastructure/redis/redis-health.js';
import { createShutdownHandler } from '../../src/server.js';
import type { ReadinessResponseBody } from '../../src/shared/types/http.js';

describe('Readiness and graceful shutdown', () => {
  afterAll(async () => {
    await Promise.all([closePrismaClient(), closeRedisClient()]);
  });

  it('GET /ready returns 200 when real PostgreSQL and Redis are available', async () => {
    const app = createApp();
    const res = await request(app).get('/ready');

    expect(res.status).toBe(200);
    const body = res.body as ReadinessResponseBody;
    expect(body.status).toBe('ready');
    expect(body.dependencies).toEqual({
      postgres: 'up',
      redis: 'up',
    });
    expect(Number.isNaN(new Date(body.timestamp).getTime())).toBe(false);
  });

  it('GET /ready returns 503 when PostgreSQL is unavailable', async () => {
    const app = createApp({
      readinessDependencies: {
        checkPostgres: () => Promise.resolve('down'),
        checkRedis: () => Promise.resolve('up'),
      },
    });

    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'not_ready',
      dependencies: { postgres: 'down', redis: 'up' },
    });
  });

  it('GET /ready returns 503 when Redis is unavailable', async () => {
    const app = createApp({
      readinessDependencies: {
        checkPostgres: () => Promise.resolve('up'),
        checkRedis: () => Promise.resolve('down'),
      },
    });

    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'not_ready',
      dependencies: { postgres: 'up', redis: 'down' },
    });
  });

  it('GET /ready returns 503 when both dependencies are unavailable while GET /health stays 200', async () => {
    const app = createApp({
      readinessDependencies: {
        checkPostgres: () => Promise.resolve('down'),
        checkRedis: () => Promise.resolve('down'),
      },
    });

    const [readyRes, healthRes] = await Promise.all([
      request(app).get('/ready'),
      request(app).get('/health'),
    ]);

    expect(readyRes.status).toBe(503);
    expect(readyRes.body).toMatchObject({
      status: 'not_ready',
      dependencies: { postgres: 'down', redis: 'down' },
    });
    expect(JSON.stringify(readyRes.body)).not.toContain('password');
    expect(JSON.stringify(readyRes.body)).not.toContain('postgresql://');
    expect(JSON.stringify(readyRes.body)).not.toContain('redis://');

    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toMatchObject({ status: 'ok' });
  });

  it('bounds dependency health check timeouts', async () => {
    const neverResolves = () => new Promise<never>(() => {});

    const start = Date.now();
    const [dbStatus, redisStatus] = await Promise.all([
      checkDatabaseHealth({ queryFn: neverResolves, timeoutMs: 80 }),
      checkRedisHealth({ pingFn: neverResolves, timeoutMs: 80 }),
    ]);
    const elapsedMs = Date.now() - start;

    expect(dbStatus).toBe('down');
    expect(redisStatus).toBe('down');
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('closes server, database, and Redis connections once on repeated shutdown signals', async () => {
    const closeServer = vi.fn().mockResolvedValue(undefined);
    const closeDatabase = vi.fn().mockResolvedValue(undefined);
    const closeRedis = vi.fn().mockResolvedValue(undefined);
    const onComplete = vi.fn();

    const shutdown = createShutdownHandler({
      closeServer,
      closeDatabase,
      closeRedis,
      onComplete,
      timeoutMs: 2000,
    });

    await Promise.all([shutdown('SIGINT'), shutdown('SIGTERM')]);

    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(closeRedis).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(0);
  });
});
