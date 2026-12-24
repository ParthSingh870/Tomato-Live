import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { logger as defaultLogger } from '../../config/logger.js';
import {
  createRedisClient,
  ensureRedisConnected,
} from '../../infrastructure/redis/redis-client.js';
import { isValidCoordinate } from './eta.service.js';
import type { TrackingPubSubMessage } from './tracking.types.js';

export interface TrackingSubscriberOptions {
  redis?: Redis;
  logger?: Logger;
}

export function isValidTrackingPubSubMessage(msg: unknown): msg is TrackingPubSubMessage {
  if (typeof msg !== 'object' || msg === null) return false;
  const rec = msg as Record<string, unknown>;
  if (rec['kind'] === 'order_event') {
    return (
      (rec['eventType'] === 'status' || rec['eventType'] === 'assigned') &&
      typeof rec['orderId'] === 'string' &&
      rec['orderId'].trim() !== '' &&
      typeof rec['emittedAtMs'] === 'number' &&
      Number.isFinite(rec['emittedAtMs'])
    );
  }
  if (rec['kind'] === 'rider_location') {
    return (
      typeof rec['riderId'] === 'string' &&
      rec['riderId'].trim() !== '' &&
      typeof rec['lat'] === 'number' &&
      typeof rec['lng'] === 'number' &&
      isValidCoordinate(rec['lat'], rec['lng']) &&
      typeof rec['lastSeenAt'] === 'string' &&
      typeof rec['lastSeenMs'] === 'number' &&
      Number.isFinite(rec['lastSeenMs']) &&
      rec['lastSeenMs'] > 0
    );
  }
  return false;
}

export class TrackingSubscriber extends EventEmitter {
  private readonly logger: Logger;
  private readonly ownedRedis: boolean;
  private subscriber: Redis | null;
  private readonly channelRefs = new Map<string, number>();
  private hasConnectedOnce = false;
  private closed = false;

  constructor(options: TrackingSubscriberOptions = {}) {
    super();
    this.setMaxListeners(100);
    this.logger = options.logger ?? defaultLogger;
    if (options.redis) {
      this.subscriber = options.redis;
      this.ownedRedis = false;
      this.attachListeners(this.subscriber);
    } else {
      this.subscriber = null;
      this.ownedRedis = true;
    }
  }

  public getRedisClientForTesting(): Redis | null {
    return this.subscriber;
  }

  private getOrCreateSubscriber(): Redis {
    if (!this.subscriber) {
      this.subscriber = createRedisClient({
        connectionName: 'tomato-live-tracking-sub',
        enableOfflineQueue: true,
        autoResendUnfulfilledCommands: true,
      });
      this.attachListeners(this.subscriber);
    }
    return this.subscriber;
  }

  private attachListeners(client: Redis): void {
    client.on('message', (channel: string, raw: string) => {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isValidTrackingPubSubMessage(parsed)) {
          this.logger.warn({ channel }, 'Ignoring malformed tracking Pub/Sub payload');
          return;
        }
        this.emit('trackingMessage', channel, parsed);
      } catch (err) {
        this.logger.warn(
          { channel, errName: err instanceof Error ? err.name : 'Error' },
          'Failed to parse tracking Pub/Sub payload',
        );
      }
    });

    client.on('ready', () => {
      if (this.closed) return;
      if (this.hasConnectedOnce) {
        const channels = Array.from(this.channelRefs.keys());
        if (channels.length > 0) {
          void client.subscribe(...channels).catch((err: unknown) => {
            this.logger.warn(
              { errName: err instanceof Error ? err.name : 'Error' },
              'Failed to resubscribe tracking channels after Redis reconnect',
            );
          });
        }
        this.emit('resync');
      }
      this.hasConnectedOnce = true;
    });
  }

  private isClosedState(): boolean {
    return this.closed;
  }

  public async retainChannel(channel: string): Promise<void> {
    if (this.isClosedState()) return;
    const prev = this.channelRefs.get(channel) ?? 0;
    this.channelRefs.set(channel, prev + 1);
    if (prev === 0) {
      try {
        const sub = await ensureRedisConnected(this.getOrCreateSubscriber());
        // If all retainers released while connecting, do not leave an orphan subscription
        if (this.isClosedState() || (this.channelRefs.get(channel) ?? 0) === 0) {
          return;
        }
        await sub.subscribe(channel);
        if (this.isClosedState() || (this.channelRefs.get(channel) ?? 0) === 0) {
          if (sub.status === 'ready') {
            await sub.unsubscribe(channel).catch(() => undefined);
          }
        }
      } catch (err) {
        this.logger.warn(
          { channel, errName: err instanceof Error ? err.name : 'Error' },
          'Tracking channel subscribe failed; snapshot recovery remains active',
        );
      }
    }
  }

  public async releaseChannel(channel: string): Promise<void> {
    const prev = this.channelRefs.get(channel);
    if (prev === undefined) return;
    if (prev <= 1) {
      this.channelRefs.delete(channel);
      if (this.subscriber && this.subscriber.status === 'ready') {
        try {
          await this.subscriber.unsubscribe(channel);
        } catch {
          // Best-effort unsubscribe during cleanup
        }
      }
    } else {
      this.channelRefs.set(channel, prev - 1);
    }
  }

  public getSubscribedChannelCount(): number {
    return this.channelRefs.size;
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.channelRefs.clear();
    if (this.subscriber && this.ownedRedis) {
      const sub = this.subscriber;
      this.subscriber = null;
      if (sub.status !== 'end') {
        try {
          await sub.quit();
        } catch {
          sub.disconnect();
        }
      }
    }
  }
}
