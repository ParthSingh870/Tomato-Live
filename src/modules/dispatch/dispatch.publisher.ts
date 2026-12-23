import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import {
  closeBullMqConnection,
  ensureRedisConnected,
} from '../../infrastructure/queue/bullmq-connections.js';
import {
  buildDispatchDeduplicationId,
  DISPATCH_JOB_NAME,
  DISPATCH_QUEUE_NAME,
  dispatchJobDataSchema,
} from '../../infrastructure/queue/dispatch-job.schemas.js';
import {
  createDispatchQueue,
  type DispatchQueue,
} from '../../infrastructure/queue/dispatch-queue.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { DispatchPublishInput, DispatchPublishResult } from './dispatch.types.js';

export interface DispatchPublisherOptions {
  queue?: DispatchQueue;
  connection?: Redis;
  prefix?: string;
  attempts?: number;
  backoffMs?: number;
  logger?: Logger;
  suppressFailureLog?: boolean;
}

export class DispatchPublisher {
  private readonly queue: DispatchQueue;
  private readonly connection: Redis;
  private readonly ownsQueue: boolean;
  private readonly ownsConnection: boolean;
  private readonly logger: Logger;
  private readonly suppressFailureLog: boolean;
  private closed = false;

  constructor(options: DispatchPublisherOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
    this.suppressFailureLog = options.suppressFailureLog ?? false;

    if (options.queue) {
      this.queue = options.queue;
      this.connection = options.connection ?? (options.queue.opts.connection as Redis);
      this.ownsQueue = false;
      this.ownsConnection = false;
    } else {
      const created = createDispatchQueue({
        ...(options.connection !== undefined ? { connection: options.connection } : {}),
        ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        ...(options.backoffMs !== undefined ? { backoffMs: options.backoffMs } : {}),
      });
      this.queue = created.queue;
      this.connection = created.connection;
      this.ownsQueue = true;
      this.ownsConnection = created.ownsConnection;
    }
  }

  public getQueue(): DispatchQueue {
    return this.queue;
  }

  public getConnection(): Redis {
    return this.connection;
  }

  public async publishDispatchJob(
    input: DispatchPublishInput,
    options: { suppressFailureLog?: boolean } = {},
  ): Promise<DispatchPublishResult> {
    const parsed = dispatchJobDataSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid dispatch job payload',
        details: parsed.error.issues,
      });
    }

    const deduplicationId = buildDispatchDeduplicationId(parsed.data.orderId);

    try {
      await ensureRedisConnected(this.connection);
      const job = await this.queue.add(DISPATCH_JOB_NAME, parsed.data, {
        deduplication: { id: deduplicationId },
      });

      this.logger.debug(
        {
          queue_name: DISPATCH_QUEUE_NAME,
          job_id: job.id,
          order_id: parsed.data.orderId,
          source: parsed.data.source,
        },
        'Dispatch job submitted to queue',
      );

      return {
        accepted: true,
        queueName: DISPATCH_QUEUE_NAME,
        jobId: job.id,
        deduplicationId,
      };
    } catch (err) {
      const errorName = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : 'Queue publication failed';
      if (!(options.suppressFailureLog ?? this.suppressFailureLog)) {
        this.logger.warn(
          {
            queue_name: DISPATCH_QUEUE_NAME,
            order_id: parsed.data.orderId,
            source: parsed.data.source,
            errName: errorName,
          },
          'Dispatch job publication failed',
        );
      }

      return {
        accepted: false,
        queueName: DISPATCH_QUEUE_NAME,
        deduplicationId,
        errorName,
        message,
      };
    }
  }

  public async publishDispatchJobBestEffort(
    input: DispatchPublishInput,
    options: { suppressFailureLog?: boolean } = {},
  ): Promise<DispatchPublishResult> {
    try {
      return await this.publishDispatchJob(input, options);
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      return {
        accepted: false,
        queueName: DISPATCH_QUEUE_NAME,
        deduplicationId: buildDispatchDeduplicationId(input.orderId),
        errorName: err instanceof Error ? err.name : 'Error',
        message: err instanceof Error ? err.message : 'Unexpected publication error',
      };
    }
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.ownsQueue) {
      await this.queue.close().catch(() => undefined);
    }
    if (this.ownsConnection) {
      await closeBullMqConnection(this.connection);
    }
  }
}

let sharedPublisher: DispatchPublisher | null = null;

export function getSharedDispatchPublisher(): DispatchPublisher {
  if (!sharedPublisher) {
    sharedPublisher = new DispatchPublisher();
  }
  return sharedPublisher;
}

export async function closeSharedDispatchPublisher(): Promise<void> {
  if (!sharedPublisher) {
    return;
  }
  const pub = sharedPublisher;
  sharedPublisher = null;
  await pub.close();
}
