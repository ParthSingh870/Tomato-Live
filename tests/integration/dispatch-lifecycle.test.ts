import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { closePrismaClient } from '../../src/infrastructure/database/prisma.js';
import {
  closeBullMqConnection,
  createBullMqProducerConnection,
  ensureRedisConnected,
} from '../../src/infrastructure/queue/bullmq-connections.js';
import {
  buildBullMqPrefix,
  DISPATCH_JOB_NAME,
  DISPATCH_QUEUE_NAME,
} from '../../src/infrastructure/queue/dispatch-job.schemas.js';
import { createDispatchQueue } from '../../src/infrastructure/queue/dispatch-queue.js';
import {
  closeRedisClient,
  ensureRedisConnected as ensureGenericRedis,
  getRedisClient,
} from '../../src/infrastructure/redis/redis-client.js';
import { DispatchWorkerInfrastructure } from '../../src/modules/dispatch/dispatch.lifecycle.js';
import { DispatchPublisher } from '../../src/modules/dispatch/dispatch.publisher.js';
import { DispatchWorkerRunner } from '../../src/modules/dispatch/dispatch.worker.js';
import { getVerifiedTestDatabaseUrl, openTestClient } from '../database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  obliterateIsolatedBullMqQueue,
} from '../database/helpers/test-redis.js';

describe('Dispatch Lifecycle, Worker Reliability, Connection Ownership & Cleanup Safety', () => {
  beforeAll(() => {
    getVerifiedTestDatabaseUrl();
    getVerifiedTestRedisConfig();
  });

  afterAll(async () => {
    await closePrismaClient();
    await closeRedisClient();
  });

  function makeCaptureLogger(): {
    logger: ReturnType<typeof createLogger>;
    logs: Array<Record<string, unknown>>;
  } {
    const logs: Array<Record<string, unknown>> = [];
    const stream = new Writable({
      write(chunk: Buffer | string, _enc, cb) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            logs.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-json
          }
        }
        cb();
      },
    });
    return {
      logger: createLogger({ level: 'info', service: 'tomato-live-worker', destination: stream }),
      logs,
    };
  }

  it('Part 1 (1-6): validates DB health up/down/throws, Redis unavailable, retry recovery, and no misleading ready log', async () => {
    const keyPrefix = `tl-test-life-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);

    // 1 & 6: Database health resolves 'down' -> rejects DATABASE_UNAVAILABLE, stopped state, no ready log
    const cap1 = makeCaptureLogger();
    const infraDown = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      logger: cap1.logger,
      checkDatabase: () => Promise.resolve('down'),
      closeDatabase: () => Promise.resolve(),
    });
    await expect(infraDown.start()).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    expect(infraDown.getState()).toBe('stopped');
    expect(infraDown.getQueue()).toBeNull();
    expect(
      cap1.logs.some(
        (l) => l['worker_state'] === 'infrastructure_ready_business_dispatch_disabled',
      ),
    ).toBe(false);

    // 2: Database health throws
    const infraThrow = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      logger: cap1.logger,
      checkDatabase: () => Promise.reject(new Error('DB socket reset')),
      closeDatabase: () => Promise.resolve(),
    });
    await expect(infraThrow.start()).rejects.toThrow('DB socket reset');
    expect(infraThrow.getState()).toBe('stopped');

    // 4: Redis unavailable
    const infraBadRedis = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      logger: cap1.logger,
      redisUrl: 'redis://127.0.0.1:6399',
      connectTimeoutMs: 250,
      checkDatabase: () => Promise.resolve('up'),
      closeDatabase: () => Promise.resolve(),
    });
    await expect(infraBadRedis.start()).rejects.toThrow();
    expect(infraBadRedis.getState()).toBe('stopped');
    expect(infraBadRedis.getQueue()).toBeNull();

    // 3 & 5: Failed startup followed by successful startup on real infrastructure
    let shouldFail = true;
    const dbClient = await openTestClient();
    const capRetry = makeCaptureLogger();
    const infraRetry = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      logger: capRetry.logger,
      checkDatabase: async () => {
        if (shouldFail) return 'down';
        await dbClient.query('SELECT 1');
        return 'up';
      },
      closeDatabase: () => Promise.resolve(),
    });

    try {
      await expect(infraRetry.start()).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      expect(infraRetry.getState()).toBe('stopped');

      shouldFail = false;
      await infraRetry.start();
      expect(infraRetry.getState()).toBe('infrastructure_ready_business_dispatch_disabled');
      expect(infraRetry.getQueue()).not.toBeNull();
      expect(
        capRetry.logs.some(
          (l) => l['worker_state'] === 'infrastructure_ready_business_dispatch_disabled',
        ),
      ).toBe(true);
    } finally {
      await infraRetry.stop();
      await dbClient.end();
    }
  });

  it('Part 2 (L1-L7): handles concurrent start/stop, gated stop-during-startup, double stop, restart, and start-during-stop', async () => {
    const keyPrefix = `tl-test-l17-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);

    // L2: Stop during deliberately gated startup prevents readiness
    let enteredDbCheck!: () => void;
    const dbCheckEntered = new Promise<void>((r) => {
      enteredDbCheck = r;
    });
    let releaseDbCheck!: () => void;
    const dbCheckGate = new Promise<void>((r) => {
      releaseDbCheck = r;
    });

    const cap = makeCaptureLogger();
    const infra = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      logger: cap.logger,
      checkDatabase: async () => {
        enteredDbCheck();
        await dbCheckGate;
        return 'up';
      },
      closeDatabase: () => Promise.resolve(),
    });

    const startP = infra.start();
    await dbCheckEntered;
    const stopP = infra.stop();
    releaseDbCheck();
    await Promise.all([startP, stopP]);
    expect(infra.getState()).toBe('stopped');
    expect(infra.getQueue()).toBeNull();
    expect(
      cap.logs.some((l) => l['worker_state'] === 'infrastructure_ready_business_dispatch_disabled'),
    ).toBe(false);

    // L3: Double stop on stopped instance
    await Promise.all([infra.stop(), infra.stop()]);
    expect(infra.getState()).toBe('stopped');

    // L4: Concurrent starts initialize once
    let checkCalls = 0;
    const infraFast = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      checkDatabase: () => {
        checkCalls += 1;
        return Promise.resolve('up');
      },
      closeDatabase: () => Promise.resolve(),
    });
    await Promise.all([infraFast.start(), infraFast.start(), infraFast.start()]);
    expect(infraFast.getState()).toBe('infrastructure_ready_business_dispatch_disabled');
    expect(checkCalls).toBe(1);

    // L5 & L7: Start during active stop waits for stop and restarts cleanly
    const stopActive = infraFast.stop();
    const restartDuringStop = infraFast.start();
    await Promise.all([stopActive, restartDuringStop]);
    expect(infraFast.getState()).toBe('infrastructure_ready_business_dispatch_disabled');
    await infraFast.stop();
    expect(infraFast.getState()).toBe('stopped');
  });

  it('Part 4 (W1-W8): enforces bounded worker startup timeout, failure cleanup, concurrent starts, active stop, and restart', async () => {
    const keyPrefix = `tl-test-wrk-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);

    // W1-W3 & W8: Unavailable local Redis endpoint fails within bounded startupTimeoutMs and leaves isRunning() === false
    const badWorker = new DispatchWorkerRunner({
      prefix: bullPrefix,
      redisUrl: 'redis://127.0.0.1:6399',
      startupTimeoutMs: 400,
      processor: () => Promise.resolve(),
    });
    const t0 = Date.now();
    await expect(badWorker.start()).rejects.toThrow();
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(2_500);
    expect(badWorker.isRunning()).toBe(false);

    // W4-W7: Real Redis concurrent starts, active work graceful stop, and restart after shutdown
    const publisher = new DispatchPublisher({ prefix: bullPrefix });
    let processedCount = 0;
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((r) => {
      releaseJob = r;
    });
    let jobEnteredResolve!: () => void;
    const jobEntered = new Promise<void>((r) => {
      jobEnteredResolve = r;
    });

    const worker = new DispatchWorkerRunner({
      prefix: bullPrefix,
      startupTimeoutMs: 5_000,
      processor: async () => {
        if (processedCount === 0) {
          jobEnteredResolve();
          await jobGate;
        }
        processedCount += 1;
        return { ok: true };
      },
    });

    try {
      // W7: Concurrent start calls
      await Promise.all([worker.start(), worker.start()]);
      expect(worker.isRunning()).toBe(true);

      // W5: Stop during active synthetic work completes job cleanly
      await publisher.publishDispatchJob({ orderId: randomUUID(), source: 'ready' });
      await jobEntered;
      const stopping = worker.stop();
      releaseJob();
      await stopping;
      expect(worker.isRunning()).toBe(false);
      expect(processedCount).toBe(1);

      // W6: Restart after shutdown and process another job
      await worker.start();
      expect(worker.isRunning()).toBe(true);
      await publisher.publishDispatchJob({ orderId: randomUUID(), source: 'reconcile' });
      const deadline = Date.now() + 5_000;
      while (processedCount < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(processedCount).toBe(2);
    } finally {
      await worker.stop();
      await obliterateIsolatedBullMqQueue(publisher.getQueue(), keyPrefix);
      await publisher.close();
    }
  });

  it('Part 5 (A/B/C): enforces connection ownership across owned, borrowed-connection, and borrowed-queue publishers', async () => {
    const keyPrefix = `tl-test-own-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(keyPrefix);

    // Case A: Publisher creates queue & connection -> close() terminates both
    const pubA = new DispatchPublisher({ prefix: bullPrefix });
    const resA = await pubA.publishDispatchJob({ orderId: randomUUID(), source: 'ready' });
    expect(resA.accepted).toBe(true);
    const connA = pubA.getConnection();
    await pubA.close();
    await pubA.close(); // idempotent
    await expect(connA.ping()).rejects.toThrow();
    await vi.waitFor(() => {
      expect(['close', 'end']).toContain(connA.status);
    });

    // Case B: Publisher creates queue using supplied connection -> close() closes queue only, borrowed connection still PINGs
    const sharedConn = createBullMqProducerConnection({ connectionName: 'tl-test-shared-b' });
    await ensureRedisConnected(sharedConn);
    const pubB = new DispatchPublisher({ connection: sharedConn, prefix: bullPrefix });
    try {
      const resB = await pubB.publishDispatchJob({ orderId: randomUUID(), source: 'ready' });
      expect(resB.accepted).toBe(true);
      await pubB.close();
      expect(await sharedConn.ping()).toBe('PONG');
    } finally {
      // Case C: Publisher receives existing queue -> close() closes neither borrowed queue nor borrowed connection
      const queueBundle = createDispatchQueue({ connection: sharedConn, prefix: bullPrefix });
      const pubC = new DispatchPublisher({ queue: queueBundle.queue, connection: sharedConn });
      await pubC.close();
      expect(await sharedConn.ping()).toBe('PONG');
      const resDirect = await queueBundle.queue.add(DISPATCH_JOB_NAME, {
        orderId: randomUUID(),
        source: 'ready',
      });
      expect(resDirect.id).toBeTruthy();

      await obliterateIsolatedBullMqQueue(queueBundle.queue, keyPrefix);
      await queueBundle.queue.close();
      await closeBullMqConnection(sharedConn);
    }
  });

  it('Part 7 (O1-O6): validates prefix & queue name before obliterating isolated queues and preserves other namespaces', async () => {
    const ns1 = `tl-test-obl1-${randomUUID().slice(0, 8)}`;
    const ns2 = `tl-test-obl2-${randomUUID().slice(0, 8)}`;
    const conn = createBullMqProducerConnection({ connectionName: 'tl-test-obliterate' });
    await ensureRedisConnected(conn);

    const q1 = createDispatchQueue({ connection: conn, prefix: buildBullMqPrefix(ns1) }).queue;
    const q2 = createDispatchQueue({ connection: conn, prefix: buildBullMqPrefix(ns2) }).queue;
    const wrongNameQueue = new Queue('other-queue', {
      connection: conn,
      prefix: buildBullMqPrefix(ns1),
    });

    try {
      const j1 = await q1.add(DISPATCH_JOB_NAME, { orderId: randomUUID(), source: 'ready' });
      const j2 = await q2.add(DISPATCH_JOB_NAME, { orderId: randomUUID(), source: 'ready' });

      // O2 & O3: Mismatched prefix throws and existing job survives
      await expect(obliterateIsolatedBullMqQueue(q1, ns2)).rejects.toThrow(/prefix/i);
      expect(await q1.getJob(j1.id ?? '')).not.toBeNull();

      // O5: Non-test namespace rejected without touching Redis
      await expect(obliterateIsolatedBullMqQueue(q1, 'tomato-live')).rejects.toThrow();

      // O6: Unexpected queue name rejected
      await expect(
        obliterateIsolatedBullMqQueue(wrongNameQueue, ns1, DISPATCH_QUEUE_NAME),
      ).rejects.toThrow(/queue name/i);

      // O1 & O4: Correct isolated cleanup removes q1 jobs while ns2 remains untouched
      await obliterateIsolatedBullMqQueue(q1, ns1);
      expect(await q1.getJob(j1.id ?? '')).toBeUndefined();
      expect(await q2.getJob(j2.id ?? '')).not.toBeNull();

      await obliterateIsolatedBullMqQueue(q2, ns2);
      const genericRedis = await ensureGenericRedis(getRedisClient());
      expect(await genericRedis.ping()).toBe('PONG');
    } finally {
      await q1.close().catch(() => undefined);
      await q2.close().catch(() => undefined);
      await wrongNameQueue.close().catch(() => undefined);
      await closeBullMqConnection(conn);
    }
  });
});
