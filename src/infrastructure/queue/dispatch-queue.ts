import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { closeBullMqConnection, createBullMqProducerConnection } from './bullmq-connections.js';
import {
  buildBullMqPrefix,
  DISPATCH_JOB_NAME,
  DISPATCH_QUEUE_NAME,
  type DispatchJobData,
} from './dispatch-job.schemas.js';

export type DispatchQueue = Queue<DispatchJobData, unknown, typeof DISPATCH_JOB_NAME>;

export interface CreateDispatchQueueOptions {
  connection?: Redis;
  prefix?: string;
  attempts?: number;
  backoffMs?: number;
}

export function buildDefaultDispatchJobOptions(
  attempts: number = env.DISPATCH_JOB_ATTEMPTS,
  backoffMs: number = env.DISPATCH_JOB_BACKOFF_MS,
): JobsOptions {
  return {
    attempts,
    backoff: {
      type: 'exponential',
      delay: backoffMs,
    },
    removeOnComplete: {
      age: 3_600,
      count: 2_000,
    },
    removeOnFail: {
      age: 86_400,
      count: 5_000,
    },
  };
}

export function createDispatchQueue(options: CreateDispatchQueueOptions = {}): {
  queue: DispatchQueue;
  connection: Redis;
  ownsConnection: boolean;
} {
  const ownsConnection = options.connection === undefined;
  const connection = options.connection ?? createBullMqProducerConnection();
  const prefix = options.prefix ?? buildBullMqPrefix();

  const queue: DispatchQueue = new Queue<DispatchJobData, unknown, typeof DISPATCH_JOB_NAME>(
    DISPATCH_QUEUE_NAME,
    {
      connection,
      prefix,
      defaultJobOptions: buildDefaultDispatchJobOptions(options.attempts, options.backoffMs),
    },
  );

  queue.on('error', (err: Error) => {
    logger.warn(
      { queue_name: DISPATCH_QUEUE_NAME, errName: err.name },
      'BullMQ dispatch queue error',
    );
  });

  return { queue, connection, ownsConnection };
}

let singletonBundle: { queue: DispatchQueue; connection: Redis } | null = null;

export function getDispatchQueue(): DispatchQueue {
  if (!singletonBundle) {
    const created = createDispatchQueue();
    singletonBundle = { queue: created.queue, connection: created.connection };
  }
  return singletonBundle.queue;
}

export async function closeDispatchQueue(): Promise<void> {
  if (!singletonBundle) {
    return;
  }
  const { queue, connection } = singletonBundle;
  singletonBundle = null;
  await queue.close().catch(() => undefined);
  await closeBullMqConnection(connection);
}
