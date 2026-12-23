import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { DispatchPublisher } from '../../src/modules/dispatch/dispatch.publisher.js';
import { DispatchWorkerRunner } from '../../src/modules/dispatch/dispatch.worker.js';
import { AppError } from '../../src/shared/errors/app-error.js';
import {
  getVerifiedTestRedisConfig,
  obliterateIsolatedBullMqQueue,
} from '../database/helpers/test-redis.js';

describe('BullMQ Dispatch Infrastructure Q1-Q20', () => {
  const sentinelKey = `tl-bull-sentinel-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    getVerifiedTestRedisConfig();
    const redis = await ensureGenericRedis(getRedisClient());
    await redis.set(sentinelKey, 'keep-me', 'EX', 600);
  });

  afterAll(async () => {
    const redis = await ensureGenericRedis(getRedisClient());
    expect(await redis.get(sentinelKey)).toBe('keep-me');
    await redis.del(sentinelKey);
    await closeRedisClient();
  });

  function makePrefix(): { keyPrefix: string; bullPrefix: string } {
    const keyPrefix = `tl-test-bull-${randomUUID().slice(0, 8)}`;
    return { keyPrefix, bullPrefix: buildBullMqPrefix(keyPrefix) };
  }

  it('Q1-Q5: initializes queue, processes valid job, rejects invalid UUID/source/job-name', async () => {
    const { keyPrefix, bullPrefix } = makePrefix();
    const publisher = new DispatchPublisher({ prefix: bullPrefix });
    const processed: Array<{ orderId: string; source: string }> = [];

    const workerRunner = new DispatchWorkerRunner({
      prefix: bullPrefix,
      processor: (data) => {
        processed.push({ orderId: data.orderId, source: data.source });
        return Promise.resolve({ ok: true });
      },
    });
    await workerRunner.start();

    try {
      // Q1: Queue initialized
      expect(publisher.getQueue().name).toBe(DISPATCH_QUEUE_NAME);

      // Q2: Valid uppercase UUID normalized to lowercase and processed
      const orderId = randomUUID().toUpperCase();
      const pubRes = await publisher.publishDispatchJob({ orderId, source: 'ready' });
      expect(pubRes.accepted).toBe(true);

      await vi.waitFor(() => {
        expect(processed).toHaveLength(1);
      });
      expect(processed[0]).toEqual({ orderId: orderId.toLowerCase(), source: 'ready' });

      // Q3: Invalid orderId rejected
      await expect(
        publisher.publishDispatchJob({ orderId: 'not-a-uuid', source: 'ready' }),
      ).rejects.toBeInstanceOf(AppError);

      // Q4: Unsupported source rejected
      await expect(
        publisher.publishDispatchJob({
          orderId: randomUUID(),
          source: 'invalid-source' as 'ready',
        }),
      ).rejects.toBeInstanceOf(AppError);

      // Q5: Unknown job name rejected without retry loops (1 attempt only)
      const rawQueue = publisher.getQueue() as unknown as {
        add: (name: string, data: unknown, opts?: unknown) => Promise<{ id?: string }>;
      };
      const badJob = await rawQueue.add(
        'unknown-job-name',
        { orderId: randomUUID(), source: 'ready' },
        { attempts: 3 },
      );

      let attemptsObserved = 0;
      let failedReasonObserved = '';
      await vi.waitFor(async () => {
        const fetched = await publisher.getQueue().getJob(badJob.id ?? '');
        if (!fetched) return;
        const state = await fetched.getState();
        attemptsObserved = fetched.attemptsMade;
        failedReasonObserved = fetched.failedReason;
        expect(state).toBe('failed');
      });
      expect(attemptsObserved).toBeLessThanOrEqual(1);
      expect(failedReasonObserved).toContain('Unsupported dispatch job name');
    } finally {
      await workerRunner.stop();
      await obliterateIsolatedBullMqQueue(publisher.getQueue(), keyPrefix);
      await publisher.close();
    }
  });

  it('Q6-Q8: supports multiple logical producers, deduplicates 20 concurrent same-order submits, and processes 20 distinct orders', async () => {
    const { keyPrefix, bullPrefix } = makePrefix();
    const pubA = new DispatchPublisher({ prefix: bullPrefix });
    const pubB = new DispatchPublisher({ prefix: bullPrefix });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEnteredResolve!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      firstEnteredResolve = resolve;
    });

    const targetOrderId = randomUUID();
    const countsByOrder = new Map<string, number>();

    const workerRunner = new DispatchWorkerRunner({
      prefix: bullPrefix,
      concurrency: 5,
      processor: async (data) => {
        countsByOrder.set(data.orderId, (countsByOrder.get(data.orderId) ?? 0) + 1);
        if (data.orderId === targetOrderId) {
          firstEnteredResolve();
          await firstGate;
        }
        return { done: true };
      },
    });
    await workerRunner.start();

    try {
      // Q7: Block first active job, submit 19 more concurrent duplicates across pubA and pubB
      const firstPub = await pubA.publishDispatchJob({ orderId: targetOrderId, source: 'ready' });
      expect(firstPub.accepted).toBe(true);
      await firstEntered;

      const dupResults = await Promise.all(
        Array.from({ length: 19 }, (_, idx) =>
          (idx % 2 === 0 ? pubA : pubB).publishDispatchJob({
            orderId: targetOrderId,
            source: idx % 2 === 0 ? 'ready' : 'reconcile',
          }),
        ),
      );
      expect(dupResults.every((r) => r.accepted)).toBe(true);
      releaseFirst();

      await vi.waitFor(async () => {
        const counts = await pubA.getQueue().getJobCounts('waiting', 'active', 'delayed');
        expect((counts['waiting'] ?? 0) + (counts['active'] ?? 0) + (counts['delayed'] ?? 0)).toBe(
          0,
        );
      });
      expect(countsByOrder.get(targetOrderId)).toBe(1);

      // Q6 & Q8: 20 distinct orders across pubA and pubB
      const distinctIds = Array.from({ length: 20 }, () => randomUUID());
      const distinctPubs = await Promise.all(
        distinctIds.map((id, idx) =>
          (idx % 2 === 0 ? pubA : pubB).publishDispatchJob({ orderId: id, source: 'ready' }),
        ),
      );
      expect(distinctPubs.every((r) => r.accepted)).toBe(true);

      await vi.waitFor(() => {
        for (const id of distinctIds) {
          expect(countsByOrder.get(id)).toBe(1);
        }
      });
    } finally {
      releaseFirst();
      await workerRunner.stop();
      await obliterateIsolatedBullMqQueue(pubA.getQueue(), keyPrefix);
      await pubA.close();
      await pubB.close();
    }
  });

  it('Q9-Q13: permits re-enqueue after completed/failed retained job, retries transient errors, exhausts permanent errors, and skips retries on malformed data', async () => {
    const { keyPrefix, bullPrefix } = makePrefix();
    const publisher = new DispatchPublisher({
      prefix: bullPrefix,
      attempts: 3,
      backoffMs: 50,
    });

    const attemptsByOrder = new Map<string, number>();
    const modeByOrder = new Map<string, 'ok' | 'transient-once' | 'permanent'>();

    const workerRunner = new DispatchWorkerRunner({
      prefix: bullPrefix,
      concurrency: 5,
      processor: (data) => {
        const count = (attemptsByOrder.get(data.orderId) ?? 0) + 1;
        attemptsByOrder.set(data.orderId, count);
        const mode = modeByOrder.get(data.orderId) ?? 'ok';
        if (mode === 'transient-once' && count === 1) {
          return Promise.reject(new Error('Transient DB blip'));
        }
        if (mode === 'permanent') {
          return Promise.reject(new Error('Permanent processing failure'));
        }
        return Promise.resolve({ attempt: count });
      },
    });
    await workerRunner.start();

    try {
      // Q9: Completed retained job permits a future job for the same order
      const completedOrder = randomUUID();
      modeByOrder.set(completedOrder, 'ok');
      const r1 = await publisher.publishDispatchJob({ orderId: completedOrder, source: 'ready' });
      expect(r1.accepted).toBe(true);
      await vi.waitFor(() => {
        expect(attemptsByOrder.get(completedOrder)).toBe(1);
      });

      const r2 = await publisher.publishDispatchJob({
        orderId: completedOrder,
        source: 'reconcile',
      });
      expect(r2.accepted).toBe(true);
      await vi.waitFor(() => {
        expect(attemptsByOrder.get(completedOrder)).toBe(2);
      });

      // Q11: Transient failure retries and succeeds
      const transientOrder = randomUUID();
      modeByOrder.set(transientOrder, 'transient-once');
      await publisher.publishDispatchJob({ orderId: transientOrder, source: 'ready' });
      await vi.waitFor(() => {
        expect(attemptsByOrder.get(transientOrder)).toBe(2);
      });

      // Q12 & Q10: Permanent failure exhausts attempts (3), then permits future job for same order
      const permOrder = randomUUID();
      modeByOrder.set(permOrder, 'permanent');
      const permPub = await publisher.publishDispatchJob({ orderId: permOrder, source: 'ready' });
      expect(permPub.accepted).toBe(true);
      await vi.waitFor(async () => {
        expect(attemptsByOrder.get(permOrder)).toBe(3);
        const fetched = permPub.accepted
          ? await publisher.getQueue().getJob(permPub.jobId ?? '')
          : null;
        expect(await fetched?.getState()).toBe('failed');
      });

      modeByOrder.set(permOrder, 'ok');
      await publisher.publishDispatchJob({ orderId: permOrder, source: 'reconcile' });
      await vi.waitFor(() => {
        expect(attemptsByOrder.get(permOrder)).toBe(4);
      });

      // Q13: Malformed job data is non-retryable (UnrecoverableError -> 1 attempt)
      const rawQueue = publisher.getQueue() as unknown as {
        add: (name: string, data: unknown, opts?: unknown) => Promise<{ id?: string }>;
      };
      const malformedJob = await rawQueue.add(
        DISPATCH_JOB_NAME,
        { orderId: 'bad', source: 'ready' },
        { attempts: 3 },
      );
      await vi.waitFor(async () => {
        const fetched = await publisher.getQueue().getJob(malformedJob.id ?? '');
        expect(await fetched?.getState()).toBe('failed');
        expect(fetched?.attemptsMade).toBeLessThanOrEqual(1);
      });
    } finally {
      await workerRunner.stop();
      await obliterateIsolatedBullMqQueue(publisher.getQueue(), keyPrefix);
      await publisher.close();
    }
  });

  it('Q14-Q16: shares work across 2 workers, keeps queue alive when 1 closes, and isolates prefixes', async () => {
    const p1 = makePrefix();
    const p2 = makePrefix();
    const pub1 = new DispatchPublisher({ prefix: p1.bullPrefix });
    const pub2 = new DispatchPublisher({ prefix: p2.bullPrefix });

    const seenW1: string[] = [];
    const seenW2: string[] = [];
    const seenOtherPrefix: string[] = [];

    // Deterministic barrier: hold the first job taken by w1 and w2 until both have claimed at least 1 job
    let w1FirstEntered!: () => void;
    const w1Gate = new Promise<void>((r) => {
      w1FirstEntered = r;
    });
    let w2FirstEntered!: () => void;
    const w2Gate = new Promise<void>((r) => {
      w2FirstEntered = r;
    });
    let releaseBoth!: () => void;
    const bothGate = new Promise<void>((r) => {
      releaseBoth = r;
    });

    const w1 = new DispatchWorkerRunner({
      prefix: p1.bullPrefix,
      concurrency: 1,
      processor: async (data) => {
        if (seenW1.length === 0) {
          w1FirstEntered();
          await bothGate;
        }
        seenW1.push(data.orderId);
      },
    });
    const w2 = new DispatchWorkerRunner({
      prefix: p1.bullPrefix,
      concurrency: 1,
      processor: async (data) => {
        if (seenW2.length === 0) {
          w2FirstEntered();
          await bothGate;
        }
        seenW2.push(data.orderId);
      },
    });
    const wOther = new DispatchWorkerRunner({
      prefix: p2.bullPrefix,
      concurrency: 2,
      processor: (data) => {
        seenOtherPrefix.push(data.orderId);
        return Promise.resolve();
      },
    });

    await Promise.all([w1.start(), w2.start(), wOther.start()]);

    try {
      // Q14: 12 orders shared deterministically across BOTH w1 and w2 (each processes >= 1, total 12 unique)
      const sharedOrders = Array.from({ length: 12 }, () => randomUUID());
      await Promise.all(
        sharedOrders.map((orderId) => pub1.publishDispatchJob({ orderId, source: 'ready' })),
      );
      await Promise.all([w1Gate, w2Gate]);
      releaseBoth();

      await vi.waitFor(() => {
        expect(seenW1.length + seenW2.length).toBe(12);
      });
      expect(seenW1.length).toBeGreaterThanOrEqual(1);
      expect(seenW2.length).toBeGreaterThanOrEqual(1);
      expect(new Set([...seenW1, ...seenW2]).size).toBe(12);

      // Q16: Identical orderId in isolated prefix p2 goes only to wOther
      const isolatedOrder = sharedOrders[0] ?? randomUUID();
      await pub2.publishDispatchJob({ orderId: isolatedOrder, source: 'ready' });
      await vi.waitFor(() => {
        expect(seenOtherPrefix).toEqual([isolatedOrder]);
      });

      // Q15: Closing w1 does not destroy queue; w2 continues processing
      await w1.stop();
      const afterCloseOrder = randomUUID();
      await pub1.publishDispatchJob({ orderId: afterCloseOrder, source: 'reconcile' });
      await vi.waitFor(() => {
        expect(seenW2).toContain(afterCloseOrder);
      });
    } finally {
      await Promise.all([w1.stop(), w2.stop(), wOther.stop()]);
      await obliterateIsolatedBullMqQueue(pub1.getQueue(), p1.keyPrefix);
      await obliterateIsolatedBullMqQueue(pub2.getQueue(), p2.keyPrefix);
      await pub1.close();
      await pub2.close();
    }
  });

  it('Q17-Q20: handles cold-start concurrent producers, bounded Redis outage failure, recovery, and clean handles', async () => {
    const { keyPrefix, bullPrefix } = makePrefix();

    // Q17: Cold-start 20 simultaneous producer submissions on fresh lazy connection
    const coldConn = createBullMqProducerConnection({ connectionName: 'tl-test-bull-cold' });
    const coldBundle = createDispatchQueue({ connection: coldConn, prefix: bullPrefix });
    const coldPublisher = new DispatchPublisher({
      queue: coldBundle.queue,
      connection: coldConn,
    });

    try {
      expect(['wait', 'connecting']).toContain(coldConn.status);
      const coldResults = await Promise.all(
        Array.from({ length: 20 }, () =>
          coldPublisher.publishDispatchJob({ orderId: randomUUID(), source: 'ready' }),
        ),
      );
      expect(coldResults.every((r) => r.accepted)).toBe(true);
      expect(coldConn.status).toBe('ready');

      // Q19: Recovery after disconnect/reconnect
      const reconnected = new Promise<void>((resolve) => {
        coldConn.once('ready', () => {
          resolve();
        });
      });
      coldConn.disconnect(true);
      await reconnected;
      await ensureRedisConnected(coldConn);
      const recovered = await coldPublisher.publishDispatchJob({
        orderId: randomUUID(),
        source: 'reconcile',
      });
      expect(recovered.accepted).toBe(true);
    } finally {
      await obliterateIsolatedBullMqQueue(coldBundle.queue, keyPrefix);
      await coldBundle.queue.close();
      await closeBullMqConnection(coldConn);
    }

    // Q18 & Q20: Unreachable Redis fails boundedly without unhandled rejections
    const deadConn = createBullMqProducerConnection({
      url: 'redis://127.0.0.1:6399',
      connectionName: 'tl-test-bull-dead',
      connectTimeoutMs: 250,
      commandTimeoutMs: 250,
    });
    const deadBundle = createDispatchQueue({ connection: deadConn, prefix: bullPrefix });
    const deadPublisher = new DispatchPublisher({
      queue: deadBundle.queue,
      connection: deadConn,
    });

    try {
      const started = Date.now();
      const failedRes = await deadPublisher.publishDispatchJobBestEffort({
        orderId: randomUUID(),
        source: 'ready',
      });
      const elapsed = Date.now() - started;
      expect(failedRes.accepted).toBe(false);
      expect(elapsed).toBeLessThan(3_000);
    } finally {
      await deadBundle.queue.close().catch(() => undefined);
      await closeBullMqConnection(deadConn);
    }
  });
});
