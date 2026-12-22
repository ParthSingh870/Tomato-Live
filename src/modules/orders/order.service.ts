import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import { mapOrderToResponse, type OrderHydratedRecord } from './order.mapper.js';
import { OrderRepository, type OrderRepositoryOptions } from './order.repository.js';
import type { OrderResponse, UpdateOrderStatusInput } from './order.schemas.js';
import type { NormalizedCreateOrderInput } from './order-input.js';
import { computeOrderRequestHash, normalizeOrderItems } from './order-idempotency.js';

export interface OrderServiceOptions extends OrderRepositoryOptions {
  repository?: OrderRepository;
}

export class OrderService {
  private readonly repository: OrderRepository;

  constructor(options: OrderServiceOptions = {}) {
    this.repository = options.repository ?? new OrderRepository(options);
  }

  public async createOrder(
    input: NormalizedCreateOrderInput,
    idempotencyKey: string,
    actor: AuthenticatedPrincipal,
  ): Promise<{ order: OrderResponse; created: boolean }> {
    if (actor.role !== 'CUSTOMER') {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Only customers may create orders',
      });
    }

    const restaurantId = input.restaurantId.toLowerCase();
    const normalizedItems = normalizeOrderItems(input.items);
    const deliveryLocation = input.deliveryLocation;

    const requestHash = computeOrderRequestHash({
      restaurantId,
      items: normalizedItems,
      deliveryLocation,
    });

    // Fast-path replay check using normalized client inputs only.
    // Preserves replay even after customer home address, menu price, or availability changes.
    const existing = await this.repository.findOrderByIdempotencyKey(actor.id, idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new AppError({
          statusCode: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different request payload',
        });
      }
      return {
        order: mapOrderToResponse(existing.order),
        created: false,
      };
    }

    const result = await this.repository.createOrderIdempotent({
      customerId: actor.id,
      restaurantId,
      idempotencyKey,
      requestHash,
      deliveryLocation,
      items: normalizedItems,
    });

    return {
      order: mapOrderToResponse(result.order),
      created: result.created,
    };
  }

  public async getOrder(orderId: string, actor: AuthenticatedPrincipal): Promise<OrderResponse> {
    const order = await this.repository.getOrderById(orderId);
    if (!order) {
      throw new AppError({
        statusCode: 404,
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    }

    this.assertCanViewOrder(order, actor);
    return mapOrderToResponse(order);
  }

  public async updateOrderStatus(
    orderId: string,
    input: UpdateOrderStatusInput,
    actor: AuthenticatedPrincipal,
  ): Promise<OrderResponse> {
    const updated = await this.repository.transitionOrderStatus({
      orderId,
      targetStatus: input.status,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      actor,
    });
    return mapOrderToResponse(updated);
  }

  private assertCanViewOrder(order: OrderHydratedRecord, actor: AuthenticatedPrincipal): void {
    const actorId = actor.id.toLowerCase();

    switch (actor.role) {
      case 'ADMIN':
        return;
      case 'CUSTOMER':
        if (order.customerId.toLowerCase() === actorId) {
          return;
        }
        break;
      case 'RESTAURANT':
        if (order.restaurantId.toLowerCase() === actorId) {
          return;
        }
        break;
      case 'RIDER':
        if (order.assignedRiderId?.toLowerCase() === actorId) {
          return;
        }
        break;
    }

    throw new AppError({
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'You are not authorized to access this order',
    });
  }
}

export const orderService = new OrderService();
