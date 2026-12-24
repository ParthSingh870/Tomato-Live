import type { OrderStatus, PaymentStatus, PrismaClient } from '../../generated/prisma/client.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';

export interface AuthoritativeTrackingOrder {
  id: string;
  customerId: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  avgPrepMinutes: number;
  acceptedAt: Date | null;
  deliveredAt: Date | null;
  version: number;
  assignedRiderId: string | null;
}

const ORDER_TRACKING_SELECT = {
  id: true,
  customerId: true,
  status: true,
  paymentStatus: true,
  pickupLat: true,
  pickupLng: true,
  dropLat: true,
  dropLng: true,
  acceptedAt: true,
  deliveredAt: true,
  version: true,
  restaurant: {
    select: {
      avgPrepMinutes: true,
    },
  },
  offers: {
    where: {
      status: 'ACCEPTED' as const,
    },
    orderBy: { acceptedAt: 'desc' as const },
    take: 1,
    select: {
      riderId: true,
    },
  },
};

function mapTrackingRow(order: {
  id: string;
  customerId: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  acceptedAt: Date | null;
  deliveredAt: Date | null;
  version: number;
  restaurant: { avgPrepMinutes: number };
  offers: Array<{ riderId: string }>;
}): AuthoritativeTrackingOrder {
  const isTerminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
  return {
    id: order.id,
    customerId: order.customerId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    pickupLat: order.pickupLat,
    pickupLng: order.pickupLng,
    dropLat: order.dropLat,
    dropLng: order.dropLng,
    avgPrepMinutes: order.restaurant.avgPrepMinutes,
    acceptedAt: order.acceptedAt,
    deliveredAt: order.deliveredAt,
    version: order.version,
    // Terminal orders never expose live rider assignment/tracking
    assignedRiderId: isTerminal ? null : (order.offers[0]?.riderId ?? null),
  };
}

export class TrackingRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient = getPrismaClient()) {
    this.prisma = prisma;
  }

  public async getOrderForTracking(orderId: string): Promise<AuthoritativeTrackingOrder | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: ORDER_TRACKING_SELECT,
    });
    return order ? mapTrackingRow(order) : null;
  }

  public async getOrdersForTrackingBatch(
    orderIds: ReadonlyArray<string>,
  ): Promise<Map<string, AuthoritativeTrackingOrder>> {
    const result = new Map<string, AuthoritativeTrackingOrder>();
    if (orderIds.length === 0) return result;
    const rows = await this.prisma.order.findMany({
      where: { id: { in: [...orderIds] } },
      select: ORDER_TRACKING_SELECT,
    });
    for (const row of rows) {
      result.set(row.id.toLowerCase(), mapTrackingRow(row));
    }
    return result;
  }
}

export const trackingRepository = new TrackingRepository();
