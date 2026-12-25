import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import type { OrderStatus } from '../../generated/prisma/client.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import {
  riderLocationRepository as defaultRiderLocationRepo,
  type RiderLocationRepository,
} from '../riders/rider-location.repository.js';
import {
  calculateDynamicEta,
  EtaSpeedTracker,
  getDefaultEtaConfig,
  sharedEtaSpeedTracker,
} from './eta.service.js';
import { buildOrderTrackingChannel, buildRiderTrackingChannel } from './tracking.publisher.js';
import {
  formatSseFrame,
  TrackingRegistry,
  type TrackingStreamClient,
} from './tracking.registry.js';
import {
  trackingRepository as defaultTrackingRepo,
  type AuthoritativeTrackingOrder,
  type TrackingRepository,
} from './tracking.repository.js';
import { TrackingSubscriber } from './tracking.subscriber.js';
import type {
  TrackingDispatchState,
  TrackingEventType,
  TrackingPubSubMessage,
  TrackingRiderLocationStatus,
  TrackingRiderPayload,
  TrackingSnapshotPayload,
} from './tracking.types.js';

const TERMINAL_STATUSES = new Set<OrderStatus>(['DELIVERED', 'CANCELLED']);

export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function isClientClosed(client: TrackingStreamClient): boolean {
  return client.closed || Boolean(client.closing);
}

export interface TrackingServiceOptions {
  repository?: TrackingRepository;
  riderLocationRepository?: RiderLocationRepository;
  subscriber?: TrackingSubscriber;
  registry?: TrackingRegistry;
  speedTracker?: EtaSpeedTracker;
  logger?: Logger;
  redisKeyPrefix?: string;
}

export class TrackingService {
  private readonly repository: TrackingRepository;
  private readonly riderLocationRepo: RiderLocationRepository;
  private readonly subscriber: TrackingSubscriber;
  private readonly registry: TrackingRegistry;
  private readonly speedTracker: EtaSpeedTracker;
  private readonly logger: Logger;
  private readonly redisKeyPrefix?: string | undefined;
  private sweepTickCount = 0;
  private resyncInFlight = false;

  constructor(options: TrackingServiceOptions = {}) {
    this.repository = options.repository ?? defaultTrackingRepo;
    this.riderLocationRepo = options.riderLocationRepository ?? defaultRiderLocationRepo;
    this.subscriber = options.subscriber ?? new TrackingSubscriber();
    this.registry = options.registry ?? new TrackingRegistry();
    this.speedTracker = options.speedTracker ?? sharedEtaSpeedTracker;
    this.logger = options.logger ?? defaultLogger;
    this.redisKeyPrefix = options.redisKeyPrefix;

    this.subscriber.on('trackingMessage', (channel: string, msg: TrackingPubSubMessage) => {
      void this.handlePubSubMessage(channel, msg).catch((err: unknown) => {
        this.logger.warn(
          { errName: err instanceof Error ? err.name : 'Error' },
          'Unhandled error in tracking Pub/Sub message handler',
        );
      });
    });
    this.subscriber.on('resync', () => {
      void this.resyncAllActiveOrders().catch((err: unknown) => {
        this.logger.warn(
          { errName: err instanceof Error ? err.name : 'Error' },
          'Unhandled error in tracking resync handler',
        );
      });
    });
    this.registry.setSweepHandler(async (clients) => {
      try {
        await this.handleSweep(clients);
      } catch (err) {
        this.logger.warn(
          { errName: err instanceof Error ? err.name : 'Error' },
          'Unhandled error in tracking sweep handler',
        );
      }
    });
  }

  public getRegistry(): TrackingRegistry {
    return this.registry;
  }

  public getSubscriber(): TrackingSubscriber {
    return this.subscriber;
  }

  public async shutdown(): Promise<void> {
    this.registry.closeAll();
    await this.subscriber.close();
  }

  public async authorizeOrderForTracking(
    orderId: string,
    actor: AuthenticatedPrincipal,
  ): Promise<AuthoritativeTrackingOrder> {
    const order = await this.repository.getOrderForTracking(orderId);
    if (!order) {
      throw new AppError({
        statusCode: 404,
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    }

    if (actor.role === 'ADMIN') {
      return order;
    }
    if (actor.role === 'CUSTOMER' && order.customerId.toLowerCase() === actor.id.toLowerCase()) {
      return order;
    }

    throw new AppError({
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'You are not allowed to track this order',
    });
  }

  private async retainClientChannel(client: TrackingStreamClient, channel: string): Promise<void> {
    if (client.retainedChannels.has(channel) || client.closed) return;
    client.retainedChannels.add(channel);
    await this.subscriber.retainChannel(channel);
    if (isClientClosed(client) && client.retainedChannels.delete(channel)) {
      await this.subscriber.releaseChannel(channel).catch(() => undefined);
    }
  }

  private async releaseClientChannel(client: TrackingStreamClient, channel: string): Promise<void> {
    if (!client.retainedChannels.delete(channel)) return;
    await this.subscriber.releaseChannel(channel).catch(() => undefined);
  }

  public async openStream(input: {
    orderId: string;
    actor: AuthenticatedPrincipal;
    jwtExpMs: number | null;
    lastEventId?: string;
    req: Request;
    res: Response;
  }): Promise<void> {
    const normalizedOrderId = input.orderId.toLowerCase();
    const initialOrder = await this.authorizeOrderForTracking(normalizedOrderId, input.actor);

    // Commit SSE headers only after authorization succeeds
    input.res.status(200);
    input.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    input.res.setHeader('Cache-Control', 'no-cache, no-transform');
    input.res.setHeader('X-Accel-Buffering', 'no');
    input.res.setHeader('Connection', 'keep-alive');
    input.res.flushHeaders();
    input.res.write('retry: 3000\n\n');

    const orderChannel = buildOrderTrackingChannel(normalizedOrderId, this.redisKeyPrefix);
    const client: TrackingStreamClient = {
      id: randomUUID(),
      orderId: normalizedOrderId,
      riderId: initialOrder.assignedRiderId?.toLowerCase() ?? null,
      jwtExpMs: input.jwtExpMs,
      res: input.res,
      orderChannel,
      riderChannel: null,
      retainedChannels: new Set<string>(),
      initializing: true,
      initialized: false,
      closing: false,
      expiryNotified: false,
      closed: false,
      draining: false,
      pendingCoalescedFrame: null,
      pendingCriticalFrames: [],
      drainTimeout: null,
      eventCounter: 0,
      lastAppliedVersion: initialOrder.version,
      lastRiderLocationMs: null,
      lastEmittedStatus: null,
      lastEmittedRiderOnline: null,
      lastSnapshot: null,
      refreshInFlight: false,
      queuedRefresh: false,
      onCleanup: () => {
        for (const ch of Array.from(client.retainedChannels)) {
          client.retainedChannels.delete(ch);
          void this.subscriber.releaseChannel(ch).catch(() => undefined);
        }
        client.riderChannel = null;
      },
    };

    const onSocketClose = () => {
      this.registry.closeClient(client);
    };
    input.req.once('close', onSocketClose);
    input.res.once('close', onSocketClose);

    this.registry.register(client);

    try {
      // Retain order channel BEFORE fetching authoritative snapshot so concurrent updates are queued
      await this.retainClientChannel(client, orderChannel);
      if (isClientClosed(client)) return;

      const freshOrder = isTerminalOrderStatus(initialOrder.status)
        ? initialOrder
        : ((await this.repository.getOrderForTracking(normalizedOrderId)) ?? initialOrder);

      if (isClientClosed(client)) return;

      if (!isTerminalOrderStatus(freshOrder.status) && freshOrder.assignedRiderId) {
        const nextRiderId = freshOrder.assignedRiderId.toLowerCase();
        this.registry.bindRider(client, nextRiderId);
        const rChan = buildRiderTrackingChannel(nextRiderId, this.redisKeyPrefix);
        client.riderChannel = rChan;
        await this.retainClientChannel(client, rChan);
      }

      if (isClientClosed(client)) return;

      const snapshot = await this.buildSnapshot(freshOrder);
      if (isClientClosed(client) || this.expireClientIfNeeded(client)) return;

      this.emitClientEvent(client, 'snapshot', snapshot, false);
      if (isClientClosed(client)) return;

      client.lastSnapshot = snapshot;
      client.lastAppliedVersion = freshOrder.version;
      client.lastEmittedStatus = snapshot.status;
      client.lastEmittedRiderOnline = snapshot.rider?.online ?? null;
      if (snapshot.rider?.last_seen_at) {
        const ms = Date.parse(snapshot.rider.last_seen_at);
        if (Number.isFinite(ms)) client.lastRiderLocationMs = ms;
      }
      client.initializing = false;
      client.initialized = true;

      if (input.lastEventId) {
        this.logger.debug(
          { order_id: normalizedOrderId, last_event_id: input.lastEventId },
          'SSE client reconnected with Last-Event-ID snapshot recovery',
        );
      }

      if (isTerminalOrderStatus(snapshot.status)) {
        this.registry.closeAfterFlush(client);
        return;
      }

      // Process any refresh queued while initialization was in flight
      if (client.queuedRefresh) {
        client.queuedRefresh = false;
        await this.refreshSingleOrder(normalizedOrderId);
      }
    } catch (err) {
      this.logger.warn(
        { order_id: normalizedOrderId, errName: err instanceof Error ? err.name : 'Error' },
        'Failed during SSE stream initialization after headers flushed; closing stream cleanly',
      );
      this.registry.closeClient(client);
    }
  }

  public async buildSnapshot(
    order: AuthoritativeTrackingOrder,
    wasSeenLiveBefore = false,
  ): Promise<TrackingSnapshotPayload> {
    const nowMs = Date.now();
    const dispatchState = this.deriveDispatchState(order);
    let riderPayload: TrackingRiderPayload | null = null;
    let etaRiderLoc: {
      lat: number | null;
      lng: number | null;
      status: TrackingRiderLocationStatus;
    } | null = null;

    // Terminal orders (DELIVERED, CANCELLED) NEVER fetch or expose live rider GPS
    if (!isTerminalOrderStatus(order.status) && order.assignedRiderId) {
      const riderId = order.assignedRiderId.toLowerCase();
      try {
        const latest = await this.riderLocationRepo.getLatestLocation(riderId);
        if (!latest.online) {
          const wasPreviouslySeen = wasSeenLiveBefore || latest.lastSeenAt !== null;
          const locStatus: TrackingRiderLocationStatus = wasPreviouslySeen
            ? 'OFFLINE'
            : 'NEVER_RECEIVED';
          riderPayload = {
            id: riderId,
            lat: null,
            lng: null,
            last_seen_at: latest.lastSeenAt,
            online: false,
            location_status: locStatus,
          };
          etaRiderLoc = { lat: null, lng: null, status: locStatus };
        } else {
          riderPayload = {
            id: riderId,
            lat: latest.lat,
            lng: latest.lng,
            last_seen_at: latest.lastSeenAt,
            online: true,
            location_status: 'LIVE',
          };
          etaRiderLoc = { lat: latest.lat, lng: latest.lng, status: 'LIVE' };
        }
      } catch {
        // Redis unavailable: do NOT falsely mark rider offline
        riderPayload = {
          id: riderId,
          lat: null,
          lng: null,
          last_seen_at: null,
          online: false,
          location_status: 'LOCATION_UNAVAILABLE',
        };
        etaRiderLoc = { lat: null, lng: null, status: 'LOCATION_UNAVAILABLE' };
      }
    }

    const smoothedSpeed =
      !isTerminalOrderStatus(order.status) && order.assignedRiderId
        ? this.speedTracker.getSmoothedSpeedKmh(order.assignedRiderId, nowMs)
        : null;

    const eta = calculateDynamicEta(
      {
        status: order.status,
        paymentStatus: order.paymentStatus,
        pickupLat: order.pickupLat,
        pickupLng: order.pickupLng,
        dropLat: order.dropLat,
        dropLng: order.dropLng,
        avgPrepMinutes: order.avgPrepMinutes,
        acceptedAtMs: order.acceptedAt ? order.acceptedAt.getTime() : null,
        deliveredAtMs: order.deliveredAt ? order.deliveredAt.getTime() : null,
        hasAssignedRider: !isTerminalOrderStatus(order.status) && order.assignedRiderId !== null,
        riderLocation: etaRiderLoc,
        smoothedSpeedKmh: smoothedSpeed,
        nowMs,
      },
      getDefaultEtaConfig(),
    );

    return {
      order_id: order.id.toLowerCase(),
      status: order.status,
      payment_status: order.paymentStatus,
      dispatch_state: dispatchState,
      rider: riderPayload,
      eta,
      version: order.version,
      timestamp: new Date(nowMs).toISOString(),
    };
  }

  private deriveDispatchState(order: AuthoritativeTrackingOrder): TrackingDispatchState {
    if (order.status === 'CANCELLED') return 'CANCELLED';
    if (order.status === 'DELIVERED') return 'COMPLETED';
    if (order.assignedRiderId !== null) return 'ASSIGNED';
    if (order.status === 'READY') return 'WAITING_FOR_RIDER';
    return 'UNASSIGNED';
  }

  private expireClientIfNeeded(client: TrackingStreamClient, nowMs = Date.now()): boolean {
    if (isClientClosed(client)) return true;
    if (client.jwtExpMs === null || nowMs < client.jwtExpMs) return false;
    if (!client.expiryNotified) {
      client.expiryNotified = true;
      client.eventCounter += 1;
      const id = `${client.orderId}:${String(client.eventCounter)}`;
      const frame = formatSseFrame({
        id,
        event: 'error',
        data: {
          code: 'TOKEN_EXPIRED',
          message: 'Authentication token expired; reconnect with a fresh JWT',
        },
      });
      this.registry.writeFrame(client, frame, false, false);
    }
    this.registry.closeAfterFlush(client);
    return true;
  }

  private emitClientEvent(
    client: TrackingStreamClient,
    event: TrackingEventType | 'error',
    payload: unknown,
    coalesceable: boolean,
  ): void {
    if (isClientClosed(client)) return;
    if (event !== 'error' && this.expireClientIfNeeded(client)) {
      return;
    }
    client.eventCounter += 1;
    const id = `${client.orderId}:${String(client.eventCounter)}`;
    const frame = formatSseFrame({ id, event, data: payload });
    this.registry.writeFrame(client, frame, coalesceable, false);
  }

  private async refreshSingleOrder(orderId: string): Promise<void> {
    const clients = this.registry.getClientsByOrder(orderId);
    if (clients.length === 0) return;
    const order = await this.repository.getOrderForTracking(orderId.toLowerCase());
    if (!order) return;
    const snapshot = await this.buildSnapshot(order);
    for (const client of clients) {
      await this.applyOrderSnapshotToClient(client, order, snapshot);
    }
  }

  private async handlePubSubMessage(_channel: string, msg: TrackingPubSubMessage): Promise<void> {
    if (msg.kind === 'order_event') {
      await this.refreshSingleOrder(msg.orderId);
      return;
    }

    // msg.kind === 'rider_location'
    const ridersClients = this.registry.getClientsByRider(msg.riderId);
    if (ridersClients.length === 0) return;

    const smoothedSpeed = this.speedTracker.recordSample(
      msg.riderId,
      msg.lat,
      msg.lng,
      msg.lastSeenMs,
      getDefaultEtaConfig(),
    );

    // Group clients by unique orderId so 100 subscribers on 1 order trigger only 1 DB lookup
    const clientsByOrder = new Map<string, TrackingStreamClient[]>();
    for (const client of ridersClients) {
      if (isClientClosed(client)) continue;
      if (this.expireClientIfNeeded(client)) continue;
      if (client.initializing || !client.initialized) {
        client.queuedRefresh = true;
        continue;
      }
      if (client.lastSnapshot && isTerminalOrderStatus(client.lastSnapshot.status)) {
        continue;
      }
      if (client.lastRiderLocationMs !== null && msg.lastSeenMs <= client.lastRiderLocationMs) {
        continue; // Reject older or duplicate GPS timestamp
      }
      const list = clientsByOrder.get(client.orderId) ?? [];
      list.push(client);
      clientsByOrder.set(client.orderId, list);
    }

    if (clientsByOrder.size === 0) return;

    const ordersMap = await this.repository.getOrdersForTrackingBatch(
      Array.from(clientsByOrder.keys()),
    );
    const nowMs = Date.now();

    for (const [orderId, orderClients] of clientsByOrder.entries()) {
      const order = ordersMap.get(orderId);
      if (!order) continue;

      if (
        isTerminalOrderStatus(order.status) ||
        order.assignedRiderId?.toLowerCase() !== msg.riderId.toLowerCase()
      ) {
        // Order became terminal or assignment changed: sync via authoritative order snapshot
        const snap = await this.buildSnapshot(order);
        for (const c of orderClients) {
          await this.applyOrderSnapshotToClient(c, order, snap);
        }
        continue;
      }

      const riderPayload: TrackingRiderPayload = {
        id: msg.riderId.toLowerCase(),
        lat: msg.lat,
        lng: msg.lng,
        last_seen_at: msg.lastSeenAt,
        online: true,
        location_status: 'LIVE',
      };
      const eta = calculateDynamicEta(
        {
          status: order.status,
          paymentStatus: order.paymentStatus,
          pickupLat: order.pickupLat,
          pickupLng: order.pickupLng,
          dropLat: order.dropLat,
          dropLng: order.dropLng,
          avgPrepMinutes: order.avgPrepMinutes,
          acceptedAtMs: order.acceptedAt ? order.acceptedAt.getTime() : null,
          deliveredAtMs: order.deliveredAt ? order.deliveredAt.getTime() : null,
          hasAssignedRider: true,
          riderLocation: { lat: msg.lat, lng: msg.lng, status: 'LIVE' },
          smoothedSpeedKmh: smoothedSpeed,
          nowMs,
        },
        getDefaultEtaConfig(),
      );

      for (const client of orderClients) {
        if (isClientClosed(client)) continue;
        if (this.expireClientIfNeeded(client, nowMs)) continue;
        if (order.version < client.lastAppliedVersion) continue;
        if (client.lastRiderLocationMs !== null && msg.lastSeenMs <= client.lastRiderLocationMs) {
          continue;
        }
        const nextSnapshot: TrackingSnapshotPayload = {
          order_id: order.id.toLowerCase(),
          status: order.status,
          payment_status: order.paymentStatus,
          dispatch_state: this.deriveDispatchState(order),
          rider: riderPayload,
          eta,
          version: order.version,
          timestamp: new Date(nowMs).toISOString(),
        };
        client.lastAppliedVersion = order.version;
        client.lastRiderLocationMs = msg.lastSeenMs;
        client.lastSnapshot = nextSnapshot;
        client.lastEmittedStatus = order.status;
        client.lastEmittedRiderOnline = true;

        this.emitClientEvent(client, 'location', nextSnapshot, true);
        this.emitClientEvent(client, 'eta', nextSnapshot, true);
      }
    }
  }

  public async applyOrderSnapshotToClient(
    client: TrackingStreamClient,
    order: AuthoritativeTrackingOrder,
    snapshot: TrackingSnapshotPayload,
  ): Promise<void> {
    if (isClientClosed(client)) return;
    if (this.expireClientIfNeeded(client)) return;
    if (client.initializing || !client.initialized) {
      client.queuedRefresh = true;
      return;
    }
    if (client.lastSnapshot && isTerminalOrderStatus(client.lastSnapshot.status)) {
      return; // Never regress from terminal state
    }
    if (order.version < client.lastAppliedVersion) {
      return; // Reject stale order version
    }

    const prev = client.lastSnapshot;
    const snapLocMs = snapshot.rider?.last_seen_at
      ? Date.parse(snapshot.rider.last_seen_at)
      : Number.NaN;
    const hasValidSnapLocMs = Number.isFinite(snapLocMs);

    // Reject delayed LIVE GPS snapshots that are older than or equal to already-applied GPS
    if (
      !isTerminalOrderStatus(snapshot.status) &&
      snapshot.rider?.location_status === 'LIVE' &&
      hasValidSnapLocMs &&
      client.lastRiderLocationMs !== null &&
      snapLocMs <= client.lastRiderLocationMs &&
      order.version === client.lastAppliedVersion &&
      prev?.rider?.location_status === 'LIVE'
    ) {
      return;
    }

    const prevRiderId = client.riderId;
    const nextRiderId = isTerminalOrderStatus(order.status)
      ? null
      : (order.assignedRiderId?.toLowerCase() ?? null);

    if (nextRiderId && nextRiderId !== prevRiderId) {
      if (client.riderChannel) {
        await this.releaseClientChannel(client, client.riderChannel);
        client.riderChannel = null;
      }
      this.registry.bindRider(client, nextRiderId);
      const rChan = buildRiderTrackingChannel(nextRiderId, this.redisKeyPrefix);
      client.riderChannel = rChan;
      await this.retainClientChannel(client, rChan);
    } else if (!nextRiderId && prevRiderId) {
      if (client.riderChannel) {
        await this.releaseClientChannel(client, client.riderChannel);
        client.riderChannel = null;
      }
      this.registry.unbindRider(client);
    }

    if (isClientClosed(client)) return;
    if (this.expireClientIfNeeded(client)) return;
    if (client.lastSnapshot && isTerminalOrderStatus(client.lastSnapshot.status)) return;
    if (order.version < client.lastAppliedVersion) return;

    // If order version advanced concurrently while snapshot carries an older GPS timestamp, preserve newer live GPS
    let effectiveSnapshot = snapshot;
    if (
      !isTerminalOrderStatus(snapshot.status) &&
      snapshot.rider?.location_status === 'LIVE' &&
      hasValidSnapLocMs &&
      client.lastRiderLocationMs !== null &&
      snapLocMs < client.lastRiderLocationMs &&
      client.lastSnapshot?.rider?.location_status === 'LIVE'
    ) {
      effectiveSnapshot = {
        ...snapshot,
        rider: client.lastSnapshot.rider,
        eta: client.lastSnapshot.eta,
      };
    }

    // Do not emit OFFLINE if a newer LIVE GPS update was already applied
    if (
      effectiveSnapshot.rider?.location_status === 'OFFLINE' &&
      hasValidSnapLocMs &&
      client.lastRiderLocationMs !== null &&
      snapLocMs < client.lastRiderLocationMs &&
      client.lastEmittedRiderOnline === true
    ) {
      return;
    }

    const currentPrev = client.lastSnapshot;
    const newlyAssigned =
      currentPrev !== null &&
      currentPrev.rider === null &&
      effectiveSnapshot.rider !== null &&
      !isTerminalOrderStatus(effectiveSnapshot.status);
    const statusChanged =
      currentPrev === null ||
      currentPrev.status !== effectiveSnapshot.status ||
      currentPrev.payment_status !== effectiveSnapshot.payment_status;
    const locationChanged =
      (currentPrev?.rider?.last_seen_at ?? null) !==
        (effectiveSnapshot.rider?.last_seen_at ?? null) ||
      (currentPrev?.rider?.location_status ?? null) !==
        (effectiveSnapshot.rider?.location_status ?? null) ||
      (currentPrev?.rider?.online ?? null) !== (effectiveSnapshot.rider?.online ?? null);

    if (
      !newlyAssigned &&
      !statusChanged &&
      !locationChanged &&
      currentPrev.version >= effectiveSnapshot.version
    ) {
      return; // Deduplicate identical snapshot
    }

    client.lastAppliedVersion = order.version;
    client.lastSnapshot = effectiveSnapshot;
    client.lastEmittedStatus = effectiveSnapshot.status;
    client.lastEmittedRiderOnline =
      effectiveSnapshot.rider?.location_status === 'LOCATION_UNAVAILABLE'
        ? client.lastEmittedRiderOnline
        : (effectiveSnapshot.rider?.online ?? null);
    if (effectiveSnapshot.rider?.last_seen_at) {
      const ms = Date.parse(effectiveSnapshot.rider.last_seen_at);
      if (Number.isFinite(ms) && ms > (client.lastRiderLocationMs ?? -Infinity)) {
        client.lastRiderLocationMs = ms;
      }
    }

    if (newlyAssigned) {
      this.emitClientEvent(client, 'assigned', effectiveSnapshot, false);
    }
    if (statusChanged) {
      this.emitClientEvent(client, 'status', effectiveSnapshot, false);
    } else if (locationChanged && effectiveSnapshot.rider) {
      if (effectiveSnapshot.rider.location_status === 'OFFLINE') {
        this.emitClientEvent(client, 'offline', effectiveSnapshot, false);
      } else if (effectiveSnapshot.rider.location_status === 'LIVE') {
        this.emitClientEvent(client, 'location', effectiveSnapshot, true);
      }
    }
    if (!isTerminalOrderStatus(effectiveSnapshot.status)) {
      this.emitClientEvent(client, 'eta', effectiveSnapshot, true);
    }

    if (isTerminalOrderStatus(effectiveSnapshot.status)) {
      this.registry.closeAfterFlush(client);
    }
  }

  public async resyncAllActiveOrders(): Promise<void> {
    if (this.resyncInFlight) return;
    this.resyncInFlight = true;
    try {
      const uniqueOrderIds = Array.from(
        new Set(
          this.registry
            .getAllClients()
            .filter((c) => !c.closed && c.initialized)
            .map((c) => c.orderId),
        ),
      );
      if (uniqueOrderIds.length === 0) return;

      const ordersMap = await this.repository.getOrdersForTrackingBatch(uniqueOrderIds);
      for (const [orderId, order] of ordersMap.entries()) {
        const clients = this.registry.getClientsByOrder(orderId);
        if (clients.length === 0) continue;
        const anySeenLive = clients.some((c) => c.lastEmittedRiderOnline === true);
        const snapshot = await this.buildSnapshot(order, anySeenLive);
        for (const client of clients) {
          await this.applyOrderSnapshotToClient(client, order, snapshot);
        }
      }
    } finally {
      this.resyncInFlight = false;
    }
  }

  private async handleSweep(clients: ReadonlyArray<TrackingStreamClient>): Promise<void> {
    const nowMs = Date.now();
    this.sweepTickCount += 1;

    // 1. Check JWT expiry across active streams
    for (const client of clients) {
      if (isClientClosed(client)) continue;
      this.expireClientIfNeeded(client, nowMs);
    }

    // 2. Check assigned rider staleness (60s offline detection without needing a new ping)
    const uniqueRiderIds = new Set<string>();
    for (const client of clients) {
      if (
        !isClientClosed(client) &&
        client.initialized &&
        client.riderId &&
        !isTerminalOrderStatus(client.lastEmittedStatus ?? 'PLACED')
      ) {
        uniqueRiderIds.add(client.riderId);
      }
    }

    for (const riderId of uniqueRiderIds) {
      try {
        const latest = await this.riderLocationRepo.getLatestLocation(riderId);
        if (!latest.online) {
          const riderClients = this.registry
            .getClientsByRider(riderId)
            .filter(
              (c) =>
                !isClientClosed(c) &&
                c.initialized &&
                c.lastEmittedRiderOnline !== false &&
                c.lastSnapshot &&
                !isTerminalOrderStatus(c.lastSnapshot.status),
            );
          if (riderClients.length === 0) continue;

          const uniqueOrderIds = Array.from(new Set(riderClients.map((c) => c.orderId)));
          const ordersMap = await this.repository.getOrdersForTrackingBatch(uniqueOrderIds);
          for (const client of riderClients) {
            const order = ordersMap.get(client.orderId);
            if (!order) continue;
            const snapshot = await this.buildSnapshot(
              order,
              client.lastEmittedRiderOnline === true,
            );
            await this.applyOrderSnapshotToClient(client, order, snapshot);
          }
        }
      } catch {
        // Redis failure: do NOT falsely emit offline
      }
    }

    // 3. Periodic batched DB resync every 3rd sweep (~15s) to recover any missed Pub/Sub events
    if (this.sweepTickCount % 3 === 0) {
      await this.resyncAllActiveOrders();
    }
  }
}

export const trackingService = new TrackingService();
