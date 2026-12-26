import {
  Prisma,
  type OrderStatus,
  type PaymentStatus,
  type PrismaClient,
  type RefundStatus,
} from '../../generated/prisma/client.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import type {
  DispatchWaitEvidence,
  DispatchWaitReason,
  SupportLogCreateInput,
  SupportOrderFacts,
} from './support.types.js';

const ORDER_FACTS_SELECT = {
  id: true,
  customerId: true,
  status: true,
  paymentStatus: true,
  refundStatus: true,
  version: true,
  pickupLat: true,
  pickupLng: true,
  dropLat: true,
  dropLng: true,
  createdAt: true,
  paidAt: true,
  acceptedAt: true,
  readyAt: true,
  pickedUpAt: true,
  deliveredAt: true,
  cancelledAt: true,
  dispatchRound: true,
  nextDispatchAt: true,
  restaurant: {
    select: {
      avgPrepMinutes: true,
    },
  },
  offers: {
    select: {
      id: true,
      status: true,
      riderId: true,
      offeredAt: true,
      expiresAt: true,
      acceptedAt: true,
    },
    orderBy: [{ offeredAt: 'desc' as const }, { id: 'desc' as const }],
  },
  events: {
    where: {
      type: { not: 'DISPATCH_WAITING' },
    },
    select: {
      id: true,
      type: true,
      fromStatus: true,
      toStatus: true,
      data: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    take: 12,
  },
};

type SelectedOrderRow = {
  id: string;
  customerId: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  refundStatus: RefundStatus;
  version: number;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  createdAt: Date;
  paidAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  dispatchRound: number;
  nextDispatchAt: Date | null;
  restaurant: { avgPrepMinutes: number };
  offers: Array<{
    id: string;
    status: string;
    riderId: string;
    offeredAt: Date;
    expiresAt: Date;
    acceptedAt: Date | null;
  }>;
  events: Array<{
    id: number;
    type: string;
    fromStatus: OrderStatus | null;
    toStatus: OrderStatus | null;
    data: unknown;
    createdAt: Date;
  }>;
};

const VALID_WAIT_REASONS = new Set<DispatchWaitReason>([
  'NO_ELIGIBLE_RIDER',
  'LOCATION_UNAVAILABLE',
  'RIDER_CONTENTION',
]);

function parseDispatchWaitEvent(data: unknown, observedAt: Date): DispatchWaitEvidence | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const obj = data as Record<string, unknown>;
  const reason = obj['reason'];
  const searchTruncated = obj['search_truncated'];
  if (
    typeof reason !== 'string' ||
    !VALID_WAIT_REASONS.has(reason as DispatchWaitReason) ||
    typeof searchTruncated !== 'boolean'
  ) {
    return null;
  }
  return {
    reason: reason as DispatchWaitReason,
    searchTruncated,
    observedAt,
  };
}

function extractDispatchWaitFromEvent(
  ev: { type: string; data: unknown; createdAt: Date } | null | undefined,
): DispatchWaitEvidence | null {
  if (!ev || ev.type !== 'DISPATCH_WAITING') {
    return null;
  }
  return parseDispatchWaitEvent(ev.data, ev.createdAt);
}

function mapOrderRowToFacts(
  order: SelectedOrderRow,
  latestDispatchEv?: { type: string; data: unknown; createdAt: Date } | null,
): SupportOrderFacts {
  const isTerminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
  let pendingOffers = 0;
  let expiredOffers = 0;
  let acceptedOffers = 0;
  let acceptedRiderId: string | null = null;
  let acceptedOfferId: string | null = null;
  let assignedAt: Date | null = null;
  let latestPendingOffer: { id: string; offeredAt: Date; expiresAt: Date } | null = null;
  let latestExpiredOfferAt: Date | null = null;

  for (const offer of order.offers) {
    if (offer.status === 'PENDING') {
      pendingOffers += 1;
      if (!latestPendingOffer) {
        latestPendingOffer = {
          id: offer.id,
          offeredAt: offer.offeredAt,
          expiresAt: offer.expiresAt,
        };
      }
    } else if (offer.status === 'EXPIRED') {
      expiredOffers += 1;
      if (!latestExpiredOfferAt) {
        latestExpiredOfferAt = offer.offeredAt;
      }
    } else if (offer.status === 'ACCEPTED') {
      acceptedOffers += 1;
      if (!acceptedRiderId) {
        acceptedRiderId = offer.riderId;
        acceptedOfferId = offer.id;
        assignedAt = offer.acceptedAt;
      }
    }
  }

  const latestDispatchWait = extractDispatchWaitFromEvent(latestDispatchEv);

  // Events were fetched newest-first (createdAt desc, id desc) excluding DISPATCH_WAITING; reverse to chronological order
  const timeline = [...order.events].reverse().map((e) => ({
    event_type: e.type,
    from_status: e.fromStatus,
    to_status: e.toStatus,
    occurred_at: e.createdAt.toISOString(),
  }));

  return {
    orderId: order.id,
    customerId: order.customerId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    refundStatus: order.refundStatus,
    version: order.version,
    pickupLat: order.pickupLat,
    pickupLng: order.pickupLng,
    dropLat: order.dropLat,
    dropLng: order.dropLng,
    avgPrepMinutes: order.restaurant.avgPrepMinutes,
    createdAt: order.createdAt,
    paidAt: order.paidAt,
    acceptedAt: order.acceptedAt,
    readyAt: order.readyAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    dispatchRound: order.dispatchRound,
    nextDispatchAt: order.nextDispatchAt,
    latestDispatchWait,
    assignedRiderId: isTerminal ? null : acceptedRiderId,
    acceptedOfferId: isTerminal ? null : acceptedOfferId,
    assignedAt: isTerminal ? null : assignedAt,
    latestPendingOffer: isTerminal ? null : latestPendingOffer,
    latestExpiredOfferAt,
    offerSummary: {
      totalOffers: order.offers.length,
      pendingOffers,
      expiredOffers,
      acceptedOffers,
    },
    timeline,
  };
}

export function buildSupportOrderFingerprint(order: SupportOrderFacts): string {
  return [
    order.status,
    order.paymentStatus,
    order.refundStatus,
    order.assignedRiderId ?? 'none',
    order.acceptedOfferId ?? 'none',
    String(order.offerSummary.pendingOffers),
    String(order.offerSummary.expiredOffers),
    String(order.offerSummary.totalOffers),
    order.latestPendingOffer?.id ?? 'none',
    order.latestDispatchWait
      ? `${order.latestDispatchWait.reason}:${String(order.latestDispatchWait.searchTruncated)}`
      : 'none',
  ].join('|');
}

export class SupportRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient = getPrismaClient()) {
    this.prisma = prisma;
  }

  public async getOrderFacts(orderId: string): Promise<SupportOrderFacts | null> {
    const [order, latestDispatchEv] = await Promise.all([
      this.prisma.order.findUnique({
        where: { id: orderId },
        select: ORDER_FACTS_SELECT,
      }),
      this.prisma.orderEvent.findFirst({
        where: {
          orderId,
          type: { in: ['DISPATCH_WAITING', 'OFFER_CREATED', 'OFFER_EXPIRED'] },
        },
        orderBy: [{ id: 'desc' }],
        select: { type: true, data: true, createdAt: true },
      }),
    ]);
    return order ? mapOrderRowToFacts(order, latestDispatchEv) : null;
  }

  public async listActiveOrdersPage(input: {
    page: number;
    pageSize: number;
  }): Promise<{ orders: SupportOrderFacts[]; hasMore: boolean }> {
    const skip = (input.page - 1) * input.pageSize;
    const rows = await this.prisma.order.findMany({
      where: {
        status: { in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip,
      take: input.pageSize + 1,
      select: ORDER_FACTS_SELECT,
    });

    const hasMore = rows.length > input.pageSize;
    const pageRows = hasMore ? rows.slice(0, input.pageSize) : rows;
    const orderIds = pageRows.map((r) => r.id);
    const latestByOrder = new Map<string, { type: string; data: unknown; createdAt: Date }>();

    if (orderIds.length > 0) {
      const latestRows = await this.prisma.$queryRaw<
        Array<{ order_id: string; type: string; data: unknown; created_at: Date }>
      >(Prisma.sql`
        SELECT DISTINCT ON (order_id) order_id, type, data, created_at
        FROM order_events
        WHERE order_id = ANY(${orderIds}::uuid[])
          AND type IN ('DISPATCH_WAITING', 'OFFER_CREATED', 'OFFER_EXPIRED')
        ORDER BY order_id, id DESC
      `);
      for (const lr of latestRows) {
        latestByOrder.set(lr.order_id, {
          type: lr.type,
          data: lr.data,
          createdAt: lr.created_at,
        });
      }
    }

    return {
      orders: pageRows.map((r) => mapOrderRowToFacts(r, latestByOrder.get(r.id) ?? null)),
      hasMore,
    };
  }

  public async createSupportLog(input: SupportLogCreateInput): Promise<void> {
    await this.prisma.supportLog.create({
      data: {
        orderId: input.orderId,
        userId: input.userId,
        intent: input.intent.slice(0, 32),
        question: input.question.slice(0, 1000),
        answer: input.answer,
        source: input.source,
        model: input.model ? input.model.slice(0, 100) : null,
        toolsCalled: input.toolsCalled as unknown as Prisma.InputJsonValue,
        latencyMs: Math.max(0, Math.round(input.latencyMs)),
      },
    });
  }
}

export const supportRepository = new SupportRepository();
