import type { Response } from 'express';
import type { OrderStatus } from '../../generated/prisma/client.js';
import type { TrackingEventType, TrackingSnapshotPayload } from './tracking.types.js';

export interface TrackingStreamClient {
  id: string;
  orderId: string;
  riderId: string | null;
  jwtExpMs: number | null;
  res: Response;
  orderChannel: string;
  riderChannel: string | null;
  retainedChannels: Set<string>;
  initializing: boolean;
  initialized: boolean;
  closing?: boolean;
  expiryNotified?: boolean;
  cleanupDone?: boolean;
  closed: boolean;
  draining: boolean;
  pendingCoalescedFrame: string | null;
  pendingCriticalFrames: string[];
  drainTimeout: ReturnType<typeof setTimeout> | null;
  eventCounter: number;
  lastAppliedVersion: number;
  lastRiderLocationMs: number | null;
  lastEmittedStatus: OrderStatus | null;
  lastEmittedRiderOnline: boolean | null;
  lastSnapshot: TrackingSnapshotPayload | null;
  refreshInFlight: boolean;
  queuedRefresh: boolean;
  onCleanup: () => void;
}

const MAX_PENDING_CRITICAL_FRAMES = 4;

export function formatSseFrame(options: {
  id?: string;
  event: TrackingEventType | 'error';
  data: unknown;
}): string {
  const safeJson = JSON.stringify(options.data).replace(/[\r\n]/g, '');
  const lines: string[] = [];
  if (options.id) {
    lines.push(`id: ${options.id.replace(/[\r\n]/g, '')}`);
  }
  lines.push(`event: ${options.event}`);
  lines.push(`data: ${safeJson}`);
  return `${lines.join('\n')}\n\n`;
}

export class TrackingRegistry {
  private readonly clientsByOrder = new Map<string, Set<TrackingStreamClient>>();
  private readonly clientsByRider = new Map<string, Set<TrackingStreamClient>>();
  private readonly allClients = new Set<TrackingStreamClient>();

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweepInFlight = false;

  private readonly slowConsumerTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly sweepIntervalMs: number;

  private onSweepCallback:
    ((clients: ReadonlyArray<TrackingStreamClient>) => Promise<void>) | null = null;

  constructor(
    options: {
      slowConsumerTimeoutMs?: number;
      heartbeatIntervalMs?: number;
      sweepIntervalMs?: number;
    } = {},
  ) {
    this.slowConsumerTimeoutMs = options.slowConsumerTimeoutMs ?? 5_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 5_000;
  }

  public setSweepHandler(
    handler: (clients: ReadonlyArray<TrackingStreamClient>) => Promise<void>,
  ): void {
    this.onSweepCallback = handler;
  }

  public register(client: TrackingStreamClient): void {
    if (this.allClients.has(client)) return;
    this.allClients.add(client);

    let orderSet = this.clientsByOrder.get(client.orderId);
    if (!orderSet) {
      orderSet = new Set();
      this.clientsByOrder.set(client.orderId, orderSet);
    }
    orderSet.add(client);

    if (client.riderId) {
      this.bindRider(client, client.riderId);
    }

    this.ensureTimersStarted();
  }

  public bindRider(client: TrackingStreamClient, riderId: string): void {
    if (client.closed) return;
    const normalized = riderId.toLowerCase();
    if (client.riderId && client.riderId !== normalized) {
      this.unbindRider(client);
      client.lastRiderLocationMs = null;
    }
    client.riderId = normalized;
    let riderSet = this.clientsByRider.get(normalized);
    if (!riderSet) {
      riderSet = new Set();
      this.clientsByRider.set(normalized, riderSet);
    }
    riderSet.add(client);
  }

  public unbindRider(client: TrackingStreamClient): void {
    if (!client.riderId) return;
    const set = this.clientsByRider.get(client.riderId);
    if (set) {
      set.delete(client);
      if (set.size === 0) {
        this.clientsByRider.delete(client.riderId);
      }
    }
    client.riderId = null;
    client.lastRiderLocationMs = null;
  }

  public unregister(client: TrackingStreamClient): void {
    if (!this.allClients.has(client)) return;
    this.allClients.delete(client);

    const orderSet = this.clientsByOrder.get(client.orderId);
    if (orderSet) {
      orderSet.delete(client);
      if (orderSet.size === 0) {
        this.clientsByOrder.delete(client.orderId);
      }
    }

    this.unbindRider(client);
    if (client.drainTimeout) {
      clearTimeout(client.drainTimeout);
      client.drainTimeout = null;
    }
    client.pendingCoalescedFrame = null;
    client.pendingCriticalFrames.length = 0;

    if (this.allClients.size === 0) {
      this.stopTimers();
    }
  }

  public getClientsByOrder(orderId: string): ReadonlyArray<TrackingStreamClient> {
    return Array.from(this.clientsByOrder.get(orderId.toLowerCase()) ?? []);
  }

  public getClientsByRider(riderId: string): ReadonlyArray<TrackingStreamClient> {
    return Array.from(this.clientsByRider.get(riderId.toLowerCase()) ?? []);
  }

  public getAllClients(): ReadonlyArray<TrackingStreamClient> {
    return Array.from(this.allClients);
  }

  public getActiveCount(): number {
    return this.allClients.size;
  }

  public writeFrame(
    client: TrackingStreamClient,
    frame: string,
    coalesceable = false,
    isHeartbeat = false,
    allowDuringClosing = false,
  ): boolean {
    if (
      client.closed ||
      (client.closing && !allowDuringClosing) ||
      client.res.writableEnded ||
      client.res.destroyed
    ) {
      if (!client.closing) {
        this.closeClient(client);
      }
      return false;
    }

    if (client.draining) {
      if (isHeartbeat) {
        return true; // Skip heartbeat comments during backpressure
      }
      if (coalesceable) {
        client.pendingCoalescedFrame = frame;
        return true;
      }
      // Critical business frames (status, assigned, offline, error) are bounded-queued
      if (client.pendingCriticalFrames.length >= MAX_PENDING_CRITICAL_FRAMES) {
        // Cannot safely queue further critical frames: close slow consumer so it reconnects to snapshot
        this.closeClient(client);
        return false;
      }
      client.pendingCriticalFrames.push(frame);
      return true;
    }

    const ok = client.res.write(frame);
    if (!ok) {
      client.draining = true;
      if (client.drainTimeout) {
        clearTimeout(client.drainTimeout);
      }
      client.drainTimeout = setTimeout(() => {
        this.closeClient(client);
      }, this.slowConsumerTimeoutMs);
      client.drainTimeout.unref();

      client.res.once('drain', () => {
        if (client.drainTimeout) {
          clearTimeout(client.drainTimeout);
          client.drainTimeout = null;
        }
        client.draining = false;
        if (client.closed || client.res.writableEnded || client.res.destroyed) {
          return;
        }
        if (client.jwtExpMs !== null && Date.now() >= client.jwtExpMs) {
          // Release pending protected frames if JWT expired while draining
          client.pendingCriticalFrames.length = 0;
          client.pendingCoalescedFrame = null;
          if (!client.expiryNotified && !client.closing) {
            client.expiryNotified = true;
            const errFrame = formatSseFrame({
              event: 'error',
              data: {
                code: 'TOKEN_EXPIRED',
                message: 'Authentication token expired; reconnect with a fresh JWT',
              },
            });
            try {
              client.res.write(errFrame);
            } catch {
              // Ignore write-after-close
            }
          }
          this.closeClient(client);
          return;
        }
        const critical = client.pendingCriticalFrames.splice(0);
        for (const cf of critical) {
          if (!this.writeFrame(client, cf, false, false, Boolean(client.closing))) return;
        }
        if (this.hasPendingDrain(client)) {
          return;
        }
        if (client.closing) {
          client.pendingCoalescedFrame = null;
          this.closeClient(client);
          return;
        }
        const pending = client.pendingCoalescedFrame;
        client.pendingCoalescedFrame = null;
        if (pending) {
          this.writeFrame(client, pending, true);
        }
      });
    }
    return true;
  }

  private hasPendingDrain(client: TrackingStreamClient): boolean {
    return client.draining && client.pendingCriticalFrames.length > 0;
  }

  public closeAfterFlush(client: TrackingStreamClient): void {
    if (client.closed || client.closing) return;
    client.closing = true;
    client.pendingCoalescedFrame = null;

    // Detach from order/rider routing and release Redis subscriptions immediately
    const orderSet = this.clientsByOrder.get(client.orderId);
    if (orderSet) {
      orderSet.delete(client);
      if (orderSet.size === 0) {
        this.clientsByOrder.delete(client.orderId);
      }
    }
    this.unbindRider(client);
    this.runCleanupOnce(client);

    if (!client.draining || client.pendingCriticalFrames.length === 0) {
      this.closeClient(client);
    }
  }

  private runCleanupOnce(client: TrackingStreamClient): void {
    if (client.cleanupDone) return;
    client.cleanupDone = true;
    try {
      client.onCleanup();
    } catch {
      // Idempotent cleanup
    }
  }

  public closeClient(client: TrackingStreamClient): void {
    if (client.closed) return;
    client.closed = true;
    this.unregister(client);
    this.runCleanupOnce(client);
    if (!client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end();
      } catch {
        // Ignore write-after-close
      }
    }
  }

  public closeAll(): void {
    for (const client of Array.from(this.allClients)) {
      this.closeClient(client);
    }
    this.stopTimers();
  }

  private ensureTimersStarted(): void {
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const client of Array.from(this.allClients)) {
          this.writeFrame(client, ': ping\n\n', false, true);
        }
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    }

    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        if (this.sweepInFlight) return;
        const snapshot = Array.from(this.allClients);
        if (snapshot.length === 0 || !this.onSweepCallback) return;
        this.sweepInFlight = true;
        void this.onSweepCallback(snapshot)
          .catch(() => undefined)
          .finally(() => {
            this.sweepInFlight = false;
          });
      }, this.sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}
