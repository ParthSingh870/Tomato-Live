import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import type { OrderStatus } from '../../generated/prisma/enums.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import { mapDatabaseError } from '../../shared/database/pg-errors.js';
import { AppError } from '../../shared/errors/app-error.js';
import { withPgContentionRetry } from '../dispatch/dispatch.policy.js';
import type {
  AcceptOfferResponse,
  RiderOfferFaultHooks,
  RiderPendingOfferItem,
} from './rider-offer.types.js';

const ACCEPT_RETRY_SQLSTATES = new Set(['40P01', '40001']);

export interface RiderOfferRepositoryOptions {
  prisma?: PrismaClient;
  faultHooks?: RiderOfferFaultHooks;
}

export class RiderOfferRepository {
  private readonly prismaOverride?: PrismaClient | undefined;
  private readonly faultHooks?: RiderOfferFaultHooks | undefined;

  constructor(options: RiderOfferRepositoryOptions = {}) {
    this.prismaOverride = options.prisma;
    this.faultHooks = options.faultHooks;
  }

  private getPrisma(): PrismaClient {
    return this.prismaOverride ?? getPrismaClient();
  }

  /**
   * Read-only authoritative PostgreSQL query for a rider's unexpired PENDING offers
   * attached to READY orders. Never mutates state or calls Redis.
   */
  public async listPendingOffersForRider(riderIdInput: string): Promise<RiderPendingOfferItem[]> {
    const riderId = riderIdInput.toLowerCase();
    const prisma = this.getPrisma();

    try {
      const rows = await prisma.$queryRaw<Array<{ offer_id: string; order_id: string }>>(Prisma.sql`
        SELECT d.id AS offer_id, d.order_id AS order_id
        FROM dispatch_offers d
        JOIN orders o ON o.id = d.order_id
        WHERE d.rider_id = ${riderId}::uuid
          AND d.status = 'PENDING'
          AND d.holds_slot IS TRUE
          AND d.expires_at > clock_timestamp()
          AND o.status = 'READY'
        ORDER BY d.expires_at ASC, d.offered_at ASC, d.id ASC
      `);

      return rows.map((r) => ({
        offer_id: r.offer_id.toLowerCase(),
        order_id: r.order_id.toLowerCase(),
      }));
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      const mapped = mapDatabaseError(err);
      if (mapped) {
        throw mapped;
      }
      throw err;
    }
  }

  /**
   * Atomically accept a PENDING offer under Global Lock Order:
   * Order -> DispatchOffer -> Rider.
   * Handles idempotent ACCEPTED/COMPLETED replays and strict clock_timestamp() deadlines.
   */
  public async acceptOfferForRider(input: {
    riderId: string;
    offerId: string;
  }): Promise<AcceptOfferResponse> {
    const riderId = input.riderId.toLowerCase();
    const offerId = input.offerId.toLowerCase();
    const prisma = this.getPrisma();

    // Step 1: Non-locking scoped lookup to resolve immutable order_id without disclosing other riders' offers
    let scoped: { id: string; order_id: string } | undefined;
    try {
      const scopedRows = await prisma.$queryRaw<Array<{ id: string; order_id: string }>>(Prisma.sql`
        SELECT id, order_id
        FROM dispatch_offers
        WHERE id = ${offerId}::uuid
          AND rider_id = ${riderId}::uuid
      `);
      scoped = scopedRows[0];
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      const mapped = mapDatabaseError(err);
      if (mapped) {
        throw mapped;
      }
      throw err;
    }
    if (!scoped) {
      throw new AppError({
        statusCode: 404,
        code: 'OFFER_NOT_FOUND',
        message: 'Dispatch offer not found',
      });
    }

    const orderId = scoped.order_id.toLowerCase();

    try {
      return await withPgContentionRetry(
        () =>
          prisma.$transaction(async (tx) => {
            // Bound lock wait inside acceptance transaction; 55P03 returns 503 immediately without retry amplification
            await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '2000ms'`);

            // Step 3: Lock Order FOR UPDATE first
            const lockedOrders = await tx.$queryRaw<
              Array<{ id: string; status: OrderStatus }>
            >(Prisma.sql`
            SELECT id, status
            FROM orders
            WHERE id = ${orderId}::uuid
            FOR UPDATE
          `);
            const order = lockedOrders[0];
            if (!order) {
              throw new AppError({
                statusCode: 404,
                code: 'OFFER_NOT_FOUND',
                message: 'Dispatch offer not found',
              });
            }

            // Step 4: Lock DispatchOffer FOR UPDATE and revalidate ownership + order link
            const lockedOffers = await tx.$queryRaw<
              Array<{
                id: string;
                order_id: string;
                rider_id: string;
                status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED' | 'COMPLETED';
                dispatch_round: number;
                holds_slot: boolean | null;
                accepted_at: Date | null;
              }>
            >(Prisma.sql`
            SELECT id, order_id, rider_id, status, dispatch_round, holds_slot, accepted_at
            FROM dispatch_offers
            WHERE id = ${offerId}::uuid
            FOR UPDATE
          `);
            const offer = lockedOffers[0];
            if (
              !offer ||
              offer.rider_id.toLowerCase() !== riderId ||
              offer.order_id.toLowerCase() !== orderId
            ) {
              throw new AppError({
                statusCode: 404,
                code: 'OFFER_NOT_FOUND',
                message: 'Dispatch offer not found',
              });
            }

            // Step 5: Idempotent & terminal state handling (before deadline checks for already-accepted)
            if (offer.status === 'ACCEPTED' || offer.status === 'COMPLETED') {
              if (!offer.accepted_at) {
                throw new AppError({
                  statusCode: 500,
                  code: 'INTERNAL_SERVER_ERROR',
                  message: 'Accepted dispatch offer is missing accepted_at timestamp',
                });
              }
              return {
                offer_id: offer.id.toLowerCase(),
                order_id: orderId,
                rider_id: riderId,
                status: offer.status,
                accepted_at: offer.accepted_at.toISOString(),
              };
            }

            if (offer.status === 'EXPIRED') {
              throw new AppError({
                statusCode: 409,
                code: 'OFFER_EXPIRED',
                message: 'Dispatch offer has expired',
              });
            }

            if (offer.status !== 'PENDING') {
              throw new AppError({
                statusCode: 409,
                code: 'OFFER_NOT_ACTIVE',
                message: 'Dispatch offer is no longer active',
              });
            }

            // Step 6: Lock Rider FOR UPDATE (Global lock order: Order -> DispatchOffer -> Rider)
            const lockedRiders = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT id
            FROM riders
            WHERE id = ${riderId}::uuid
            FOR UPDATE
          `);
            if (!lockedRiders[0]) {
              throw new AppError({
                statusCode: 404,
                code: 'RIDER_NOT_FOUND',
                message: 'Rider not found',
              });
            }

            // Step 7 & 8: Ensure order is READY and perform guarded clock_timestamp() UPDATE
            if (order.status !== 'READY') {
              throw new AppError({
                statusCode: 409,
                code: 'ORDER_NOT_DISPATCHABLE',
                message: 'Order is no longer ready for assignment',
              });
            }

            const updatedRows = await tx.$queryRaw<
              Array<{
                id: string;
                order_id: string;
                rider_id: string;
                status: 'ACCEPTED';
                accepted_at: Date;
              }>
            >(Prisma.sql`
            UPDATE dispatch_offers
            SET status = 'ACCEPTED'
            WHERE id = ${offerId}::uuid
              AND order_id = ${orderId}::uuid
              AND rider_id = ${riderId}::uuid
              AND status = 'PENDING'
              AND holds_slot IS TRUE
              AND expires_at > clock_timestamp()
            RETURNING id, order_id, rider_id, status, accepted_at
          `);

            const updated = updatedRows[0];
            if (!updated) {
              const deadlineCheck = await tx.$queryRaw<Array<{ is_expired: boolean }>>(Prisma.sql`
              SELECT (expires_at <= clock_timestamp()) AS is_expired
              FROM dispatch_offers
              WHERE id = ${offerId}::uuid
            `);
              if (deadlineCheck[0]?.is_expired) {
                throw new AppError({
                  statusCode: 409,
                  code: 'OFFER_EXPIRED',
                  message: 'Dispatch offer has expired',
                });
              }
              throw new AppError({
                statusCode: 409,
                code: 'OFFER_NOT_ACTIVE',
                message: 'Dispatch offer is no longer active',
              });
            }

            // Step 10: Write OFFER_ACCEPTED event atomically (trigger already moved reserved -> active_load)
            if (this.faultHooks?.onBeforeOfferAcceptEvent) {
              await this.faultHooks.onBeforeOfferAcceptEvent();
            }

            await tx.orderEvent.create({
              data: {
                orderId,
                type: 'OFFER_ACCEPTED',
                actorRole: 'RIDER',
                actorId: riderId,
                toStatus: 'READY',
                data: {
                  offer_id: offerId,
                  rider_id: riderId,
                  dispatch_round: offer.dispatch_round,
                },
              },
            });

            return {
              offer_id: updated.id.toLowerCase(),
              order_id: updated.order_id.toLowerCase(),
              rider_id: updated.rider_id.toLowerCase(),
              status: 'ACCEPTED',
              accepted_at: updated.accepted_at.toISOString(),
            };
          }),
        3,
        ACCEPT_RETRY_SQLSTATES,
      );
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      const mapped = mapDatabaseError(err);
      if (mapped) {
        throw mapped;
      }
      throw err;
    }
  }
}

export const riderOfferRepository = new RiderOfferRepository();
