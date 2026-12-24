import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger as defaultLogger } from '../../config/logger.js';
import { ensureRedisConnected, getRedisClient } from '../../infrastructure/redis/redis-client.js';
import type { TrackingPubSubMessage } from './tracking.types.js';

export function buildOrderTrackingChannel(
  orderId: string,
  prefix: string = env.REDIS_KEY_PREFIX,
): string {
  return `${prefix.trim()}:track:order:${orderId.toLowerCase()}`;
}

export function buildRiderTrackingChannel(
  riderId: string,
  prefix: string = env.REDIS_KEY_PREFIX,
): string {
  return `${prefix.trim()}:track:rider:${riderId.toLowerCase()}`;
}

export interface TrackingPublisherOptions {
  redis?: Redis;
  prefix?: string;
  logger?: Logger;
}

export class TrackingPublisher {
  private readonly redisOverride?: Redis | undefined;
  private readonly prefix?: string | undefined;
  private readonly logger: Logger;

  constructor(options: TrackingPublisherOptions = {}) {
    this.redisOverride = options.redis;
    this.prefix = options.prefix;
    this.logger = options.logger ?? defaultLogger;
  }

  private getRedis(): Redis {
    return this.redisOverride ?? getRedisClient();
  }

  private getPrefix(): string {
    return this.prefix ?? env.REDIS_KEY_PREFIX;
  }

  public async publishOrderEvent(
    message: Extract<TrackingPubSubMessage, { kind: 'order_event' }>,
  ): Promise<void> {
    try {
      const redis = await ensureRedisConnected(this.getRedis());
      const channel = buildOrderTrackingChannel(message.orderId, this.getPrefix());
      await redis.publish(channel, JSON.stringify(message));
    } catch (err) {
      this.logger.warn(
        {
          order_id: message.orderId,
          event_type: message.eventType,
          errName: err instanceof Error ? err.name : 'Error',
        },
        'Best-effort tracking order notification failed',
      );
    }
  }

  public async publishRiderLocation(
    message: Extract<TrackingPubSubMessage, { kind: 'rider_location' }>,
  ): Promise<void> {
    try {
      const redis = await ensureRedisConnected(this.getRedis());
      const channel = buildRiderTrackingChannel(message.riderId, this.getPrefix());
      await redis.publish(channel, JSON.stringify(message));
    } catch (err) {
      this.logger.debug(
        {
          rider_id: message.riderId,
          errName: err instanceof Error ? err.name : 'Error',
        },
        'Best-effort tracking rider location notification failed',
      );
    }
  }
}

export const trackingPublisher = new TrackingPublisher();
