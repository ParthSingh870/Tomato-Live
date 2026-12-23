import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import { checkDatabaseHealth } from '../../infrastructure/database/database-health.js';
import { closePrismaClient } from '../../infrastructure/database/prisma.js';
import {
  closeBullMqConnection,
  createBullMqProducerConnection,
  ensureRedisConnected,
} from '../../infrastructure/queue/bullmq-connections.js';
import {
  createDispatchQueue,
  type DispatchQueue,
} from '../../infrastructure/queue/dispatch-queue.js';
import { closeRedisClient } from '../../infrastructure/redis/redis-client.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { DependencyStatus } from '../../shared/types/http.js';
import { createBusinessDispatchProcessor } from './dispatch.processor.js';
import { DispatchPublisher } from './dispatch.publisher.js';
import { DispatchReconciler } from './dispatch.reconciler.js';
import type { DispatchProcessor } from './dispatch.types.js';
import { DispatchWorkerRunner } from './dispatch.worker.js';

export type WorkerInfrastructureState =
  | 'stopped'
  | 'starting'
  | 'infrastructure_ready_business_dispatch_disabled'
  | 'business_dispatch_active'
  | 'stopping';

export interface LifecycleStopResult {
  ok: boolean;
  state: WorkerInfrastructureState;
  errors: string[];
}

export interface DispatchWorkerInfrastructureOptions {
  prefix?: string;
  logger?: Logger;
  checkDatabase?: () => Promise<DependencyStatus>;
  closeDatabase?: () => Promise<void>;
  closeRedis?: () => Promise<void>;
  redisUrl?: string;
  connectTimeoutMs?: number;
  enableBusinessDispatch?: boolean;
  processor?: DispatchProcessor;
  concurrency?: number;
  workerShutdownTimeoutMs?: number;
  reconcileIntervalMs?: number;
  reconcilerStopTimeoutMs?: number;
  reconcileBatchSize?: number;
}

/**
 * Phase 7A / 7A.1 / 7B standalone worker lifecycle.
 * Validates PostgreSQL ('up') and Redis connectivity, initializes the dispatch queue,
 * and (when `enableBusinessDispatch` is true) starts the BullMQ Worker and PostgreSQL reconciler.
 */
export class DispatchWorkerInfrastructure {
  private readonly prefix?: string | undefined;
  private readonly logger: Logger;
  private readonly checkDatabaseFn: () => Promise<DependencyStatus>;
  private readonly closeDatabaseFn: () => Promise<void>;
  private readonly closeRedisFn: () => Promise<void>;
  private readonly redisUrl?: string | undefined;
  private readonly connectTimeoutMs?: number | undefined;
  private readonly enableBusinessDispatch: boolean;
  private readonly processorOverride?: DispatchProcessor | undefined;
  private readonly concurrency?: number | undefined;
  private readonly workerShutdownTimeoutMs?: number | undefined;
  private readonly reconcileIntervalMs?: number | undefined;
  private readonly reconcilerStopTimeoutMs: number;
  private readonly reconcileBatchSize?: number | undefined;

  private state: WorkerInfrastructureState = 'stopped';
  private producerConn: Redis | null = null;
  private queue: DispatchQueue | null = null;
  private publisher: DispatchPublisher | null = null;
  private workerRunner: DispatchWorkerRunner | null = null;
  private reconciler: DispatchReconciler | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<LifecycleStopResult> | null = null;
  private stopRequested = false;

  constructor(options: DispatchWorkerInfrastructureOptions = {}) {
    this.prefix = options.prefix;
    this.logger = options.logger ?? defaultLogger;
    this.checkDatabaseFn = options.checkDatabase ?? checkDatabaseHealth;
    this.closeDatabaseFn = options.closeDatabase ?? closePrismaClient;
    this.closeRedisFn = options.closeRedis ?? closeRedisClient;
    this.redisUrl = options.redisUrl;
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.enableBusinessDispatch = options.enableBusinessDispatch ?? false;
    this.processorOverride = options.processor;
    this.concurrency = options.concurrency;
    this.workerShutdownTimeoutMs = options.workerShutdownTimeoutMs;
    this.reconcileIntervalMs = options.reconcileIntervalMs;
    this.reconcilerStopTimeoutMs = options.reconcilerStopTimeoutMs ?? 3_000;
    this.reconcileBatchSize = options.reconcileBatchSize;
  }

  public getState(): WorkerInfrastructureState {
    return this.state;
  }

  public getQueue(): DispatchQueue | null {
    return this.queue;
  }

  private isStopRequested(): boolean {
    return this.stopRequested;
  }

  public async start(): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise;
    }
    if (
      (this.state === 'infrastructure_ready_business_dispatch_disabled' ||
        this.state === 'business_dispatch_active') &&
      !this.stopRequested
    ) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.stopRequested = false;
    this.state = 'starting';

    const runStart = (async () => {
      try {
        const conn = createBullMqProducerConnection({
          connectionName: 'tomato-live-worker-infra',
          ...(this.redisUrl !== undefined ? { url: this.redisUrl } : {}),
          ...(this.connectTimeoutMs !== undefined
            ? { connectTimeoutMs: this.connectTimeoutMs }
            : {}),
        });
        this.producerConn = conn;

        const [dbStatus] = await Promise.all([
          this.checkDatabaseFn(),
          ensureRedisConnected(conn).then((c) => c.ping()),
        ]);

        if (dbStatus !== 'up') {
          throw new AppError({
            statusCode: 503,
            code: 'DATABASE_UNAVAILABLE',
            message: 'PostgreSQL database is unavailable',
          });
        }

        if (this.isStopRequested()) {
          await this.cleanup();
          this.state = 'stopped';
          return;
        }

        const created = createDispatchQueue({
          connection: conn,
          ...(this.prefix !== undefined ? { prefix: this.prefix } : {}),
        });
        this.queue = created.queue;
        await created.queue.waitUntilReady();

        if (this.isStopRequested()) {
          await this.cleanup();
          this.state = 'stopped';
          return;
        }

        if (!this.enableBusinessDispatch) {
          this.state = 'infrastructure_ready_business_dispatch_disabled';
          this.logger.info(
            {
              worker_state: this.state,
              queue_name: created.queue.name,
            },
            'Dispatch worker infrastructure ready (business dispatch processor disabled)',
          );
          return;
        }

        const publisher = new DispatchPublisher({
          queue: created.queue,
          connection: conn,
          logger: this.logger,
        });
        this.publisher = publisher;

        const workerRunner = new DispatchWorkerRunner({
          processor:
            this.processorOverride ?? createBusinessDispatchProcessor({ logger: this.logger }),
          ...(this.prefix !== undefined ? { prefix: this.prefix } : {}),
          ...(this.redisUrl !== undefined ? { redisUrl: this.redisUrl } : {}),
          ...(this.concurrency !== undefined ? { concurrency: this.concurrency } : {}),
          ...(this.workerShutdownTimeoutMs !== undefined
            ? { shutdownTimeoutMs: this.workerShutdownTimeoutMs }
            : {}),
          logger: this.logger,
        });
        this.workerRunner = workerRunner;
        await workerRunner.start();

        if (this.isStopRequested()) {
          await this.cleanup();
          this.state = 'stopped';
          return;
        }

        const reconciler = new DispatchReconciler({
          publisher,
          ...(this.reconcileIntervalMs !== undefined
            ? { intervalMs: this.reconcileIntervalMs }
            : {}),
          ...(this.reconcileBatchSize !== undefined ? { batchSize: this.reconcileBatchSize } : {}),
          logger: this.logger,
        });
        this.reconciler = reconciler;

        // Perform an immediate startup reconciliation scan before scheduling periodic ticks
        await reconciler.tick();

        if (this.isStopRequested()) {
          await this.cleanup();
          this.state = 'stopped';
          return;
        }

        reconciler.start();
        this.state = 'business_dispatch_active';
        this.logger.info(
          {
            worker_state: this.state,
            queue_name: created.queue.name,
          },
          'Dispatch worker active with business processor and PostgreSQL reconciler',
        );
      } catch (err) {
        await this.cleanup();
        this.state = 'stopped';
        throw err;
      } finally {
        this.startPromise = null;
      }
    })();

    this.startPromise = runStart;
    return runStart;
  }

  private async cleanup(): Promise<{ ok: boolean; errors: string[] }> {
    const rec = this.reconciler;
    const wrk = this.workerRunner;
    const pub = this.publisher;
    const q = this.queue;
    const conn = this.producerConn;
    this.reconciler = null;
    this.workerRunner = null;
    this.publisher = null;
    this.queue = null;
    this.producerConn = null;

    const errors: string[] = [];

    if (rec) {
      let recTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const stopPromise = rec.stop();
        const raced = await Promise.race([
          stopPromise.then(() => 'stopped' as const),
          new Promise<'timeout'>((resolve) => {
            recTimer = setTimeout(() => {
              resolve('timeout');
            }, this.reconcilerStopTimeoutMs);
            recTimer.unref();
          }),
        ]);
        if (raced === 'timeout') {
          errors.push(`Reconciler stop timed out after ${String(this.reconcilerStopTimeoutMs)}ms`);
        }
      } catch (err) {
        errors.push(`reconciler: ${err instanceof Error ? err.message : 'stop error'}`);
      } finally {
        if (recTimer !== undefined) {
          clearTimeout(recTimer);
        }
      }
    }

    if (wrk) {
      try {
        const wrkRes = await wrk.stop();
        if (!wrkRes.ok) {
          errors.push(...wrkRes.errors.map((e) => `worker: ${e}`));
        }
      } catch (err) {
        errors.push(`worker: ${err instanceof Error ? err.message : 'stop error'}`);
      }
    }

    if (pub) {
      try {
        await pub.close();
      } catch (err) {
        errors.push(`publisher: ${err instanceof Error ? err.message : 'close error'}`);
      }
    }

    if (q) {
      try {
        await q.close();
      } catch (err) {
        errors.push(`queue: ${err instanceof Error ? err.message : 'close error'}`);
      }
    }

    if (conn) {
      try {
        await closeBullMqConnection(conn);
      } catch (err) {
        errors.push(`bullmqConnection: ${err instanceof Error ? err.message : 'close error'}`);
      }
    }

    try {
      await this.closeRedisFn();
    } catch (err) {
      errors.push(`redis: ${err instanceof Error ? err.message : 'close error'}`);
    }

    try {
      await this.closeDatabaseFn();
    } catch (err) {
      errors.push(`database: ${err instanceof Error ? err.message : 'close error'}`);
    }

    return { ok: errors.length === 0, errors };
  }

  public async stop(): Promise<LifecycleStopResult> {
    this.stopRequested = true;
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (this.state === 'stopped' && !this.startPromise) {
      return { ok: true, state: 'stopped', errors: [] };
    }

    this.state = 'stopping';
    const runStop = (async (): Promise<LifecycleStopResult> => {
      try {
        if (this.startPromise) {
          await this.startPromise.catch(() => undefined);
        }
        const cleanupRes = await this.cleanup();
        this.state = 'stopped';
        if (cleanupRes.ok) {
          this.logger.info(
            { worker_state: this.state },
            'Dispatch worker infrastructure stopped cleanly',
          );
        } else {
          this.logger.error(
            { worker_state: this.state, errors: cleanupRes.errors },
            'Dispatch worker infrastructure stopped with cleanup errors',
          );
        }
        return {
          ok: cleanupRes.ok,
          state: this.state,
          errors: cleanupRes.errors,
        };
      } finally {
        this.stopPromise = null;
      }
    })();

    this.stopPromise = runStop;
    return runStop;
  }
}
