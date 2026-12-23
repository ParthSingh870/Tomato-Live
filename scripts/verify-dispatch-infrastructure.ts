import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getVerifiedTestDatabaseUrl,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../tests/database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  obliterateIsolatedBullMqQueue,
} from '../tests/database/helpers/test-redis.js';

function loadIsolatedTestEnvFromDotEnv(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) {
    return;
  }
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (
      (key === 'TEST_DATABASE_URL' || key === 'REDIS_PASSWORD' || key === 'REDIS_URL') &&
      process.env[key] === undefined
    ) {
      process.env[key] = trimmed.slice(eqIdx + 1).trim();
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${String(timeoutMs)}ms waiting for: ${label}`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Verification assertion failed: ${message}`);
  }
}

async function main(): Promise<void> {
  const forceFail = process.argv.includes('--force-fail');
  loadIsolatedTestEnvFromDotEnv();

  const verifiedTestDbUrl = getVerifiedTestDatabaseUrl();
  const verifiedTestRedis = getVerifiedTestRedisConfig();
  const verifyPrefix = `tl-test-disp-${randomUUID().slice(0, 8)}`;

  process.env['NODE_ENV'] = 'test';
  process.env['LOG_LEVEL'] = 'silent';
  process.env['DATABASE_URL'] = verifiedTestDbUrl;
  process.env['POSTGRES_USER'] = 'tomato_test';
  process.env['POSTGRES_PASSWORD'] = 'tomato_test_password';
  process.env['POSTGRES_DB'] = 'tomato_live_test';
  process.env['POSTGRES_HOST'] = '127.0.0.1';
  process.env['POSTGRES_PORT'] = '5433';
  process.env['REDIS_URL'] = verifiedTestRedis.url;
  process.env['REDIS_HOST'] = verifiedTestRedis.host;
  process.env['REDIS_PORT'] = String(verifiedTestRedis.port);
  process.env['REDIS_PASSWORD'] = process.env['REDIS_PASSWORD'] ?? 'tomato_test_redis_password';
  process.env['JWT_SECRET'] = 'phase7a1_verify_jwt_secret_minimum_32_characters_long_123';
  process.env['PAYMENT_WEBHOOK_SECRET'] = 'phase7a1_verify_webhook_secret';
  process.env['REDIS_KEY_PREFIX'] = verifyPrefix;

  const { closePrismaClient, getPrismaClient } = (await import(
    pathToFileURL(resolve('dist/infrastructure/database/prisma.js')).href
  )) as typeof import('../src/infrastructure/database/prisma.js');
  const { buildBullMqPrefix } = (await import(
    pathToFileURL(resolve('dist/infrastructure/queue/dispatch-job.schemas.js')).href
  )) as typeof import('../src/infrastructure/queue/dispatch-job.schemas.js');
  const { DispatchWorkerInfrastructure } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.lifecycle.js')).href
  )) as typeof import('../src/modules/dispatch/dispatch.lifecycle.js');
  const { DispatchPublisher } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.publisher.js')).href
  )) as typeof import('../src/modules/dispatch/dispatch.publisher.js');
  const { DispatchWorkerRunner } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.worker.js')).href
  )) as typeof import('../src/modules/dispatch/dispatch.worker.js');

  const dbClient = await openTestClient();
  const bullPrefix = buildBullMqPrefix(verifyPrefix);
  const publisher = new DispatchPublisher({ prefix: bullPrefix });
  const infra = new DispatchWorkerInfrastructure({ prefix: bullPrefix });
  let worker: InstanceType<typeof DispatchWorkerRunner> | null = null;
  let releaseJob: (() => void) | undefined;
  let primaryError: unknown;
  let reportPayload: Record<string, unknown> | null = null;

  try {
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    await truncateTestTables(dbClient);

    if (forceFail) {
      throw new Error('Forced negative verification failure (--force-fail)');
    }

    // 1. Compiled worker infrastructure startup & idle shutdown
    await withTimeout(infra.start(), 5_000, 'infra.start()');
    const workerStartup = infra.getState();
    assertCondition(
      workerStartup === 'infrastructure_ready_business_dispatch_disabled',
      `Unexpected workerStartup state: ${workerStartup}`,
    );
    await withTimeout(infra.stop(), 5_000, 'infra.stop()');
    const workerShutdown = infra.getState();
    assertCondition(
      workerShutdown === 'stopped',
      `Unexpected workerShutdown state: ${workerShutdown}`,
    );

    // 2. Synthetic queue publication + active-job graceful shutdown (no lost acknowledgement)
    const jobGate = new Promise<void>((r) => {
      releaseJob = r;
    });
    let jobEnteredResolve!: () => void;
    const jobEntered = new Promise<void>((r) => {
      jobEnteredResolve = r;
    });
    let completedWhileShuttingDown = 0;

    worker = new DispatchWorkerRunner({
      prefix: bullPrefix,
      processor: async () => {
        jobEnteredResolve();
        await jobGate;
        completedWhileShuttingDown += 1;
        return { acknowledged: true };
      },
    });
    await withTimeout(worker.start(), 5_000, 'worker.start()');
    assertCondition(worker.isRunning(), 'Expected worker.isRunning() === true');

    const orderId = randomUUID();
    const pubRes = await withTimeout(
      publisher.publishDispatchJob({ orderId, source: 'ready' }),
      5_000,
      'publisher.publishDispatchJob()',
    );
    assertCondition(pubRes.accepted, 'Expected publishDispatchJob() to return accepted: true');
    assertCondition(
      typeof pubRes.jobId === 'string' && pubRes.jobId.length > 0,
      'Expected valid jobId',
    );

    await withTimeout(jobEntered, 5_000, 'jobEntered');

    const stopPromise = worker.stop();
    if (releaseJob) {
      releaseJob();
      releaseJob = undefined;
    }
    await withTimeout(stopPromise, 5_000, 'worker.stop()');
    assertCondition(!worker.isRunning(), 'Expected worker.isRunning() === false after stop');
    assertCondition(
      completedWhileShuttingDown === 1,
      `Expected completedWhileShuttingDown === 1, got ${String(completedWhileShuttingDown)}`,
    );

    const jobRecord = await publisher.getQueue().getJob(pubRes.jobId);
    const finalJobState = jobRecord ? await jobRecord.getState() : 'missing';
    assertCondition(
      finalJobState === 'completed',
      `Expected finalJobState === 'completed', got ${finalJobState}`,
    );

    // 3. Database health resolving 'down' rejects startup with DATABASE_UNAVAILABLE and resets state
    const downDbInfra = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      checkDatabase: () => Promise.resolve('down'),
    });
    let databaseDownRejected = false;
    try {
      await withTimeout(downDbInfra.start(), 5_000, 'downDbInfra.start()');
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      databaseDownRejected = code === 'DATABASE_UNAVAILABLE';
    }
    assertCondition(databaseDownRejected, 'Expected DATABASE_UNAVAILABLE when DB resolves down');
    assertCondition(
      downDbInfra.getState() === 'stopped',
      'Expected downDbInfra state to return to stopped',
    );

    // 4. Redis unavailable startup handling (fails boundedly and cleans up)
    const badRedisInfra = new DispatchWorkerInfrastructure({
      prefix: bullPrefix,
      redisUrl: 'redis://127.0.0.1:6399',
      connectTimeoutMs: 250,
    });
    let redisUnavailableHandled = false;
    try {
      await withTimeout(badRedisInfra.start(), 5_000, 'badRedisInfra.start()');
    } catch {
      redisUnavailableHandled = true;
    }
    const startupFailureCleaned =
      badRedisInfra.getState() === 'stopped' && badRedisInfra.getQueue() === null;
    assertCondition(redisUnavailableHandled, 'Expected unavailable Redis startup to reject');
    assertCondition(startupFailureCleaned, 'Expected failed startup to clean up state and queue');

    reportPayload = {
      ok: true,
      verifiedCompiledDist: true,
      workerStartup,
      workerShutdown,
      publishAccepted: pubRes.accepted,
      completedWhileShuttingDown,
      finalJobState,
      databaseDownRejected,
      redisUnavailableHandled,
      startupFailureCleaned,
    };
  } catch (err) {
    primaryError = err;
  } finally {
    releaseJob?.();
    const cleanupSteps: Array<() => Promise<unknown>> = [
      () => (worker ? worker.stop() : Promise.resolve()),
      () => obliterateIsolatedBullMqQueue(publisher.getQueue(), verifyPrefix),
      () => publisher.close(),
      () => infra.stop(),
      () => truncateTestTables(dbClient),
      () => dbClient.end(),
      () => closePrismaClient(),
    ];
    for (const step of cleanupSteps) {
      try {
        await step();
      } catch (cleanupErr) {
        if (primaryError === undefined) {
          primaryError = cleanupErr;
        }
      }
    }
  }

  if (primaryError !== undefined) {
    console.error(primaryError instanceof Error ? primaryError.message : 'Verification failed');
    process.exitCode = 1;
    return;
  }

  console.log(JSON.stringify(reportPayload, null, 2));
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
