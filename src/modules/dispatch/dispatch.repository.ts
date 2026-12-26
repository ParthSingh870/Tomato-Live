import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import type { OrderStatus } from '../../generated/prisma/enums.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import { extractPgError } from '../../shared/database/pg-errors.js';
import { withPgContentionRetry } from './dispatch.policy.js';

export type PrepareOrderResult =
  | { kind: 'NOT_FOUND' }
  | { kind: 'NOT_DISPATCHABLE'; status: OrderStatus }
  | { kind: 'ALREADY_ASSIGNED'; offerId: string; riderId: string }
  | { kind: 'ACTIVE_OFFER_EXISTS'; offerId: string; riderId: string; expiresAt: Date }
  | { kind: 'SCHEDULED_IN_FUTURE'; nextDispatchAt: Date; dispatchRound: number; version: number }
  | {
      kind: 'READY_FOR_SELECTION';
      orderId: string;
      pickupLat: number;
      pickupLng: number;
      dispatchRound: number;
      version: number;
      nextDispatchAt: Date | null;
      expiredOfferId: string | null;
      expiredRiderId: string | null;
      attemptedRiders: Array<{ riderId: string; lastOfferedAt: Date }>;
      attemptedRiderIds: string[];
      lastAttemptedRiderId: string | null;
    };

export type ReserveOfferResult =
  | {
      kind: 'OFFER_CREATED';
      offerId: string;
      riderId: string;
      dispatchRound: number;
      candidateRank: number;
      distanceM: number;
      expiresAt: Date;
      offeredAt: Date;
    }
  | { kind: 'RIDER_FULL' }
  | { kind: 'ALREADY_CLAIMED' }
  | { kind: 'STALE_WORK' }
  | { kind: 'NOT_DISPATCHABLE' };

export type DispatchRetryReason = 'NO_ELIGIBLE_RIDER' | 'LOCATION_UNAVAILABLE' | 'RIDER_CONTENTION';

export type ScheduleRetryResult =
  | { kind: 'RETRY_SCHEDULED'; nextDispatchAt: Date; eventRecorded: boolean }
  | { kind: 'STALE_OR_CLAIMED' };

export interface DispatchRepositoryFaultHooks {
  onBeforeOfferExpireEvent?: () => Promise<void>;
  onBeforeOfferCreateEvent?: () => Promise<void>;
}

export interface DispatchRepositoryOptions {
  prisma?: PrismaClient;
  faultHooks?: DispatchRepositoryFaultHooks;
}

export class DispatchRepository {
  private readonly prismaOverride?: PrismaClient | undefined;
  private readonly faultHooks?: DispatchRepositoryFaultHooks | undefined;

  constructor(options: DispatchRepositoryOptions = {}) {
    this.prismaOverride = options.prisma;
    this.faultHooks = options.faultHooks;
  }

  private getPrisma(): PrismaClient {
    return this.prismaOverride ?? getPrismaClient();
  }

  /**
   * Transaction T1: Lock Order -> DispatchOffer -> Rider (if expiring),
   * expire any overdue PENDING offer, recover orphan READY orders, and return
   * a clean snapshot before releasing all locks.
   */
  public async prepareOrderForDispatch(orderIdInput: string): Promise<PrepareOrderResult> {
    const orderId = orderIdInput.toLowerCase();
    const prisma = this.getPrisma();

    return withPgContentionRetry(() =>
      prisma.$transaction(async (tx) => {
        const lockedOrders = await tx.$queryRaw<
          Array<{
            id: string;
            status: OrderStatus;
            pickup_lat: number;
            pickup_lng: number;
            dispatch_round: number;
            next_dispatch_at: Date | null;
            version: number;
          }>
        >(Prisma.sql`
          SELECT id, status, pickup_lat, pickup_lng, dispatch_round, next_dispatch_at, version
          FROM orders
          WHERE id = ${orderId}::uuid
          FOR UPDATE
        `);

        const order = lockedOrders[0];
        if (!order) {
          return { kind: 'NOT_FOUND' };
        }

        if (order.status !== 'READY') {
          return { kind: 'NOT_DISPATCHABLE', status: order.status };
        }

        const activeClaims = await tx.$queryRaw<
          Array<{
            id: string;
            rider_id: string;
            status: string;
            expires_at: Date;
          }>
        >(Prisma.sql`
          SELECT id, rider_id, status, expires_at
          FROM dispatch_offers
          WHERE order_id = ${orderId}::uuid
            AND holds_slot IS TRUE
          FOR UPDATE
        `);
        const activeClaim = activeClaims[0] ?? null;

        const [clockRow] = await tx.$queryRaw<Array<{ now_ts: Date }>>(
          Prisma.sql`SELECT clock_timestamp() AS now_ts`,
        );
        const nowTs = clockRow?.now_ts ?? new Date();

        let dispatchRound = order.dispatch_round;
        let version = order.version;
        let nextDispatchAt = order.next_dispatch_at;
        let expiredOfferId: string | null = null;
        let expiredRiderId: string | null = null;

        if (activeClaim) {
          if (activeClaim.status === 'ACCEPTED') {
            return {
              kind: 'ALREADY_ASSIGNED',
              offerId: activeClaim.id.toLowerCase(),
              riderId: activeClaim.rider_id.toLowerCase(),
            };
          }

          if (activeClaim.expires_at > nowTs) {
            return {
              kind: 'ACTIVE_OFFER_EXISTS',
              offerId: activeClaim.id.toLowerCase(),
              riderId: activeClaim.rider_id.toLowerCase(),
              expiresAt: activeClaim.expires_at,
            };
          }

          // Expired PENDING offer: lock Rider FOR UPDATE (Global lock order: Order -> DispatchOffer -> Rider)
          await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT id
            FROM riders
            WHERE id = ${activeClaim.rider_id}::uuid
            FOR UPDATE
          `);

          const expiredRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE dispatch_offers
            SET status = 'EXPIRED'
            WHERE id = ${activeClaim.id}::uuid
              AND status = 'PENDING'
            RETURNING id
          `);

          if (expiredRows.length === 1) {
            expiredOfferId = activeClaim.id.toLowerCase();
            expiredRiderId = activeClaim.rider_id.toLowerCase();

            const updatedOrderRows = await tx.$queryRaw<
              Array<{
                dispatch_round: number;
                version: number;
                next_dispatch_at: Date | null;
              }>
            >(Prisma.sql`
              UPDATE orders
              SET dispatch_round = dispatch_round + 1,
                  next_dispatch_at = clock_timestamp()
              WHERE id = ${orderId}::uuid
                AND status = 'READY'
              RETURNING dispatch_round, version, next_dispatch_at
            `);
            const updatedOrder = updatedOrderRows[0];
            if (!updatedOrder) {
              return { kind: 'NOT_DISPATCHABLE', status: order.status };
            }
            dispatchRound = updatedOrder.dispatch_round;
            version = updatedOrder.version;
            nextDispatchAt = updatedOrder.next_dispatch_at;

            if (this.faultHooks?.onBeforeOfferExpireEvent) {
              await this.faultHooks.onBeforeOfferExpireEvent();
            }

            await tx.orderEvent.create({
              data: {
                orderId,
                type: 'OFFER_EXPIRED',
                toStatus: 'READY',
                data: {
                  offer_id: expiredOfferId,
                  rider_id: expiredRiderId,
                  dispatch_round: dispatchRound,
                },
              },
            });
          }
        } else if (nextDispatchAt !== null && nextDispatchAt > nowTs) {
          return {
            kind: 'SCHEDULED_IN_FUTURE',
            nextDispatchAt,
            dispatchRound,
            version,
          };
        }

        // Load previously attempted riders (EXPIRED or REJECTED) ordered most-recent-first
        const attemptRows = await tx.$queryRaw<
          Array<{ rider_id: string; last_offered_at: Date }>
        >(Prisma.sql`
          SELECT rider_id, MAX(offered_at) AS last_offered_at
          FROM dispatch_offers
          WHERE order_id = ${orderId}::uuid
            AND status IN ('EXPIRED', 'REJECTED')
          GROUP BY rider_id
          ORDER BY MAX(offered_at) DESC
        `);

        const attemptedRiders = attemptRows.map((r) => ({
          riderId: r.rider_id.toLowerCase(),
          lastOfferedAt: r.last_offered_at,
        }));
        const attemptedRiderIds = attemptedRiders.map((r) => r.riderId);
        const lastAttemptedRiderId = attemptedRiderIds[0] ?? null;

        return {
          kind: 'READY_FOR_SELECTION',
          orderId,
          pickupLat: order.pickup_lat,
          pickupLng: order.pickup_lng,
          dispatchRound,
          version,
          nextDispatchAt,
          expiredOfferId,
          expiredRiderId,
          attemptedRiders,
          attemptedRiderIds,
          lastAttemptedRiderId,
        };
      }),
    );
  }

  /**
   * Transaction T2: Lock Order -> Active Claim check -> Single Rider FOR UPDATE,
   * verify stale round/version guards and capacity, insert PENDING DispatchOffer,
   * clear next_dispatch_at, and write OFFER_CREATED OrderEvent atomically.
   */
  public async reserveOfferForCandidate(input: {
    orderId: string;
    riderId: string;
    expectedDispatchRound: number;
    expectedVersion: number;
    candidateRank: number;
    distanceMeters: number;
    ttlMs: number;
  }): Promise<ReserveOfferResult> {
    const orderId = input.orderId.toLowerCase();
    const riderId = input.riderId.toLowerCase();
    const distanceM = Math.max(0, Math.round(input.distanceMeters));
    const prisma = this.getPrisma();

    return withPgContentionRetry(async () => {
      try {
        return await prisma.$transaction(async (tx) => {
          const lockedOrders = await tx.$queryRaw<
            Array<{
              id: string;
              status: OrderStatus;
              dispatch_round: number;
              version: number;
            }>
          >(Prisma.sql`
            SELECT id, status, dispatch_round, version
            FROM orders
            WHERE id = ${orderId}::uuid
            FOR UPDATE
          `);

          const order = lockedOrders[0];
          if (!order || order.status !== 'READY') {
            return { kind: 'NOT_DISPATCHABLE' };
          }

          if (
            order.dispatch_round !== input.expectedDispatchRound ||
            order.version !== input.expectedVersion
          ) {
            return { kind: 'STALE_WORK' };
          }

          const activeClaims = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT id
            FROM dispatch_offers
            WHERE order_id = ${orderId}::uuid
              AND holds_slot IS TRUE
            FOR UPDATE
          `);
          if (activeClaims.length > 0) {
            return { kind: 'ALREADY_CLAIMED' };
          }

          const lockedRiders = await tx.$queryRaw<
            Array<{
              id: string;
              capacity: number;
              reserved: number;
              active_load: number;
            }>
          >(Prisma.sql`
            SELECT id, capacity, reserved, active_load
            FROM riders
            WHERE id = ${riderId}::uuid
            FOR UPDATE
          `);

          const rider = lockedRiders[0];
          if (!rider || rider.reserved + rider.active_load >= rider.capacity) {
            return { kind: 'RIDER_FULL' };
          }

          const insertedOffers = await tx.$queryRaw<
            Array<{
              id: string;
              expires_at: Date;
              offered_at: Date;
            }>
          >(Prisma.sql`
            INSERT INTO dispatch_offers (
              order_id,
              rider_id,
              dispatch_round,
              candidate_rank,
              distance_m,
              ttl_ms
            )
            VALUES (
              ${orderId}::uuid,
              ${riderId}::uuid,
              ${input.expectedDispatchRound},
              ${input.candidateRank},
              ${distanceM},
              ${input.ttlMs}
            )
            RETURNING id, expires_at, offered_at
          `);

          const insertedOffer = insertedOffers[0];
          if (!insertedOffer) {
            throw new Error('Failed to retrieve inserted dispatch_offer');
          }

          await tx.$executeRaw(Prisma.sql`
            UPDATE orders
            SET next_dispatch_at = NULL
            WHERE id = ${orderId}::uuid
          `);

          if (this.faultHooks?.onBeforeOfferCreateEvent) {
            await this.faultHooks.onBeforeOfferCreateEvent();
          }

          const offerId = insertedOffer.id.toLowerCase();

          await tx.orderEvent.create({
            data: {
              orderId,
              type: 'OFFER_CREATED',
              toStatus: 'READY',
              data: {
                offer_id: offerId,
                rider_id: riderId,
                dispatch_round: input.expectedDispatchRound,
                candidate_rank: input.candidateRank,
                distance_m: distanceM,
                expires_at: insertedOffer.expires_at.toISOString(),
              },
            },
          });

          return {
            kind: 'OFFER_CREATED',
            offerId,
            riderId,
            dispatchRound: input.expectedDispatchRound,
            candidateRank: input.candidateRank,
            distanceM,
            expiresAt: insertedOffer.expires_at,
            offeredAt: insertedOffer.offered_at,
          };
        });
      } catch (err) {
        const pg = extractPgError(err);
        if (
          pg.sqlState === '23505' &&
          pg.constraint === 'dispatch_offers_one_active_claim_per_order'
        ) {
          return { kind: 'ALREADY_CLAIMED' };
        }
        if (pg.sqlState === '23514' && pg.constraint === 'riders_capacity_not_exceeded') {
          return { kind: 'RIDER_FULL' };
        }
        if (pg.sqlState === 'TL003') {
          return { kind: 'NOT_DISPATCHABLE' };
        }
        throw err;
      }
    });
  }

  /**
   * Transaction T3: Persist future next_dispatch_at using authoritative PostgreSQL time,
   * guarded by READY status, expected dispatch_round, expected version, and absence of active claim.
   */
  public async scheduleDispatchRetry(input: {
    orderId: string;
    expectedDispatchRound: number;
    expectedVersion: number;
    delayMs: number;
    reason: DispatchRetryReason;
    searchTruncated: boolean;
  }): Promise<ScheduleRetryResult> {
    const orderId = input.orderId.toLowerCase();
    const delaySeconds = Math.max(0.05, input.delayMs / 1000);
    const prisma = this.getPrisma();

    return withPgContentionRetry(() =>
      prisma.$transaction(async (tx) => {
        const lockedOrders = await tx.$queryRaw<
          Array<{
            id: string;
            status: OrderStatus;
            dispatch_round: number;
            version: number;
          }>
        >(Prisma.sql`
          SELECT id, status, dispatch_round, version
          FROM orders
          WHERE id = ${orderId}::uuid
          FOR UPDATE
        `);

        const order = lockedOrders[0];
        if (
          !order ||
          order.status !== 'READY' ||
          order.dispatch_round !== input.expectedDispatchRound ||
          order.version !== input.expectedVersion
        ) {
          return { kind: 'STALE_OR_CLAIMED' };
        }

        const activeClaims = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id
          FROM dispatch_offers
          WHERE order_id = ${orderId}::uuid
            AND holds_slot IS TRUE
          FOR UPDATE
        `);
        if (activeClaims.length > 0) {
          return { kind: 'STALE_OR_CLAIMED' };
        }

        const updated = await tx.$queryRaw<Array<{ next_dispatch_at: Date }>>(Prisma.sql`
          UPDATE orders
          SET next_dispatch_at = clock_timestamp() + make_interval(secs => ${delaySeconds})
          WHERE id = ${orderId}::uuid
          RETURNING next_dispatch_at
        `);

        const row = updated[0];
        if (!row) {
          return { kind: 'STALE_OR_CLAIMED' };
        }

        const latestDispatchEvents = await tx.$queryRaw<
          Array<{ id: number; type: string; data: unknown }>
        >(Prisma.sql`
          SELECT id, type, data
          FROM order_events
          WHERE order_id = ${orderId}::uuid
            AND type IN ('DISPATCH_WAITING', 'OFFER_CREATED', 'OFFER_EXPIRED')
          ORDER BY id DESC
          LIMIT 1
        `);

        const latest = latestDispatchEvents[0];
        const latestData =
          latest && latest.data && typeof latest.data === 'object' && !Array.isArray(latest.data)
            ? (latest.data as Record<string, unknown>)
            : null;
        const isIdenticalWaiting =
          latest?.type === 'DISPATCH_WAITING' &&
          latestData !== null &&
          latestData['reason'] === input.reason &&
          latestData['search_truncated'] === input.searchTruncated;

        let eventRecorded = false;
        if (!isIdenticalWaiting) {
          await tx.orderEvent.create({
            data: {
              orderId,
              type: 'DISPATCH_WAITING',
              data: {
                reason: input.reason,
                search_truncated: input.searchTruncated,
              },
            },
          });
          eventRecorded = true;
        }

        return {
          kind: 'RETRY_SCHEDULED',
          nextDispatchAt: row.next_dispatch_at,
          eventRecorded,
        };
      }),
    );
  }
}

export const dispatchRepository = new DispatchRepository();
