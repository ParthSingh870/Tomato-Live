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
import { AppError } from '../../shared/errors/app-error.js';
import type { DependencyStatus } from '../../shared/types/http.js';

export type WorkerInfrastructureState =
  'stopped' | 'starting' | 'infrastructure_ready_business_dispatch_disabled' | 'stopping';

export interface DispatchWorkerInfrastructureOptions {
  prefix?: string;
  logger?: Logger;
  checkDatabase?: () => Promise<DependencyStatus>;
  closeDatabase?: () => Promise<void>;
  redisUrl?: string;
  connectTimeoutMs?: number;
}

/**
 * Phase 7A / 7A.1 standalone worker infrastructure lifecycle.
 * Verifies PostgreSQL ('up') and Redis connectivity and initializes the dispatch queue
 * without consuming production dispatch jobs until Phase 7B business logic lands.
 */
export class DispatchWorkerInfrastructure {
  private readonly prefix?: string | undefined;
  private readonly logger: Logger;
  private readonly checkDatabaseFn: () => Promise<DependencyStatus>;
  private readonly closeDatabaseFn: () => Promise<void>;
  private readonly redisUrl?: string | undefined;
  private readonly connectTimeoutMs?: number | undefined;

  private state: WorkerInfrastructureState = 'stopped';
  private producerConn: Redis | null = null;
  private queue: DispatchQueue | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;

  constructor(options: DispatchWorkerInfrastructureOptions = {}) {
    this.prefix = options.prefix;
    this.logger = options.logger ?? defaultLogger;
    this.checkDatabaseFn = options.checkDatabase ?? checkDatabaseHealth;
    this.closeDatabaseFn = options.closeDatabase ?? closePrismaClient;
    this.redisUrl = options.redisUrl;
    this.connectTimeoutMs = options.connectTimeoutMs;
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
    if (this.state === 'infrastructure_ready_business_dispatch_disabled' && !this.stopRequested) {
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

        this.state = 'infrastructure_ready_business_dispatch_disabled';
        this.logger.info(
          {
            worker_state: this.state,
            queue_name: created.queue.name,
          },
          'Dispatch worker infrastructure ready (business dispatch processor disabled until Phase 7B)',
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

  private async cleanup(): Promise<void> {
    const q = this.queue;
    const conn = this.producerConn;
    this.queue = null;
    this.producerConn = null;

    if (q) {
      await q.close().catch(() => undefined);
    }
    if (conn) {
      await closeBullMqConnection(conn);
    }
    await this.closeDatabaseFn().catch(() => undefined);
  }

  public async stop(): Promise<void> {
    this.stopRequested = true;
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (this.state === 'stopped' && !this.startPromise) {
      return;
    }

    this.state = 'stopping';
    const runStop = (async () => {
      try {
        if (this.startPromise) {
          await this.startPromise.catch(() => undefined);
        }
        await this.cleanup();
        this.state = 'stopped';
        this.logger.info(
          { worker_state: this.state },
          'Dispatch worker infrastructure stopped cleanly',
        );
      } finally {
        this.stopPromise = null;
      }
    })();

    this.stopPromise = runStop;
    return runStop;
  }
}
