import type { Logger } from 'pino';
import { env } from '../../config/env.js';
import { logger as defaultLogger } from '../../config/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  dispatchScheduleRepository as defaultScheduleRepo,
  type DispatchScheduleRepository,
} from './dispatch-schedule.repository.js';
import type { DispatchPublisher } from './dispatch.publisher.js';
import type { ReconcileTickResult } from './dispatch.types.js';

export interface DispatchReconcilerOptions {
  publisher: DispatchPublisher;
  scheduleRepository?: DispatchScheduleRepository;
  intervalMs?: number;
  batchSize?: number;
  publishConcurrency?: number;
  shutdownTimeoutMs?: number;
  errorLogIntervalMs?: number;
  logger?: Logger;
}

export class DispatchReconciler {
  private readonly publisher: DispatchPublisher;
  private readonly scheduleRepo: DispatchScheduleRepository;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly publishConcurrency: number;
  private readonly shutdownTimeoutMs: number;
  private readonly errorLogIntervalMs: number;
  private readonly logger: Logger;

  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private stopRequested = false;
  private lifecycleGen = 0;
  private inFlightTick: Promise<ReconcileTickResult> | null = null;
  private lastErrorLogAt = 0;

  constructor(options: DispatchReconcilerOptions) {
    this.publisher = options.publisher;
    this.scheduleRepo = options.scheduleRepository ?? defaultScheduleRepo;
    this.intervalMs = options.intervalMs ?? env.DISPATCH_RECONCILE_INTERVAL_MS;
    this.batchSize = options.batchSize ?? env.DISPATCH_RECONCILE_BATCH_SIZE;
    this.publishConcurrency = Math.max(1, options.publishConcurrency ?? 10);
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 3_000;
    this.errorLogIntervalMs = options.errorLogIntervalMs ?? 60_000;
    this.logger = options.logger ?? defaultLogger;
  }

  public isRunning(): boolean {
    return this.started;
  }

  private logRateLimitedWarning(payload: Record<string, unknown>, message: string): void {
    const now = Date.now();
    if (now - this.lastErrorLogAt >= this.errorLogIntervalMs) {
      this.lastErrorLogAt = now;
      this.logger.warn(payload, message);
    }
  }

  public async tick(): Promise<ReconcileTickResult> {
    if (this.inFlightTick) {
      return {
        outcome: 'skipped_overlap',
        scheduledCount: 0,
        publishedCount: 0,
        publicationFailureCount: 0,
        skippedCount: 0,
        skippedDueToOverlap: true,
        reconciliationLatencyMs: 0,
      };
    }

    const run = this.executeTick(this.lifecycleGen);
    this.inFlightTick = run;
    try {
      return await run;
    } finally {
      this.inFlightTick = null;
    }
  }

  private async executeTick(gen: number): Promise<ReconcileTickResult> {
    const startMs = Date.now();
    let orderIds: string[];

    try {
      const snapshot = await this.scheduleRepo.findSchedulingCandidates(this.batchSize);
      orderIds = snapshot.allOrderIds;
    } catch (err) {
      const errorName = err instanceof Error ? err.name : 'Error';
      const reconciliationLatencyMs = Date.now() - startMs;
      this.logRateLimitedWarning(
        {
          errName: errorName,
          reconciliation_latency_ms: reconciliationLatencyMs,
        },
        'Dispatch reconciliation database scan failed',
      );
      return {
        outcome: 'scan_failed',
        scheduledCount: 0,
        publishedCount: 0,
        publicationFailureCount: 0,
        skippedCount: 0,
        skippedDueToOverlap: false,
        reconciliationLatencyMs,
        errorName,
      };
    }

    let publishedCount = 0;
    let publicationFailureCount = 0;
    let skippedCount = 0;
    let publisherUnavailable = false;
    let lastErrorName: string | undefined;

    for (let i = 0; i < orderIds.length; i += this.publishConcurrency) {
      if (this.stopRequested || gen !== this.lifecycleGen || publisherUnavailable) {
        skippedCount += orderIds.length - i;
        break;
      }

      const chunk = orderIds.slice(i, i + this.publishConcurrency);
      const chunkResults = await Promise.all(
        chunk.map(async (orderId) => {
          try {
            const res = await this.publisher.publishDispatchJobBestEffort(
              { orderId, source: 'reconcile' },
              { suppressFailureLog: true },
            );
            return { kind: 'result' as const, res };
          } catch (err) {
            return {
              kind: 'invalid' as const,
              errorName:
                err instanceof AppError ? err.code : err instanceof Error ? err.name : 'Error',
            };
          }
        }),
      );

      for (const item of chunkResults) {
        if (item.kind === 'invalid') {
          // Malformed individual record: record failure without starving unrelated valid orders
          publicationFailureCount += 1;
          lastErrorName = lastErrorName ?? item.errorName;
          continue;
        }
        if (item.res.accepted) {
          publishedCount += 1;
        } else {
          publicationFailureCount += 1;
          publisherUnavailable = true;
          lastErrorName = lastErrorName ?? item.res.errorName;
        }
      }
    }

    const reconciliationLatencyMs = Date.now() - startMs;
    const outcome = publicationFailureCount > 0 ? 'publish_degraded' : 'ok';

    if (outcome === 'publish_degraded') {
      this.logRateLimitedWarning(
        {
          outcome,
          scheduled_count: orderIds.length,
          published_count: publishedCount,
          publication_failure_count: publicationFailureCount,
          skipped_count: skippedCount,
          reconciliation_latency_ms: reconciliationLatencyMs,
          ...(lastErrorName !== undefined ? { errName: lastErrorName } : {}),
        },
        'Dispatch reconciliation tick completed in degraded state',
      );
    } else if (orderIds.length > 0) {
      this.logger.debug(
        {
          scheduled_count: orderIds.length,
          published_count: publishedCount,
          publication_failure_count: publicationFailureCount,
          reconciliation_latency_ms: reconciliationLatencyMs,
        },
        'Dispatch reconciliation tick completed',
      );
    }

    return {
      outcome,
      scheduledCount: orderIds.length,
      publishedCount,
      publicationFailureCount,
      skippedCount,
      skippedDueToOverlap: false,
      reconciliationLatencyMs,
      ...(lastErrorName !== undefined ? { errorName: lastErrorName } : {}),
    };
  }

  private scheduleNext(gen: number): void {
    if (!this.started || this.stopRequested || gen !== this.lifecycleGen) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.started || this.stopRequested || gen !== this.lifecycleGen) {
        return;
      }
      void this.tick().finally(() => {
        if (this.started && !this.stopRequested && gen === this.lifecycleGen) {
          this.scheduleNext(gen);
        }
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  public start(): void {
    if (this.started) {
      return;
    }
    this.lifecycleGen += 1;
    this.stopRequested = false;
    this.started = true;
    this.scheduleNext(this.lifecycleGen);
  }

  public async stop(): Promise<void> {
    this.lifecycleGen += 1;
    this.stopRequested = true;
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick) {
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.inFlightTick.catch(() => undefined),
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, this.shutdownTimeoutMs);
            waitTimer.unref();
          }),
        ]);
      } finally {
        if (waitTimer !== undefined) {
          clearTimeout(waitTimer);
        }
      }
    }
  }
}
