import { z } from 'zod';
import { env } from '../../config/env.js';

export const DISPATCH_QUEUE_NAME = 'tl-dispatch';
export const DISPATCH_JOB_NAME = 'dispatch-order';

export const dispatchJobSourceSchema = z.enum(['ready', 'reconcile']);
export type DispatchJobSource = z.infer<typeof dispatchJobSourceSchema>;

export const dispatchJobDataSchema = z.strictObject({
  orderId: z.uuid('Invalid orderId').transform((v) => v.toLowerCase()),
  source: dispatchJobSourceSchema,
});

export type DispatchJobData = z.infer<typeof dispatchJobDataSchema>;

export function buildBullMqPrefix(redisKeyPrefix: string = env.REDIS_KEY_PREFIX): string {
  const trimmed = redisKeyPrefix.trim();
  if (!trimmed) {
    throw new Error('REDIS_KEY_PREFIX cannot be empty when building BullMQ prefix');
  }
  return `${trimmed}-bull`;
}

export function buildDispatchDeduplicationId(orderId: string): string {
  return `order-${orderId.toLowerCase()}`;
}
