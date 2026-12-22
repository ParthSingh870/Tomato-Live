import type {
  OrderStatus,
  PaymentStatus,
  RefundStatus,
  Role,
} from '../../generated/prisma/enums.js';
import { paiseToRupees } from '../../shared/money/money.js';
import type { OrderResponse } from './order.schemas.js';

export interface OrderHydratedRecord {
  id: string;
  customerId: string;
  restaurantId: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  refundStatus: RefundStatus;
  totalPaise: number;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  cancelReason: string | null;
  cancelledByRole: Role | null;
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  items: Array<{
    menuItemId: string | null;
    name: string;
    unitPricePaise: number;
    quantity: number;
  }>;
  assignedRiderId: string | null;
}

export function mapOrderToResponse(order: OrderHydratedRecord): OrderResponse {
  return {
    id: order.id,
    status: order.status,
    total: paiseToRupees(order.totalPaise),
    restaurant_id: order.restaurantId,
    customer_id: order.customerId,
    payment_status: order.paymentStatus,
    refund_status: order.refundStatus,
    pickup_location: {
      lat: order.pickupLat,
      lng: order.pickupLng,
    },
    delivery_location: {
      lat: order.dropLat,
      lng: order.dropLng,
    },
    items: order.items.map((item) => ({
      menu_item_id: item.menuItemId,
      name: item.name,
      unit_price: paiseToRupees(item.unitPricePaise),
      quantity: item.quantity,
    })),
    rider_id: order.assignedRiderId,
    cancel_reason: order.cancelReason,
    cancelled_by_role: order.cancelledByRole,
    created_at: order.createdAt.toISOString(),
    accepted_at: order.acceptedAt ? order.acceptedAt.toISOString() : null,
    ready_at: order.readyAt ? order.readyAt.toISOString() : null,
    picked_up_at: order.pickedUpAt ? order.pickedUpAt.toISOString() : null,
    delivered_at: order.deliveredAt ? order.deliveredAt.toISOString() : null,
    cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
  };
}
