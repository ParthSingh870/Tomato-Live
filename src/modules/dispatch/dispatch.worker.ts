import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { env } from '../../config/env.js';
import { logger as defaultLogger } from '../../config/logger.js';
import {
  closeBullMqConnection,
  createBullMqWorkerConnection,
} from '../../infrastructure/queue/bullmq-connections.js';
import {
  buildBullMqPrefix,
  DISPATCH_JOB_NAME,
  DISPATCH_QUEUE_NAME,
  dispatchJobDataSchema,
  type DispatchJobData,
} from '../../infrastructure/queue/dispatch-job.schemas.js';
import type { DispatchProcessor } from './dispatch.types.js';

export interface WorkerCleanupResult {
  ok: boolean;
  timedOut: boolean;
  errors: string[];
}

export interface DispatchWorkerOptions {
  processor: DispatchProcessor;
  connection?: Redis;
  redisUrl?: string;
  prefix?: string;
  concurrency?: number;
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  maxStalledCount?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  logger?: Logger;
}

export class DispatchWorkerRunner {
  private readonly processor: DispatchProcessor;
  private readonly connectionOverride?: Redis | undefined;
  private readonly redisUrl?: string | undefined;
  private readonly prefix: string;
  private readonly concurrency: number;
  private readonly lockDurationMs: number;
  private readonly stalledIntervalMs: number;
  private readonly maxStalledCount: number;
  private readonly startupTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly logger: Logger;

  private worker: Worker<DispatchJobData, unknown> | null = null;
  private ownedConnection: Redis | null = null;
  private ready = false;
  private stopRequested = false;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<WorkerCleanupResult> | null = null;

  constructor(options: DispatchWorkerOptions) {
    this.processor = options.processor;
    this.connectionOverride = options.connection;
    this.redisUrl = options.redisUrl;
    this.prefix = options.prefix ?? buildBullMqPrefix();
    this.concurrency = options.concurrency ?? env.DISPATCH_WORKER_CONCURRENCY;
    this.lockDurationMs = options.lockDurationMs ?? 10_000;
    this.stalledIntervalMs = options.stalledIntervalMs ?? 5_000;
    this.maxStalledCount = options.maxStalledCount ?? 2;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 8_000;
    this.logger = options.logger ?? defaultLogger;
  }

  public isRunning(): boolean {
    return this.ready && this.worker !== null;
  }

  public async start(): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise;
    }
    if (this.ready && this.worker !== null && !this.stopRequested) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.stopRequested = false;

    const runStart = (async () => {
      const connection =
        this.connectionOverride ??
        createBullMqWorkerConnection({
          connectionName: 'tomato-live-dispatch-worker',
          ...(this.redisUrl !== undefined ? { url: this.redisUrl } : {}),
        });
      if (!this.connectionOverride) {
        this.ownedConnection = connection;
      }

      const worker = new Worker<DispatchJobData, unknown>(
        DISPATCH_QUEUE_NAME,
        async (job: Job<DispatchJobData, unknown>) => {
          const startedAt = Date.now();
          if (job.name !== DISPATCH_JOB_NAME) {
            throw new UnrecoverableError(`Unsupported dispatch job name: ${job.name}`);
          }

          const parsed = dispatchJobDataSchema.safeParse(job.data);
          if (!parsed.success) {
            throw new UnrecoverableError('Malformed dispatch job payload');
          }

          const attempt = job.attemptsMade + 1;
          const result = await this.processor(parsed.data, {
            jobId: job.id,
            attempt,
          });

          this.logger.debug(
            {
              queue_name: DISPATCH_QUEUE_NAME,
              job_id: job.id,
              order_id: parsed.data.orderId,
              source: parsed.data.source,
              attempt,
              processing_latency_ms: Date.now() - startedAt,
            },
            'Dispatch job processed',
          );

          return result;
        },
        {
          connection,
          prefix: this.prefix,
          concurrency: this.concurrency,
          lockDuration: this.lockDurationMs,
          stalledInterval: this.stalledIntervalMs,
          maxStalledCount: this.maxStalledCount,
        },
      );

      worker.on('error', (err: Error) => {
        this.logger.warn(
          {
            queue_name: DISPATCH_QUEUE_NAME,
            errName: err.name,
          },
          'Dispatch worker error',
        );
      });

      worker.on('stalled', (jobId: string) => {
        this.logger.warn(
          {
            queue_name: DISPATCH_QUEUE_NAME,
            job_id: jobId,
          },
          'Dispatch job stalled',
        );
      });

      worker.on('failed', (job, err) => {
        const dataObj = job?.data as Record<string, unknown> | undefined;
        const orderId =
          dataObj && typeof dataObj['orderId'] === 'string' ? dataObj['orderId'] : undefined;
        this.logger.warn(
          {
            queue_name: DISPATCH_QUEUE_NAME,
            job_id: job?.id,
            order_id: orderId,
            attempt: job ? job.attemptsMade : undefined,
            errName: err.name,
          },
          'Dispatch job failed',
        );
      });

      this.worker = worker;

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const readyPromise = worker.waitUntilReady();
        readyPromise.catch(() => undefined);

        await Promise.race([
          readyPromise,
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              reject(
                new Error(
                  `Dispatch worker startup timed out after ${String(this.startupTimeoutMs)}ms`,
                ),
              );
            }, this.startupTimeoutMs);
            timeoutHandle.unref();
          }),
        ]);

        if (this.stopRequested) {
          await this.cleanupWorker(false);
          return;
        }

        this.ready = true;
      } catch (err) {
        await this.cleanupWorker(true);
        throw err;
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        this.startPromise = null;
      }
    })();

    this.startPromise = runStart;
    return runStart;
  }

  private async cleanupWorker(force: boolean): Promise<WorkerCleanupResult> {
    const activeWorker = this.worker;
    const conn = this.ownedConnection;
    this.ready = false;
    this.worker = null;
    this.ownedConnection = null;

    const errors: string[] = [];
    let closeTimedOut = false;

    if (activeWorker) {
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutMs = force ? 3_000 : this.shutdownTimeoutMs;
        const closePromise = activeWorker.close(force);
        closePromise.catch((err: unknown) => {
          errors.push(err instanceof Error ? err.message : 'Worker close error');
        });
        const raced = await Promise.race([
          closePromise.then(() => 'closed' as const).catch(() => 'error' as const),
          new Promise<'timeout'>((resolve) => {
            closeTimer = setTimeout(() => {
              resolve('timeout');
            }, timeoutMs);
            closeTimer.unref();
          }),
        ]);
        if (raced === 'timeout') {
          closeTimedOut = true;
          errors.push(`Worker close timed out after ${String(timeoutMs)}ms`);
          this.logger.error(
            {
              queue_name: DISPATCH_QUEUE_NAME,
              shutdown_timeout_ms: timeoutMs,
              force,
            },
            'Dispatch worker graceful close timed out; forcing connection disconnect',
          );
        }
      } finally {
        if (closeTimer !== undefined) {
          clearTimeout(closeTimer);
        }
      }
    }

    if (conn) {
      try {
        await closeBullMqConnection(conn);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : 'Redis connection close error');
      }
    }

    const ok = errors.length === 0 && !closeTimedOut;
    if (ok && !force) {
      this.logger.info({ queue_name: DISPATCH_QUEUE_NAME }, 'Dispatch worker closed cleanly');
    } else if (!ok) {
      this.logger.error(
        { queue_name: DISPATCH_QUEUE_NAME, errors, timed_out: closeTimedOut },
        'Dispatch worker closed with errors',
      );
    }

    return { ok, timedOut: closeTimedOut, errors };
  }

  public async stop(): Promise<WorkerCleanupResult> {
    this.stopRequested = true;
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (!this.worker && !this.ownedConnection && !this.startPromise) {
      this.ready = false;
      return { ok: true, timedOut: false, errors: [] };
    }

    const runStop = (async (): Promise<WorkerCleanupResult> => {
      try {
        if (this.startPromise) {
          await this.startPromise.catch(() => undefined);
        }
        return await this.cleanupWorker(false);
      } finally {
        this.stopPromise = null;
      }
    })();

    this.stopPromise = runStop;
    return runStop;
  }
}
