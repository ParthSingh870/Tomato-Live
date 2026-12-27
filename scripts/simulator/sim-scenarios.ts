import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import type { Client } from 'pg';
import { openTestClient, truncateTestTables } from '../../tests/database/helpers/test-database.js';
import {
  obliterateIsolatedBullMqQueue,
  removeIsolatedRedisNamespaceKeys,
} from '../../tests/database/helpers/test-redis.js';
import { isLocationFresh } from '../../src/modules/riders/rider-location.repository.js';
import {
  createEvaluationActors,
  loadMenusForRestaurants,
  RiderAgentPool,
  submitFullOrderWorkflow,
  type MenuCacheItem,
  type SimActor,
  type SimSetupFailure,
} from './sim-agents.js';
import {
  acquireSimulatorAdvisoryLock,
  createSeededPrng,
  releaseSimulatorAdvisoryLock,
  type SimulatorCliConfig,
  type SimulatorScenarioId,
} from './sim-config.js';
import {
  evaluateScenarioResult,
  type ExpirationMixEvaluationInput,
  type ScenarioEvaluationResult,
  type UnexpectedProcessExit,
} from './sim-evaluator.js';
import {
  startLiveInvariantSampler,
  verifyHistoricalInvariants,
  type HistoricalInvariantReport,
} from './sim-invariants.js';
import {
  collectDatabaseMetrics,
  HttpMetricsCollector,
  readResponseJsonOnce,
  sanitizeAppErrorCode,
  type DatabaseLifecycleMetrics,
  type HttpMetricsSnapshot,
} from './sim-metrics.js';

export interface ProcessLifecycleRecord {
  name: string;
  pid: number | undefined;
  startedOk: boolean;
  intentionalExit: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
}

export interface ScenarioRunReport {
  scenario: string;
  smoke: boolean;
  seed: number;
  artifactPath?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timedOut: boolean;
  setupFailures: SimSetupFailure[];
  failedQueueJobs: number;
  cleanupErrors: string[];
  unexpectedProcessExits: UnexpectedProcessExit[];
  processes: ProcessLifecycleRecord[];
  http: HttpMetricsSnapshot;
  db: DatabaseLifecycleMetrics;
  historical: HistoricalInvariantReport | null;
  liveSampler: {
    samplesTaken: number;
    maxObservedTotalLoad: number;
    sampleErrors: string[];
  };
  extra: Record<string, unknown>;
  evaluation: ScenarioEvaluationResult;
}

interface RawScenarioMeasurements {
  scenario: string;
  smoke: boolean;
  seed: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timedOut: boolean;
  setupFailures: SimSetupFailure[];
  failedQueueJobs: number;
  http: HttpMetricsSnapshot;
  db: DatabaseLifecycleMetrics;
  historical: HistoricalInvariantReport | null;
  liveSampler: {
    samplesTaken: number;
    maxObservedTotalLoad: number;
    sampleErrors: string[];
  };
  extra: Record<string, unknown>;
  required: {
    minOrdersCreated?: number;
    minOrdersPaid?: number;
    minOrdersReady?: number;
    minOrdersOffered?: number;
    minOrdersDelivered?: number;
    maxWaitingReadyAfterDrain?: number;
    minExpiredOffers?: number;
    minExpected4xx?: number;
    minReassignedOrders?: number;
    requireZeroFinalCapacity?: boolean;
    expirationMix?: ExpirationMixEvaluationInput;
    extraChecks?: Record<string, boolean>;
  };
}

interface SpawnedProcess {
  name: string;
  child: import('node:child_process').ChildProcess;
  record: ProcessLifecycleRecord;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  getStderr: () => string;
  waitForStdoutMatch: (pattern: RegExp, timeoutMs: number) => Promise<void>;
}

const HTTP_TIMEOUT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => {
          rejectPort(new Error('Failed to allocate ephemeral port'));
        });
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

function createSpawnedProcess(
  name: string,
  commandArgs: string[],
  envOverrides: Record<string, string>,
  unexpectedExits: UnexpectedProcessExit[],
  processRecords: ProcessLifecycleRecord[],
  useIpc = false,
): SpawnedProcess {
  const child = spawnSyncFree(commandArgs, envOverrides, useIpc);
  const record: ProcessLifecycleRecord = {
    name,
    pid: child.pid,
    startedOk: false,
    intentionalExit: false,
    exitCode: null,
    exitSignal: null,
  };
  processRecords.push(record);

  const stderrChunks: string[] = [];
  const stdoutLines: string[] = [];
  const stdoutWaiters: Array<{ pattern: RegExp; resolve: () => void }> = [];

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (stdoutLines.length < 200) {
      stdoutLines.push(text);
    }
    for (let i = stdoutWaiters.length - 1; i >= 0; i -= 1) {
      const w = stdoutWaiters[i];
      if (w && w.pattern.test(text)) {
        stdoutWaiters.splice(i, 1);
        w.resolve();
      }
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrChunks.length < 30) {
      stderrChunks.push(chunk.toString('utf8'));
    }
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    child.once('exit', (code, signal) => {
      record.exitCode = code;
      record.exitSignal = signal;
      if (!record.intentionalExit) {
        unexpectedExits.push({ name, pid: record.pid, code, signal });
      }
      res({ code, signal });
    });
  });

  const waitForStdoutMatch = async (pattern: RegExp, timeoutMs: number): Promise<void> => {
    if (stdoutLines.some((line) => pattern.test(line))) {
      record.startedOk = true;
      return;
    }
    await new Promise<void>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        rejectWait(
          new Error(
            `Process ${name} did not emit readiness log matching ${String(pattern)} within ${String(timeoutMs)}ms. stderr=${stderrChunks.join('')}`,
          ),
        );
      }, timeoutMs);
      const waiter = {
        pattern,
        resolve: () => {
          clearTimeout(timer);
          record.startedOk = true;
          resolveWait();
        },
      };
      stdoutWaiters.push(waiter);
      void exited.then(({ code, signal }) => {
        clearTimeout(timer);
        rejectWait(
          new Error(
            `Process ${name} exited early (code=${String(code)}, signal=${String(signal)}): ${stderrChunks.join('')}`,
          ),
        );
      });
    });
  };

  return {
    name,
    child,
    record,
    exited,
    getStderr: () => stderrChunks.join(''),
    waitForStdoutMatch,
  };
}

import { spawn, type ChildProcess } from 'node:child_process';

function spawnSyncFree(
  args: string[],
  envOverrides: Record<string, string>,
  useIpc: boolean,
): ChildProcess {
  return spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...envOverrides,
    },
    stdio: useIpc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  });
}

async function stopSpawnedProcess(proc: SpawnedProcess, timeoutMs = 8_000): Promise<void> {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
    return;
  }
  proc.record.intentionalExit = true;
  proc.child.kill('SIGTERM');
  const winner = await Promise.race([
    proc.exited.then(() => 'exited' as const),
    sleep(timeoutMs).then(() => 'timeout' as const),
  ]);
  if (winner === 'timeout') {
    proc.child.kill('SIGKILL');
    await proc.exited.catch(() => undefined);
  }
}

async function waitForApiReady(
  baseUrl: string,
  apiProc: SpawnedProcess,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (apiProc.child.exitCode !== null) {
      throw new Error(
        `Compiled API exited early with code ${String(apiProc.child.exitCode)}: ${apiProc.getStderr()}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.status === 200) {
        await res.text();
        apiProc.record.startedOk = true;
        return;
      }
      await res.text();
    } catch {
      // Retry until ready
    }
    await sleep(150);
  }
  throw new Error(
    `Compiled API at ${baseUrl} did not become ready within ${String(timeoutMs)}ms. stderr=${apiProc.getStderr()}`,
  );
}

async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  workerFn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) {
        await workerFn(item, idx);
      }
    }
  });
  await Promise.all(runners);
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  pollMs = 500,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await sleep(pollMs);
  }
  return await predicate();
}

interface ScenarioContext {
  baseUrl: string;
  dbClient: Client;
  redis: Redis;
  queue: Queue;
  redisKeyPrefix: string;
  bullmqPrefix: string;
  workerEnv: Record<string, string>;
  workers: SpawnedProcess[];
  unexpectedProcessExits: UnexpectedProcessExit[];
  processRecords: ProcessLifecycleRecord[];
  spawnWorker: () => Promise<SpawnedProcess>;
  stopAllWorkers: () => Promise<void>;
}

async function withScenarioEnvironment(
  scenarioName: string,
  testDbUrl: string,
  testRedisUrl: string,
  workerCount: number,
  fn: (ctx: ScenarioContext) => Promise<RawScenarioMeasurements>,
): Promise<ScenarioRunReport> {
  const runId = `${scenarioName.toLowerCase()}-${String(Date.now())}-${String(Math.floor(Math.random() * 10000))}`;
  const redisKeyPrefix = `tl-test-sim-${runId}`;
  const bullmqPrefix = `${redisKeyPrefix}-bull`;
  const port = await allocateFreePort();
  const baseUrl = `http://127.0.0.1:${String(port)}`;

  const dbClient = await openTestClient();
  let advisoryLockAcquired = false;
  let redis: Redis | null = null;
  let queueConnection: Redis | null = null;
  let queue: Queue | null = null;
  let apiProc: SpawnedProcess | null = null;
  const workers: SpawnedProcess[] = [];
  const unexpectedProcessExits: UnexpectedProcessExit[] = [];
  const processRecords: ProcessLifecycleRecord[] = [];
  const cleanupErrors: string[] = [];

  const sharedEnv: Record<string, string> = {
    NODE_ENV: 'development',
    PORT: String(port),
    LOG_LEVEL: 'info',
    DATABASE_URL: testDbUrl,
    TEST_DATABASE_URL: testDbUrl,
    DATABASE_POOL_MAX: '25',
    REDIS_URL: testRedisUrl,
    REDIS_KEY_PREFIX: redisKeyPrefix,
    ENABLE_EVAL_ACTORS: 'true',
    JWT_SECRET:
      process.env['JWT_SECRET'] ?? 'phase7d_sim_jwt_secret_minimum_32_characters_long_12345',
    PAYMENT_WEBHOOK_SECRET:
      process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345',
  };

  const spawnWorker = async (): Promise<SpawnedProcess> => {
    const w = createSpawnedProcess(
      `worker-${String(workers.length + 1)}`,
      [resolve(process.cwd(), 'dist/worker.js')],
      sharedEnv,
      unexpectedProcessExits,
      processRecords,
    );
    workers.push(w);
    await w.waitForStdoutMatch(/Dispatch worker|started|reconciler/i, 15_000);
    return w;
  };

  const stopAllWorkers = async (): Promise<void> => {
    await Promise.all(workers.map((w) => stopSpawnedProcess(w)));
    workers.length = 0;
  };

  let raw: RawScenarioMeasurements;

  try {
    await acquireSimulatorAdvisoryLock(dbClient);
    advisoryLockAcquired = true;
    await truncateTestTables(dbClient);

    redis = new Redis(testRedisUrl, { maxRetriesPerRequest: null });
    queueConnection = redis.duplicate({ maxRetriesPerRequest: null });
    queue = new Queue('tl-dispatch', {
      connection: queueConnection,
      prefix: bullmqPrefix,
    });

    apiProc = createSpawnedProcess(
      'api',
      [resolve(process.cwd(), 'dist/server.js')],
      { ...sharedEnv, LOG_LEVEL: 'warn' },
      unexpectedProcessExits,
      processRecords,
    );
    await waitForApiReady(baseUrl, apiProc);

    for (let i = 0; i < workerCount; i += 1) {
      await spawnWorker();
    }

    raw = await fn({
      baseUrl,
      dbClient,
      redis,
      queue,
      redisKeyPrefix,
      bullmqPrefix,
      workerEnv: sharedEnv,
      workers,
      unexpectedProcessExits,
      processRecords,
      spawnWorker,
      stopAllWorkers,
    });
  } finally {
    await stopAllWorkers().catch((err: unknown) => {
      cleanupErrors.push(err instanceof Error ? err.message : 'Worker stop error');
    });
    if (apiProc) {
      await stopSpawnedProcess(apiProc).catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'API stop error');
      });
    }
    if (queue) {
      await obliterateIsolatedBullMqQueue(queue, redisKeyPrefix).catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'BullMQ obliterate error');
      });
      await queue.close().catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'Queue close error');
      });
    }
    if (queueConnection) {
      await queueConnection.quit().catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'Queue connection quit error');
      });
    }
    if (redis) {
      await removeIsolatedRedisNamespaceKeys(redis, redisKeyPrefix).catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'Redis cleanup error');
      });
      await redis.quit().catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'Redis quit error');
      });
    }
    if (advisoryLockAcquired) {
      await releaseSimulatorAdvisoryLock(dbClient).catch((err: unknown) => {
        cleanupErrors.push(err instanceof Error ? err.message : 'Advisory lock release error');
      });
    }
    await dbClient.end().catch((err: unknown) => {
      cleanupErrors.push(err instanceof Error ? err.message : 'DB client end error');
    });
  }

  // Evaluate strictly AFTER cleanup completes so all cleanup errors & process exits are included
  const evaluation = evaluateScenarioResult({
    scenario: raw.scenario,
    durationMs: raw.durationMs,
    timedOut: raw.timedOut,
    setupFailures: raw.setupFailures.length,
    failedQueueJobs: raw.failedQueueJobs,
    cleanupErrors,
    unexpectedProcessExits,
    liveSampler: raw.liveSampler,
    http: raw.http,
    db: raw.db,
    historical: raw.historical,
    required: raw.required,
  });

  return {
    scenario: raw.scenario,
    smoke: raw.smoke,
    seed: raw.seed,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    durationMs: raw.durationMs,
    timedOut: raw.timedOut,
    setupFailures: raw.setupFailures,
    failedQueueJobs: raw.failedQueueJobs,
    cleanupErrors,
    unexpectedProcessExits,
    processes: processRecords,
    http: raw.http,
    db: raw.db,
    historical: raw.historical,
    liveSampler: raw.liveSampler,
    extra: raw.extra,
    evaluation,
  };
}

async function runNormalOrCompetitionScenario(
  scenarioId: 'A' | 'B',
  cli: SimulatorCliConfig,
  testDbUrl: string,
  testRedisUrl: string,
): Promise<ScenarioRunReport> {
  const isSmoke = cli.smoke;
  const orderCount = cli.orders ?? (scenarioId === 'A' ? (isSmoke ? 12 : 200) : isSmoke ? 15 : 300);
  const riderCount = cli.riders ?? (isSmoke ? 8 : 100);
  const restaurantCount = cli.restaurants ?? (isSmoke ? 3 : 10);
  const customerCount =
    cli.customers ?? (scenarioId === 'A' ? (isSmoke ? 6 : 50) : isSmoke ? 8 : 300);
  const workerCount = cli.workers ?? (scenarioId === 'A' ? 1 : 2);
  const concurrency = cli.concurrency ?? (isSmoke ? 6 : 16);
  const durationSec = scenarioId === 'B' ? (cli.durationSec ?? (isSmoke ? 5 : 120)) : 0;
  const webhookSecret = process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345';

  return withScenarioEnvironment(scenarioId, testDbUrl, testRedisUrl, workerCount, async (ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const rng = createSeededPrng(cli.seed);
    const metrics = new HttpMetricsCollector();
    const setupFailures: SimSetupFailure[] = [];

    const actors = await createEvaluationActors(
      ctx.baseUrl,
      { riders: riderCount, restaurants: restaurantCount, customers: customerCount, capacity: 2 },
      metrics,
    );
    const menus = await loadMenusForRestaurants(
      ctx.baseUrl,
      actors.restaurants,
      actors.customers[0]?.token ?? '',
      metrics,
    );

    const riderPool = new RiderAgentPool({
      baseUrl: ctx.baseUrl,
      riders: actors.riders,
      metrics,
      rng: createSeededPrng(cli.seed + 1),
      mode: 'normal',
    });

    const sampler = startLiveInvariantSampler(ctx.dbClient, 2_000);
    let timedOut: boolean;
    let submissionDurationMs: number;
    let drainDurationMs: number;
    let boundarySnapshot: Record<string, unknown> | null = null;
    const setBoundarySnapshot = (snap: Record<string, unknown>): void => {
      boundarySnapshot = snap;
    };
    const getBoundarySnapshot = (): Record<string, unknown> | null => boundarySnapshot;

    try {
      await riderPool.sendInitialPings();
      riderPool.start();

      const orderIndices = Array.from({ length: orderCount }, (_, i) => i);
      const submitStartMs = performance.now();

      if (scenarioId === 'B' && durationSec > 0) {
        const batchWindowMs = durationSec * 1_000;
        const scheduleDelays = orderIndices
          .map(() => Math.floor(rng() * batchWindowMs))
          .sort((a, b) => a - b);

        // Schedule exact 120-second boundary snapshot independently of submission completion
        const boundaryPromise = (async () => {
          await sleep(batchWindowMs);
          const actualElapsedMs = Math.round(performance.now() - submitStartMs);
          const snapHttp = metrics.snapshot();
          const snapDb = await ctx.dbClient.query<{
            created: number;
            paid: number;
            ready: number;
            offered: number;
            accepted: number;
            picked_up: number;
            delivered: number;
            waiting: number;
            processing: number;
          }>(`
            SELECT
              (SELECT count(*)::int FROM orders) AS created,
              (SELECT count(*)::int FROM orders WHERE payment_status = 'SUCCEEDED') AS paid,
              (SELECT count(*)::int FROM orders WHERE ready_at IS NOT NULL) AS ready,
              (SELECT count(DISTINCT order_id)::int FROM dispatch_offers) AS offered,
              (SELECT count(DISTINCT order_id)::int FROM dispatch_offers WHERE accepted_at IS NOT NULL) AS accepted,
              (SELECT count(*)::int FROM orders WHERE picked_up_at IS NOT NULL) AS picked_up,
              (SELECT count(*)::int FROM orders WHERE status = 'DELIVERED') AS delivered,
              (SELECT count(*)::int FROM orders o WHERE o.status = 'READY'
                AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE)) AS waiting,
              (SELECT count(*)::int FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')) AS processing
          `);
          const row = snapDb.rows[0];
          setBoundarySnapshot({
            capturedAt: new Date().toISOString(),
            targetWindowMs: batchWindowMs,
            actualElapsedMs,
            driftMs: actualElapsedMs - batchWindowMs,
            requestsSubmitted: snapHttp.totalRequests,
            failedRequests:
              snapHttp.unexpected4xx + snapHttp.unexpected5xx + snapHttp.networkFailures,
            ordersCreated: row?.created ?? 0,
            ordersPaid: row?.paid ?? 0,
            ordersReady: row?.ready ?? 0,
            ordersReceivingOffers: row?.offered ?? 0,
            ordersAcceptedByRiders: row?.accepted ?? 0,
            ordersPickedUp: row?.picked_up ?? 0,
            ordersDelivered: row?.delivered ?? 0,
            ordersWaiting: row?.waiting ?? 0,
            ordersStillProcessing: row?.processing ?? 0,
          });
        })();

        await Promise.all([
          boundaryPromise,
          runWithConcurrency(orderIndices, concurrency, async (idx) => {
            const targetDelay = scheduleDelays[idx] ?? 0;
            const waitMs = targetDelay - (performance.now() - submitStartMs);
            if (waitMs > 0) {
              await sleep(waitMs);
            }
            const customer = actors.customers[idx % actors.customers.length] as SimActor;
            const rest = actors.restaurants[idx % actors.restaurants.length] as SimActor;
            const menu = menus.get(rest.id) as MenuCacheItem[];
            await submitFullOrderWorkflow({
              baseUrl: ctx.baseUrl,
              orderIndex: idx,
              customer,
              restaurant: rest,
              menuItems: menu,
              webhookSecret,
              rng,
              metrics,
              failures: setupFailures,
            });
          }),
        ]);
      } else {
        await runWithConcurrency(orderIndices, concurrency, async (idx) => {
          const customer = actors.customers[idx % actors.customers.length] as SimActor;
          const rest = actors.restaurants[idx % actors.restaurants.length] as SimActor;
          const menu = menus.get(rest.id) as MenuCacheItem[];
          await submitFullOrderWorkflow({
            baseUrl: ctx.baseUrl,
            orderIndex: idx,
            customer,
            restaurant: rest,
            menuItems: menu,
            webhookSecret,
            rng,
            metrics,
            failures: setupFailures,
          });
        });
      }

      submissionDurationMs = Math.round(performance.now() - submitStartMs);
      const drainStartMs = performance.now();
      const drainTimeoutMs = isSmoke ? 60_000 : 180_000;
      const drained = await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM orders WHERE status = 'DELIVERED'`,
        );
        return (r.rows[0]?.cnt ?? 0) >= orderCount;
      }, drainTimeoutMs);
      drainDurationMs = Math.round(performance.now() - drainStartMs);
      timedOut = !drained;
    } finally {
      await riderPool.stop();
      await sampler.stop();
    }

    const durationMs = Math.round(performance.now() - startMs);
    const failedQueueJobs = await ctx.queue.getFailedCount();
    const db = await collectDatabaseMetrics(ctx.dbClient);
    const historical = await verifyHistoricalInvariants(ctx.dbClient);
    const ordersPerSecond = Number(
      (db.ordersDelivered / Math.max(0.001, durationMs / 1_000)).toFixed(2),
    );

    const finalBoundarySnapshot = getBoundarySnapshot();
    return {
      scenario: scenarioId,
      smoke: isSmoke,
      seed: cli.seed,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
      timedOut,
      setupFailures,
      failedQueueJobs,
      http: metrics.snapshot(),
      db,
      historical,
      liveSampler: sampler.getStats(),
      extra: {
        orderCount,
        riderCount,
        restaurantCount,
        customerCount,
        workerCount,
        durationSec,
        submissionDurationMs,
        drainDurationMs,
        ordersPerSecond,
        ...(finalBoundarySnapshot ? { boundarySnapshot: finalBoundarySnapshot } : {}),
      },
      required: {
        minOrdersCreated: orderCount,
        minOrdersPaid: orderCount,
        minOrdersReady: orderCount,
        minOrdersOffered: orderCount,
        minOrdersDelivered: orderCount,
        maxWaitingReadyAfterDrain: 0,
        requireZeroFinalCapacity: true,
        ...(scenarioId === 'B'
          ? {
              extraChecks: {
                boundarySnapshotCaptured: finalBoundarySnapshot !== null,
              },
            }
          : {}),
      },
    };
  });
}

async function runCapacitySaturationScenario(
  cli: SimulatorCliConfig,
  testDbUrl: string,
  testRedisUrl: string,
): Promise<ScenarioRunReport> {
  const isSmoke = cli.smoke;
  const orderCount = cli.orders ?? (isSmoke ? 20 : 300);
  const riderCount = cli.riders ?? (isSmoke ? 6 : 100);
  const restaurantCount = cli.restaurants ?? (isSmoke ? 3 : 10);
  const customerCount = cli.customers ?? (isSmoke ? 6 : 50);
  const capacity = 2;
  const maxSlots = riderCount * capacity;
  const workerCount = cli.workers ?? (isSmoke ? 1 : 2);
  const concurrency = cli.concurrency ?? (isSmoke ? 8 : 20);
  const webhookSecret = process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345';

  return withScenarioEnvironment('C', testDbUrl, testRedisUrl, workerCount, async (ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const rng = createSeededPrng(cli.seed);
    const metrics = new HttpMetricsCollector();
    const setupFailures: SimSetupFailure[] = [];

    const actors = await createEvaluationActors(
      ctx.baseUrl,
      { riders: riderCount, restaurants: restaurantCount, customers: customerCount, capacity },
      metrics,
    );
    const menus = await loadMenusForRestaurants(
      ctx.baseUrl,
      actors.restaurants,
      actors.customers[0]?.token ?? '',
      metrics,
    );

    const riderPool = new RiderAgentPool({
      baseUrl: ctx.baseUrl,
      riders: actors.riders,
      metrics,
      rng: createSeededPrng(cli.seed + 2),
      mode: 'holdDelivery',
    });

    const sampler = startLiveInvariantSampler(ctx.dbClient, 1_500);
    let timedOut: boolean;
    let saturationSnapshot: {
      reachedSaturation: boolean;
      observedActiveLoad: number;
      waitingReadyOrders: number;
      capacityViolationsDuringBurst: number;
    };

    try {
      await riderPool.sendInitialPings();
      riderPool.start();

      const orderIndices = Array.from({ length: orderCount }, (_, i) => i);
      await runWithConcurrency(orderIndices, concurrency, async (idx) => {
        const customer = actors.customers[idx % actors.customers.length] as SimActor;
        const rest = actors.restaurants[idx % actors.restaurants.length] as SimActor;
        const menu = menus.get(rest.id) as MenuCacheItem[];
        await submitFullOrderWorkflow({
          baseUrl: ctx.baseUrl,
          orderIndex: idx,
          customer,
          restaurant: rest,
          menuItems: menu,
          webhookSecret,
          rng,
          metrics,
          failures: setupFailures,
        });
      });

      const reachedSat = await waitForCondition(
        async () => {
          const r = await ctx.dbClient.query<{ load: number; waiting: number }>(
            `SELECT
               (SELECT COALESCE(SUM(reserved + active_load), 0)::int FROM riders) AS load,
               (SELECT count(*)::int FROM orders o WHERE o.status = 'READY'
                 AND NOT EXISTS (
                   SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status IN ('PENDING', 'ACCEPTED')
                 )) AS waiting`,
          );
          const load = r.rows[0]?.load ?? 0;
          const waiting = r.rows[0]?.waiting ?? 0;
          return load >= Math.min(maxSlots, orderCount) && waiting > 0;
        },
        isSmoke ? 30_000 : 90_000,
      );

      const snapRes = await ctx.dbClient.query<{ load: number; waiting: number; viol: number }>(
        `SELECT
           (SELECT COALESCE(SUM(reserved + active_load), 0)::int FROM riders) AS load,
           (SELECT count(*)::int FROM orders o WHERE o.status = 'READY'
             AND NOT EXISTS (
               SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status IN ('PENDING', 'ACCEPTED')
             )) AS waiting,
           (SELECT count(*)::int FROM riders WHERE (reserved + active_load) > capacity) AS viol`,
      );
      saturationSnapshot = {
        reachedSaturation: reachedSat,
        observedActiveLoad: snapRes.rows[0]?.load ?? 0,
        waitingReadyOrders: snapRes.rows[0]?.waiting ?? 0,
        capacityViolationsDuringBurst: snapRes.rows[0]?.viol ?? 0,
      };

      riderPool.setMode('normal');
      riderPool.releaseDeliveries();

      const drained = await waitForCondition(
        async () => {
          const r = await ctx.dbClient.query<{ cnt: number }>(
            `SELECT count(*)::int AS cnt FROM orders WHERE status = 'DELIVERED'`,
          );
          return (r.rows[0]?.cnt ?? 0) >= orderCount;
        },
        isSmoke ? 60_000 : 180_000,
      );
      timedOut = !drained;
    } finally {
      await riderPool.stop();
      await sampler.stop();
    }

    const failedQueueJobs = await ctx.queue.getFailedCount();
    const db = await collectDatabaseMetrics(ctx.dbClient);
    const historical = await verifyHistoricalInvariants(ctx.dbClient);

    return {
      scenario: 'C',
      smoke: isSmoke,
      seed: cli.seed,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startMs),
      timedOut,
      setupFailures,
      failedQueueJobs,
      http: metrics.snapshot(),
      db,
      historical,
      liveSampler: sampler.getStats(),
      extra: {
        maxSlots,
        databasePoolMax: 25,
        saturationSnapshot,
      },
      required: {
        minOrdersCreated: orderCount,
        minOrdersPaid: orderCount,
        minOrdersReady: orderCount,
        minOrdersOffered: orderCount,
        minOrdersDelivered: orderCount,
        maxWaitingReadyAfterDrain: 0,
        requireZeroFinalCapacity: true,
        extraChecks: {
          reachedCapacitySaturation: saturationSnapshot.reachedSaturation,
          waitingOrdersObservedDuringBurst: saturationSnapshot.waitingReadyOrders > 0,
          activeLoadWithinMaxSlots: saturationSnapshot.observedActiveLoad <= maxSlots,
          zeroCapacityViolationsDuringBurst: saturationSnapshot.capacityViolationsDuringBurst === 0,
        },
      },
    };
  });
}

async function runExpirationAndOfflineScenario(
  cli: SimulatorCliConfig,
  testDbUrl: string,
  testRedisUrl: string,
): Promise<ScenarioRunReport> {
  const isSmoke = cli.smoke;
  const orderCount = cli.orders ?? (isSmoke ? 10 : 60);
  const riderCount = cli.riders ?? (isSmoke ? 6 : 12);
  const restaurantCount = cli.restaurants ?? (isSmoke ? 2 : 4);
  const customerCount = cli.customers ?? (isSmoke ? 4 : 15);
  const probeOrderCount = 5;
  const webhookSecret = process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345';

  return withScenarioEnvironment('D', testDbUrl, testRedisUrl, 1, async (ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const rng = createSeededPrng(cli.seed);
    const metrics = new HttpMetricsCollector();
    const setupFailures: SimSetupFailure[] = [];

    const actors = await createEvaluationActors(
      ctx.baseUrl,
      { riders: riderCount, restaurants: restaurantCount, customers: customerCount, capacity: 2 },
      metrics,
    );
    const menus = await loadMenusForRestaurants(
      ctx.baseUrl,
      actors.restaurants,
      actors.customers[0]?.token ?? '',
      metrics,
    );

    const riderPool = new RiderAgentPool({
      baseUrl: ctx.baseUrl,
      riders: actors.riders,
      metrics,
      rng: createSeededPrng(cli.seed + 3),
      mode: 'expirationMix',
    });

    const sampler = startLiveInvariantSampler(ctx.dbClient, 2_000);
    let timedOut: boolean;
    let offlineVerification: {
      initiallyOnlineEligible: boolean;
      staleTimestampVerified: boolean;
      probeOrdersCreated: number;
      probeOrdersOfferedToOnlineRiders: number;
      offersIssuedToOfflineRiderWhileOffline: number;
      getOffersValidDuringOffline: boolean;
      reactivatedAfterResume: boolean;
    };

    const offlineRider = actors.riders[0] as SimActor & { capacity: number };
    const targetRestaurant = actors.restaurants[0] as SimActor;
    const targetMenu = menus.get(targetRestaurant.id) as MenuCacheItem[];

    try {
      await riderPool.sendInitialPings();
      // Place designated rider nearest to target restaurant and confirm Redis freshness
      await riderPool.sendSpecificLocationPing(offlineRider, { lat: 25.61, lng: 85.12 });
      const lastSeenKey = `${ctx.redisKeyPrefix}:{riders}:last-seen`;
      const initialScore = await ctx.redis.zscore(lastSeenKey, offlineRider.id.toLowerCase());
      const initiallyOnline =
        initialScore !== null && isLocationFresh(Number(initialScore), Date.now(), 60_000);

      riderPool.start();
      // Pause offlineRider's pings from the start of the main workload so it naturally passes 60s
      riderPool.pauseLocationPings(offlineRider.id);
      const offlinePausedAtIso = new Date().toISOString();
      if (!offlinePausedAtIso) {
        throw new Error('Missing timestamp');
      }

      const orderIndices = Array.from({ length: orderCount }, (_, i) => i);
      await runWithConcurrency(orderIndices, isSmoke ? 4 : 8, async (idx) => {
        const customer = actors.customers[idx % actors.customers.length] as SimActor;
        const rest = actors.restaurants[idx % actors.restaurants.length] as SimActor;
        const menu = menus.get(rest.id) as MenuCacheItem[];
        await submitFullOrderWorkflow({
          baseUrl: ctx.baseUrl,
          orderIndex: idx,
          customer,
          restaurant: rest,
          menuItems: menu,
          webhookSecret,
          rng,
          metrics,
          failures: setupFailures,
        });
      });

      // Wait until at least 1 expiration + reassignment occurs and >62s since offlineRider paused
      await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ exp: number }>(
          `SELECT count(*)::int AS exp FROM dispatch_offers WHERE status = 'EXPIRED'`,
        );
        return (r.rows[0]?.exp ?? 0) >= 1;
      }, 60_000);

      const elapsedMs = performance.now() - startMs;
      if (elapsedMs < 62_000) {
        await sleep(62_000 - elapsedMs);
      }

      // Switch to normal mode so remaining main workload and 5 probe orders finish cleanly
      riderPool.setMode('normal');

      // Step 5: Verify Redis timestamp units with actual isLocationFresh() production helper
      const staleScore = await ctx.redis.zscore(lastSeenKey, offlineRider.id.toLowerCase());
      const locationKey = `${ctx.redisKeyPrefix}:{riders}:location:${offlineRider.id.toLowerCase()}`;
      const locationExists = await ctx.redis.exists(locationKey);
      const staleTimestampVerified =
        locationExists === 0 ||
        staleScore === null ||
        !isLocationFresh(Number(staleScore), Date.now(), 60_000);

      // Step 7-9: Keep offlineRider offline, create 5 additional nearby paid READY probe orders
      const probeOrderIds: string[] = [];
      const probeStartIso = new Date().toISOString();
      for (let p = 0; p < probeOrderCount; p += 1) {
        const customer = actors.customers[p % actors.customers.length] as SimActor;
        const id = await submitFullOrderWorkflow({
          baseUrl: ctx.baseUrl,
          orderIndex: orderCount + p,
          customer,
          restaurant: targetRestaurant,
          menuItems: targetMenu,
          webhookSecret,
          rng,
          metrics,
          failures: setupFailures,
        });
        if (id) probeOrderIds.push(id);
      }

      const probesOffered = await waitForCondition(async () => {
        if (probeOrderIds.length < probeOrderCount) return false;
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(DISTINCT order_id)::int AS cnt FROM dispatch_offers WHERE order_id = ANY($1::uuid[])`,
          [probeOrderIds],
        );
        return (r.rows[0]?.cnt ?? 0) >= probeOrderCount;
      }, 30_000);

      const offlineOffersRes = await ctx.dbClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM dispatch_offers
         WHERE rider_id = $1::uuid AND offered_at >= $2::timestamptz`,
        [offlineRider.id, probeStartIso],
      );
      const offersDuringOffline = offlineOffersRes.rows[0]?.cnt ?? -1;

      // Step 10: Validate GET /offers response shape while offline
      const offersRes = await fetch(`${ctx.baseUrl}/api/riders/${offlineRider.id}/offers`, {
        headers: { Authorization: `Bearer ${offlineRider.token}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const { json: rawOffersJson, rawText: offersRaw } = await readResponseJsonOnce(offersRes);
      const offersJson = rawOffersJson as {
        offers?: unknown[];
      } | null;
      metrics.recordResponse(offersRes.status, {
        operation: 'poll_offers',
        errorCode:
          offersRes.status >= 400
            ? sanitizeAppErrorCode(offersRaw, offersJson ?? undefined)
            : undefined,
      });
      const getOffersValid = offersRes.status === 200 && Array.isArray(offersJson?.offers);

      // Step 11-12: Resume location pings and verify reactivation
      riderPool.resumeLocationPings(offlineRider.id);
      await riderPool.sendSpecificLocationPing(offlineRider, { lat: 25.61, lng: 85.12 });
      const resumedScore = await ctx.redis.zscore(lastSeenKey, offlineRider.id.toLowerCase());
      const reactivated =
        resumedScore !== null && isLocationFresh(Number(resumedScore), Date.now(), 60_000);

      offlineVerification = {
        initiallyOnlineEligible: initiallyOnline,
        staleTimestampVerified,
        probeOrdersCreated: probeOrderIds.length,
        probeOrdersOfferedToOnlineRiders: probesOffered ? probeOrderIds.length : 0,
        offersIssuedToOfflineRiderWhileOffline: offersDuringOffline,
        getOffersValidDuringOffline: getOffersValid,
        reactivatedAfterResume: reactivated,
      };

      const totalExpectedOrders = orderCount + probeOrderCount;
      const drained = await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM orders WHERE status = 'DELIVERED'`,
        );
        return (r.rows[0]?.cnt ?? 0) >= totalExpectedOrders;
      }, 120_000);
      timedOut = !drained;
    } finally {
      await riderPool.stop();
      await sampler.stop();
    }

    const failedQueueJobs = await ctx.queue.getFailedCount();
    const db = await collectDatabaseMetrics(ctx.dbClient);
    const historical = await verifyHistoricalInvariants(ctx.dbClient);
    const mixStats = riderPool.getExpirationMixStats();

    return {
      scenario: 'D',
      smoke: isSmoke,
      seed: cli.seed,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startMs),
      timedOut,
      setupFailures,
      failedQueueJobs,
      http: metrics.snapshot(),
      db,
      historical,
      liveSampler: sampler.getStats(),
      extra: {
        mainWorkloadOrders: orderCount,
        offlineProbeOrders: probeOrderCount,
        expirationMixStats: mixStats,
        offlineVerification,
      },
      required: {
        minOrdersCreated: orderCount + probeOrderCount,
        minOrdersDelivered: orderCount + probeOrderCount,
        minExpiredOffers: 1,
        minReassignedOrders: 1,
        minExpected4xx: 1,
        maxWaitingReadyAfterDrain: 0,
        requireZeroFinalCapacity: true,
        expirationMix: mixStats,
        extraChecks: {
          offlineInitiallyEligible: offlineVerification.initiallyOnlineEligible,
          offlineStaleVerified: offlineVerification.staleTimestampVerified,
          offlineProbesOfferedToOnline:
            offlineVerification.probeOrdersOfferedToOnlineRiders === probeOrderCount,
          offlineRiderReceivedZeroNewOffers:
            offlineVerification.offersIssuedToOfflineRiderWhileOffline === 0,
          offlineGetOffersValid: offlineVerification.getOffersValidDuringOffline,
          offlineRiderReactivated: offlineVerification.reactivatedAfterResume,
        },
      },
    };
  });
}

async function runWorkerFailureRecoveryScenario(
  cli: SimulatorCliConfig,
  testDbUrl: string,
  testRedisUrl: string,
): Promise<ScenarioRunReport> {
  const isSmoke = cli.smoke;
  const webhookSecret = process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345';

  return withScenarioEnvironment('E', testDbUrl, testRedisUrl, 0, async (ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const rng = createSeededPrng(cli.seed);
    const metrics = new HttpMetricsCollector();
    const setupFailures: SimSetupFailure[] = [];

    const actors = await createEvaluationActors(
      ctx.baseUrl,
      { riders: 6, restaurants: 2, customers: 5, capacity: 2 },
      metrics,
    );
    const menus = await loadMenusForRestaurants(
      ctx.baseUrl,
      actors.restaurants,
      actors.customers[0]?.token ?? '',
      metrics,
    );
    const riderPool = new RiderAgentPool({
      baseUrl: ctx.baseUrl,
      riders: actors.riders,
      metrics,
      rng: createSeededPrng(cli.seed + 4),
      mode: 'normal',
    });

    const sampler = startLiveInvariantSampler(ctx.dbClient, 2_000);
    let timedOut: boolean;
    let e1Passed: boolean;
    let e2Passed: boolean;
    let e3Passed: boolean;
    let e3Evidence: Record<string, unknown>;
    let e3Child: SpawnedProcess | null = null;
    let qeConn: Redis | null = null;
    let queueEvents: QueueEvents | null = null;

    try {
      await riderPool.sendInitialPings();
      riderPool.start();

      // E1: Worker down during READY, then started -> reconciler/queue recovers all orders
      const e1Count = isSmoke ? 4 : 10;
      for (let i = 0; i < e1Count; i += 1) {
        const customer = actors.customers[i % actors.customers.length] as SimActor;
        const rest = actors.restaurants[i % actors.restaurants.length] as SimActor;
        const menu = menus.get(rest.id) as MenuCacheItem[];
        await submitFullOrderWorkflow({
          baseUrl: ctx.baseUrl,
          orderIndex: i,
          customer,
          restaurant: rest,
          menuItems: menu,
          webhookSecret,
          rng,
          metrics,
          failures: setupFailures,
        });
      }
      await sleep(1_500);
      const e1BeforeRes = await ctx.dbClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM dispatch_offers`,
      );
      const zeroOffersWhileDown = (e1BeforeRes.rows[0]?.cnt ?? 0) === 0;

      await ctx.spawnWorker();
      const e1Drained = await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM orders WHERE status = 'DELIVERED'`,
        );
        return (r.rows[0]?.cnt ?? 0) >= e1Count;
      }, 60_000);
      e1Passed = zeroOffersWhileDown && e1Drained;

      // E2: Worker down across 30s offer expiry -> reconciler expires offers and re-dispatches
      await riderPool.stop();
      const e2Count = isSmoke ? 2 : 5;
      for (let i = 0; i < e2Count; i += 1) {
        const customer = actors.customers[i % actors.customers.length] as SimActor;
        const rest = actors.restaurants[i % actors.restaurants.length] as SimActor;
        const menu = menus.get(rest.id) as MenuCacheItem[];
        await submitFullOrderWorkflow({
          baseUrl: ctx.baseUrl,
          orderIndex: e1Count + i,
          customer,
          restaurant: rest,
          menuItems: menu,
          webhookSecret,
          rng,
          metrics,
          failures: setupFailures,
        });
      }
      const e2OffersCreated = await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM dispatch_offers WHERE status = 'PENDING'`,
        );
        return (r.rows[0]?.cnt ?? 0) >= e2Count;
      }, 20_000);

      await ctx.stopAllWorkers();
      await sleep(32_000);

      await riderPool.sendInitialPings();
      riderPool.setMode('normal');
      riderPool.start();
      await ctx.spawnWorker();

      const e2Drained = await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ deliv: number; exp: number }>(
          `SELECT
             (SELECT count(*)::int FROM orders WHERE status = 'DELIVERED') AS deliv,
             (SELECT count(*)::int FROM dispatch_offers WHERE status = 'EXPIRED') AS exp`,
        );
        return (r.rows[0]?.deliv ?? 0) >= e1Count + e2Count && (r.rows[0]?.exp ?? 0) >= e2Count;
      }, 60_000);
      e2Passed = e2OffersCreated && e2Drained;

      // E3: Child worker SIGKILL after commit before BullMQ ack -> exact same jobId stalled recovery
      await ctx.stopAllWorkers();
      riderPool.pauseOfferAcceptance();

      qeConn = ctx.redis.duplicate({ maxRetriesPerRequest: null });
      queueEvents = new QueueEvents('tl-dispatch', {
        connection: qeConn,
        prefix: ctx.bullmqPrefix,
      });
      await queueEvents.waitUntilReady();

      const stalledJobIds = new Set<string>();
      const completedJobIds = new Set<string>();
      queueEvents.on('stalled', ({ jobId }) => {
        stalledJobIds.add(jobId);
      });
      queueEvents.on('completed', ({ jobId }) => {
        completedJobIds.add(jobId);
      });

      e3Child = createSpawnedProcess(
        'e3-worker',
        [
          resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
          resolve(process.cwd(), 'scripts/simulator/sim-e3-worker.ts'),
        ],
        { ...ctx.workerEnv, SIM_E3_BULL_PREFIX: ctx.bullmqPrefix },
        ctx.unexpectedProcessExits,
        ctx.processRecords,
        true,
      );

      const e3ReadyPromise = new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
          rejectReady(new Error(`E3 worker ready timeout: ${e3Child?.getStderr() ?? ''}`));
        }, 15_000);
        e3Child?.child.on('message', (msg: unknown) => {
          if (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as { type?: string }).type === 'E3_WORKER_READY'
          ) {
            clearTimeout(timer);
            if (e3Child) e3Child.record.startedOk = true;
            resolveReady();
          }
        });
      });

      const ipcPromise = new Promise<{ orderId: string; jobId: string }>(
        (resolveIpc, rejectIpc) => {
          const timer = setTimeout(() => {
            rejectIpc(new Error(`E3 child IPC timeout: ${e3Child?.getStderr() ?? ''}`));
          }, 25_000);
          e3Child?.child.on('message', (msg: unknown) => {
            if (
              typeof msg === 'object' &&
              msg !== null &&
              (msg as { type?: string }).type === 'E3_COMMITTED_BEFORE_ACK'
            ) {
              clearTimeout(timer);
              const payload = msg as { orderId: string; jobId: string };
              resolveIpc({ orderId: payload.orderId, jobId: payload.jobId });
            }
          });
        },
      );
      await e3ReadyPromise;

      const e3Customer = actors.customers[0] as SimActor;
      const e3Rest = actors.restaurants[0] as SimActor;
      const e3Menu = menus.get(e3Rest.id) as MenuCacheItem[];
      const e3OrderId = await submitFullOrderWorkflow({
        baseUrl: ctx.baseUrl,
        orderIndex: e1Count + e2Count,
        customer: e3Customer,
        restaurant: e3Rest,
        menuItems: e3Menu,
        webhookSecret,
        rng,
        metrics,
        failures: setupFailures,
      });

      const ipcResult = await ipcPromise;
      const targetOrderId = e3OrderId ?? ipcResult.orderId;
      const originalJobId = ipcResult.jobId;

      // Verify pre-kill state: 1 PENDING offer, 1 OFFER_CREATED event, 1 reserved, active BullMQ job
      const preKillRes = await ctx.dbClient.query<{
        offer_id: string;
        offered_at: Date;
        reserved: number;
        events_cnt: number;
      }>(
        `SELECT
           d.id AS offer_id,
           d.offered_at,
           r.reserved,
           (SELECT count(*)::int FROM order_events e WHERE e.order_id = d.order_id AND e.type = 'OFFER_CREATED') AS events_cnt
         FROM dispatch_offers d
         JOIN riders r ON r.id = d.rider_id
         WHERE d.order_id = $1::uuid AND d.status = 'PENDING'`,
        [targetOrderId],
      );
      const preKillJob = await ctx.queue.getJob(originalJobId);
      const preKillJobState = (await preKillJob?.getState()) ?? 'missing';
      const preKillRow = preKillRes.rows[0];
      const preKillValid =
        preKillRes.rows.length === 1 &&
        preKillRow !== undefined &&
        preKillRow.reserved === 1 &&
        preKillRow.events_cnt === 1 &&
        preKillJobState === 'active';
      const originalOfferId = preKillRow?.offer_id ?? '';

      // Intentional E3 crash injection
      e3Child.record.intentionalExit = true;
      e3Child.child.kill('SIGKILL');
      await e3Child.exited;
      e3Child = null;

      // Start replacement worker using the same queue (stalled recovery via BullMQ lock expiry)
      // Wait up to 35s for BullMQ stalled check + job completion of the exact originalJobId
      await ctx.spawnWorker();
      const jobRecovered = await waitForCondition(async () => {
        if (completedJobIds.has(originalJobId)) return true;
        const job = await ctx.queue.getJob(originalJobId);
        const st = (await job?.getState()) ?? 'missing';
        return st === 'completed';
      }, 35_000);

      // Verify post-recovery DB state BEFORE resuming rider acceptance
      const postRecoveryRes = await ctx.dbClient.query<{
        offer_id: string;
        status: string;
        total_offers: number;
        events_cnt: number;
      }>(
        `SELECT
           d.id AS offer_id,
           d.status,
           (SELECT count(*)::int FROM dispatch_offers WHERE order_id = $1::uuid) AS total_offers,
           (SELECT count(*)::int FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_CREATED') AS events_cnt
         FROM dispatch_offers d
         WHERE d.order_id = $1::uuid`,
        [targetOrderId],
      );
      const postRow = postRecoveryRes.rows[0];
      const postRecoveryValid =
        postRecoveryRes.rows.length === 1 &&
        postRow !== undefined &&
        postRow.offer_id === originalOfferId &&
        postRow.status === 'PENDING' &&
        postRow.total_offers === 1 &&
        postRow.events_cnt === 1;

      riderPool.resumeOfferAcceptance();
      const totalOrders = e1Count + e2Count + 1;
      const e3Drained = await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM orders WHERE status = 'DELIVERED'`,
        );
        return (r.rows[0]?.cnt ?? 0) >= totalOrders;
      }, 45_000);

      e3Evidence = {
        orderId: targetOrderId,
        originalJobId,
        originalOfferId,
        preKillJobState,
        preKillValid,
        stalledEventObserved: stalledJobIds.has(originalJobId),
        exactJobIdCompletedAfterRecovery: jobRecovered,
        postRecoveryValid,
        e3Drained,
      };
      e3Passed = preKillValid && jobRecovered && postRecoveryValid && e3Drained;
      timedOut = !(e1Passed && e2Passed && e3Passed);
    } finally {
      if (e3Child) {
        await stopSpawnedProcess(e3Child);
      }
      if (queueEvents) {
        await queueEvents.close().catch(() => undefined);
      }
      if (qeConn) {
        await qeConn.quit().catch(() => undefined);
      }
      await riderPool.stop();
      await sampler.stop();
    }

    const failedQueueJobs = await ctx.queue.getFailedCount();
    const db = await collectDatabaseMetrics(ctx.dbClient);
    const historical = await verifyHistoricalInvariants(ctx.dbClient);

    return {
      scenario: 'E',
      smoke: isSmoke,
      seed: cli.seed,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startMs),
      timedOut,
      setupFailures,
      failedQueueJobs,
      http: metrics.snapshot(),
      db,
      historical,
      liveSampler: sampler.getStats(),
      extra: { e1Passed, e2Passed, e3Passed, e3Evidence },
      required: {
        requireZeroFinalCapacity: true,
        maxWaitingReadyAfterDrain: 0,
        extraChecks: {
          e1WorkerDownDuringReadyRecovered: e1Passed,
          e2WorkerDownAcrossExpiryRecovered: e2Passed,
          e3SigkillStalledJobRecoveredIdempotently: e3Passed,
        },
      },
    };
  });
}

async function runHttpConcurrencyScenario(
  cli: SimulatorCliConfig,
  testDbUrl: string,
  testRedisUrl: string,
): Promise<ScenarioRunReport> {
  const webhookSecret = process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345';
  return withScenarioEnvironment('F', testDbUrl, testRedisUrl, 1, async (ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const metrics = new HttpMetricsCollector();
    const setupFailures: SimSetupFailure[] = [];

    const actors = await createEvaluationActors(
      ctx.baseUrl,
      { riders: 3, restaurants: 1, customers: 1, capacity: 2 },
      metrics,
    );
    const customer = actors.customers[0] as SimActor;
    const rest = actors.restaurants[0] as SimActor;
    const menus = await loadMenusForRestaurants(ctx.baseUrl, [rest], customer.token, metrics);
    const item = (menus.get(rest.id) as MenuCacheItem[])[0] as MenuCacheItem;

    const riderPool = new RiderAgentPool({
      baseUrl: ctx.baseUrl,
      riders: actors.riders,
      metrics,
      rng: createSeededPrng(cli.seed + 5),
      mode: 'normal',
    });
    await riderPool.sendInitialPings();

    const sampler = startLiveInvariantSampler(ctx.dbClient, 2_000);
    let idempotentOrderRacePassed: boolean;
    let idempotentPaymentRacePassed: boolean;
    let duplicateAcceptRacePassed = false;

    try {
      // 1. 20 concurrent POST /api/orders with identical Idempotency-Key
      const idemKey = `sim-f-idem-${String(cli.seed)}`;
      const orderPayload = JSON.stringify({
        restaurant_id: rest.id,
        items: [{ menu_item_id: item.id, quantity: 1 }],
        delivery_location: { lat: 25.61, lng: 85.12 },
      });
      const orderResponses = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const r = await fetch(`${ctx.baseUrl}/api/orders`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': idemKey,
            },
            body: orderPayload,
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          });
          const { json: rawBody, rawText } = await readResponseJsonOnce(r);
          const body = rawBody as {
            id?: string;
            total?: number;
          } | null;
          metrics.recordResponse(r.status, {
            operation: 'create_order',
            errorCode:
              r.status >= 400 ? sanitizeAppErrorCode(rawText, body ?? undefined) : undefined,
          });
          return { status: r.status, id: body?.id ?? '', total: body?.total ?? 0 };
        }),
      );
      const uniqueIds = new Set(orderResponses.map((r) => r.id).filter(Boolean));
      const createdCount = orderResponses.filter((r) => r.status === 201).length;
      const replayCount = orderResponses.filter((r) => r.status === 200).length;
      const orderId = [...uniqueIds][0] ?? '';
      idempotentOrderRacePassed =
        uniqueIds.size === 1 && createdCount === 1 && replayCount === 19 && orderId !== '';

      // 2. 20 concurrent identical signed payment webhooks (1x 200 + 19x 409 DUPLICATE_PAYMENT_EVENT)
      const eventId = `sim_f_evt_${String(cli.seed)}`;
      const total = orderResponses[0]?.total ?? item.price;
      const webhookRaw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: total },
      });
      const ts = Math.floor(Date.now() / 1000);
      const webhookSig = createHmac('sha256', webhookSecret)
        .update(`${String(ts)}.${webhookRaw}`)
        .digest('hex');
      const webhookResponses = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const r = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Signature': `t=${String(ts)},v1=${webhookSig}`,
            },
            body: webhookRaw,
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          });
          const { json: rawBody, rawText } = await readResponseJsonOnce(r);
          const body = rawBody as {
            error?: { code?: string };
          } | null;
          const isExpectedDupe =
            r.status === 409 && body?.error?.code === 'DUPLICATE_PAYMENT_EVENT';
          metrics.recordResponse(r.status, {
            operation: 'payment_webhook',
            errorCode:
              r.status >= 400 ? sanitizeAppErrorCode(rawText, body ?? undefined) : undefined,
            isExpected4xx: isExpectedDupe,
          });
          return r.status;
        }),
      );
      const evtRows = await ctx.dbClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM payment_events WHERE id = $1`,
        [eventId],
      );
      idempotentPaymentRacePassed =
        webhookResponses.filter((s) => s === 200).length === 1 &&
        webhookResponses.filter((s) => s === 409).length === 19 &&
        (evtRows.rows[0]?.cnt ?? 0) === 1;

      for (const nextStatus of ['ACCEPTED', 'READY']) {
        const sRes = await fetch(`${ctx.baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rest.token}`,
          },
          body: JSON.stringify({ status: nextStatus }),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        const { json: sJson, rawText: sRaw } = await readResponseJsonOnce(sRes);
        metrics.recordResponse(sRes.status, {
          operation: nextStatus === 'ACCEPTED' ? 'accept_order' : 'ready_order',
          errorCode:
            sRes.status >= 400 ? sanitizeAppErrorCode(sRaw, sJson ?? undefined) : undefined,
        });
      }

      await waitForCondition(async () => {
        const r = await ctx.dbClient.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );
        return (r.rows[0]?.cnt ?? 0) === 1;
      }, 15_000);

      const offerRow = await ctx.dbClient.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' LIMIT 1`,
        [orderId],
      );
      const offerId = offerRow.rows[0]?.id ?? '';
      const targetRider = actors.riders.find((r) => r.id === offerRow.rows[0]?.rider_id);
      if (offerId && targetRider) {
        // 3. 20 concurrent duplicate HTTP acceptances for the same offer
        const acceptResults = await Promise.all(
          Array.from({ length: 20 }, async () => {
            const r = await fetch(
              `${ctx.baseUrl}/api/riders/${targetRider.id}/offers/${offerId}/accept`,
              {
                method: 'POST',
                headers: { Authorization: `Bearer ${targetRider.token}` },
                signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
              },
            );
            const { json: rawBody, rawText } = await readResponseJsonOnce(r);
            const body = rawBody as {
              offer_id?: string;
              order_id?: string;
              accepted_at?: string;
            } | null;
            metrics.recordResponse(r.status, {
              operation: 'accept_offer',
              errorCode:
                r.status >= 400 ? sanitizeAppErrorCode(rawText, body ?? undefined) : undefined,
            });
            return {
              status: r.status,
              offerId: body?.offer_id ?? '',
              orderId: body?.order_id ?? '',
              acceptedAt: body?.accepted_at ?? '',
            };
          }),
        );
        const acceptOfferIds = new Set(acceptResults.map((a) => a.offerId));
        const acceptOrderIds = new Set(acceptResults.map((a) => a.orderId));
        const acceptTimestamps = new Set(acceptResults.map((a) => a.acceptedAt).filter(Boolean));
        const dbCheck = await ctx.dbClient.query<{
          reserved: number;
          active_load: number;
          accept_events: number;
        }>(
          `SELECT
             r.reserved,
             r.active_load,
             (SELECT count(*)::int FROM order_events WHERE order_id = $2::uuid AND type = 'OFFER_ACCEPTED') AS accept_events
           FROM riders r WHERE r.id = $1::uuid`,
          [targetRider.id, orderId],
        );
        duplicateAcceptRacePassed =
          acceptResults.every((a) => a.status === 200) &&
          acceptOfferIds.size === 1 &&
          acceptOfferIds.has(offerId) &&
          acceptOrderIds.size === 1 &&
          acceptOrderIds.has(orderId) &&
          acceptTimestamps.size === 1 &&
          (dbCheck.rows[0]?.reserved ?? -1) === 0 &&
          (dbCheck.rows[0]?.active_load ?? -1) === 1 &&
          (dbCheck.rows[0]?.accept_events ?? -1) === 1;

        for (const nextStatus of ['PICKED_UP', 'DELIVERED']) {
          const r = await fetch(`${ctx.baseUrl}/api/orders/${orderId}/status`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${targetRider.token}`,
            },
            body: JSON.stringify({ status: nextStatus }),
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          });
          const { json: dJson, rawText: dRaw } = await readResponseJsonOnce(r);
          metrics.recordResponse(r.status, {
            operation: nextStatus === 'PICKED_UP' ? 'pickup_order' : 'deliver_order',
            errorCode: r.status >= 400 ? sanitizeAppErrorCode(dRaw, dJson ?? undefined) : undefined,
          });
        }
      }
    } finally {
      await riderPool.stop();
      await sampler.stop();
    }

    const failedQueueJobs = await ctx.queue.getFailedCount();
    const db = await collectDatabaseMetrics(ctx.dbClient);
    const historical = await verifyHistoricalInvariants(ctx.dbClient);

    return {
      scenario: 'F',
      smoke: cli.smoke,
      seed: cli.seed,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startMs),
      timedOut: false,
      setupFailures,
      failedQueueJobs,
      http: metrics.snapshot(),
      db,
      historical,
      liveSampler: sampler.getStats(),
      extra: {
        idempotentOrderRacePassed,
        idempotentPaymentRacePassed,
        duplicateAcceptRacePassed,
      },
      required: {
        minOrdersCreated: 1,
        minOrdersDelivered: 1,
        requireZeroFinalCapacity: true,
        extraChecks: {
          idempotentOrderRacePassed,
          idempotentPaymentRacePassed,
          duplicateAcceptRacePassed,
        },
      },
    };
  });
}

export async function runRequestedScenarios(
  cli: SimulatorCliConfig,
  testDbUrl: string,
  testRedisUrl: string,
): Promise<{ ok: boolean; reports: ScenarioRunReport[]; summaryPath: string }> {
  const targets: Array<Exclude<SimulatorScenarioId, 'ALL'>> =
    cli.scenario === 'ALL' ? ['A', 'B', 'C', 'D', 'E', 'F'] : [cli.scenario];

  const outDir = resolve(process.cwd(), 'tmp/simulation');
  mkdirSync(outDir, { recursive: true });

  const reports: ScenarioRunReport[] = [];
  for (const s of targets) {
    let report: ScenarioRunReport;
    switch (s) {
      case 'A':
      case 'B':
        report = await runNormalOrCompetitionScenario(s, cli, testDbUrl, testRedisUrl);
        break;
      case 'C':
        report = await runCapacitySaturationScenario(cli, testDbUrl, testRedisUrl);
        break;
      case 'D':
        report = await runExpirationAndOfflineScenario(cli, testDbUrl, testRedisUrl);
        break;
      case 'E':
        report = await runWorkerFailureRecoveryScenario(cli, testDbUrl, testRedisUrl);
        break;
      case 'F':
        report = await runHttpConcurrencyScenario(cli, testDbUrl, testRedisUrl);
        break;
    }

    const safeTs = new Date().toISOString().replace(/[:.]/g, '-');
    const relPath = `tmp/simulation/scenario-${s.toLowerCase()}-seed${String(report.seed)}-${safeTs}.json`;
    report.artifactPath = relPath;

    writeFileSync(resolve(process.cwd(), relPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(
      resolve(outDir, `latest-${s.toLowerCase()}.json`),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );
    reports.push(report);
  }

  const allOk = reports.every((r) => r.evaluation.ok);
  const summaryPath = 'tmp/simulation/summary.json';
  writeFileSync(
    resolve(process.cwd(), summaryPath),
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        smoke: cli.smoke,
        seed: cli.seed,
        allPassed: allOk,
        scenarios: reports.map((r) => ({
          scenario: r.scenario,
          seed: r.seed,
          artifactPath: r.artifactPath,
          ok: r.evaluation.ok,
          durationMs: r.durationMs,
          ordersDelivered: r.db.ordersDelivered,
          failures: r.evaluation.failures,
        })),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  return { ok: allOk, reports, summaryPath };
}
