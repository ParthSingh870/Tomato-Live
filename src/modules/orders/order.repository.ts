import type {
  OrderStatus,
  PaymentStatus,
  Prisma,
  PrismaClient,
} from '../../generated/prisma/client.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import { mapDatabaseError } from '../../shared/database/pg-errors.js';
import { AppError } from '../../shared/errors/app-error.js';
import { computeOrderTotalPaise } from '../../shared/money/money.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import type { OrderHydratedRecord } from './order.mapper.js';
import type { NormalizedOrderItemInput } from './order-idempotency.js';
import { validateOrderTransition } from './order-state-machine.js';

export interface CreateOrderTransactionInput {
  customerId: string;
  restaurantId: string;
  idempotencyKey: string;
  requestHash: string;
  deliveryLocation: { lat: number; lng: number } | null;
  items: NormalizedOrderItemInput[];
}

export interface OrderFaultInjectionHooks {
  onBeforeOrderItemsInsert?: () => Promise<void> | void;
  onBeforeOrderEventInsert?: () => Promise<void> | void;
  onBeforeLifecycleEventInsert?: () => Promise<void> | void;
}

export interface OrderRepositoryOptions {
  prisma?: PrismaClient;
  faultHooks?: OrderFaultInjectionHooks;
}

type DbClient = PrismaClient | Prisma.TransactionClient;

const ORDER_EVENT_TYPE_BY_STATUS: Record<Exclude<OrderStatus, 'PLACED'>, string> = {
  ACCEPTED: 'ORDER_ACCEPTED',
  READY: 'ORDER_READY',
  PICKED_UP: 'ORDER_PICKED_UP',
  DELIVERED: 'ORDER_DELIVERED',
  CANCELLED: 'ORDER_CANCELLED',
};

export class OrderRepository {
  private readonly prisma?: PrismaClient | undefined;
  private readonly faultHooks?: OrderFaultInjectionHooks | undefined;

  constructor(options: OrderRepositoryOptions = {}) {
    this.prisma = options.prisma;
    this.faultHooks = options.faultHooks;
  }

  private getDb(): PrismaClient {
    return this.prisma ?? getPrismaClient();
  }

  public async hydrateOrder(db: DbClient, orderId: string): Promise<OrderHydratedRecord | null> {
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        customerId: true,
        restaurantId: true,
        status: true,
        paymentStatus: true,
        refundStatus: true,
        totalPaise: true,
        pickupLat: true,
        pickupLng: true,
        dropLat: true,
        dropLng: true,
        cancelReason: true,
        cancelledByRole: true,
        createdAt: true,
        acceptedAt: true,
        readyAt: true,
        pickedUpAt: true,
        deliveredAt: true,
        cancelledAt: true,
        items: {
          orderBy: { lineNo: 'asc' },
          select: {
            menuItemId: true,
            name: true,
            unitPricePaise: true,
            quantity: true,
          },
        },
        offers: {
          where: {
            status: { in: ['ACCEPTED', 'COMPLETED'] },
          },
          orderBy: { acceptedAt: 'desc' },
          take: 1,
          select: {
            riderId: true,
          },
        },
      },
    });

    if (!order) {
      return null;
    }

    return {
      id: order.id,
      customerId: order.customerId,
      restaurantId: order.restaurantId,
      status: order.status,
      paymentStatus: order.paymentStatus,
      refundStatus: order.refundStatus,
      totalPaise: order.totalPaise,
      pickupLat: order.pickupLat,
      pickupLng: order.pickupLng,
      dropLat: order.dropLat,
      dropLng: order.dropLng,
      cancelReason: order.cancelReason,
      cancelledByRole: order.cancelledByRole,
      createdAt: order.createdAt,
      acceptedAt: order.acceptedAt,
      readyAt: order.readyAt,
      pickedUpAt: order.pickedUpAt,
      deliveredAt: order.deliveredAt,
      cancelledAt: order.cancelledAt,
      items: order.items,
      assignedRiderId: order.offers[0]?.riderId ?? null,
    };
  }

  public async getOrderById(orderId: string): Promise<OrderHydratedRecord | null> {
    return this.hydrateOrder(this.getDb(), orderId.toLowerCase());
  }

  public async findOrderByIdempotencyKey(
    customerId: string,
    idempotencyKey: string,
  ): Promise<{ order: OrderHydratedRecord; requestHash: string } | null> {
    const db = this.getDb();
    const row = await db.order.findUnique({
      where: {
        customerId_idempotencyKey: {
          customerId: customerId.toLowerCase(),
          idempotencyKey,
        },
      },
      select: {
        id: true,
        requestHash: true,
      },
    });

    if (!row) {
      return null;
    }

    const hydrated = await this.hydrateOrder(db, row.id);
    if (!hydrated) {
      return null;
    }

    return { order: hydrated, requestHash: row.requestHash };
  }

  public async createOrderIdempotent(
    input: CreateOrderTransactionInput,
  ): Promise<{ order: OrderHydratedRecord; created: boolean }> {
    const db = this.getDb();
    const customerId = input.customerId.toLowerCase();
    const restaurantId = input.restaurantId.toLowerCase();

    try {
      return await db.$transaction(async (tx) => {
        const customer = await tx.customer.findUnique({
          where: { id: customerId },
          select: { homeLat: true, homeLng: true },
        });
        if (!customer) {
          throw new AppError({
            statusCode: 403,
            code: 'FORBIDDEN',
            message: 'Customer profile not found',
          });
        }

        const dropLat = input.deliveryLocation?.lat ?? customer.homeLat;
        const dropLng = input.deliveryLocation?.lng ?? customer.homeLng;

        const restaurant = await tx.restaurant.findUnique({
          where: { id: restaurantId },
          select: { id: true, lat: true, lng: true },
        });
        if (!restaurant) {
          throw new AppError({
            statusCode: 404,
            code: 'RESTAURANT_NOT_FOUND',
            message: 'Restaurant not found',
          });
        }

        // Lock requested menu items FOR SHARE in deterministic ID order so concurrent
        // menu price or availability updates cannot produce inconsistent snapshots.
        const menuIds = input.items
          .map((i) => i.menuItemId?.toLowerCase())
          .filter((v): v is string => v !== undefined);
        const menuNames = input.items
          .map((i) => i.nameKey?.toLowerCase())
          .filter((v): v is string => v !== undefined);

        const itemsById =
          menuIds.length > 0
            ? await tx.$queryRaw<
                Array<{
                  id: string;
                  restaurant_id: string;
                  name: string;
                  price_paise: number;
                  is_available: boolean;
                }>
              >`
                SELECT id, restaurant_id, name, price_paise, is_available
                FROM menu_items
                WHERE id = ANY(${menuIds}::uuid[])
                ORDER BY id ASC
                FOR SHARE
              `
            : [];

        const itemsByName =
          menuNames.length > 0
            ? await tx.$queryRaw<
                Array<{
                  id: string;
                  restaurant_id: string;
                  name: string;
                  price_paise: number;
                  is_available: boolean;
                }>
              >`
                SELECT id, restaurant_id, name, price_paise, is_available
                FROM menu_items
                WHERE restaurant_id = ${restaurant.id}::uuid
                  AND LOWER(BTRIM(name)) = ANY(${menuNames}::text[])
                ORDER BY id ASC
                FOR SHARE
              `
            : [];

        const menuById = new Map(itemsById.map((m) => [m.id.toLowerCase(), m]));
        const menuByLowerName = new Map<
          string,
          Array<{
            id: string;
            restaurant_id: string;
            name: string;
            price_paise: number;
            is_available: boolean;
          }>
        >();
        for (const row of itemsByName) {
          const key = row.name.trim().toLowerCase();
          const list = menuByLowerName.get(key) ?? [];
          list.push(row);
          menuByLowerName.set(key, list);
        }

        const aggregatedByResolvedId = new Map<
          string,
          {
            menuItemId: string;
            name: string;
            unitPricePaise: number;
            quantity: number;
          }
        >();

        for (const requested of input.items) {
          let resolved:
            | {
                id: string;
                restaurant_id: string;
                name: string;
                price_paise: number;
                is_available: boolean;
              }
            | undefined;

          if (requested.menuItemId) {
            const byId = menuById.get(requested.menuItemId.toLowerCase());
            if (!byId || byId.restaurant_id.toLowerCase() !== restaurant.id.toLowerCase()) {
              throw new AppError({
                statusCode: 404,
                code: 'MENU_ITEM_NOT_FOUND',
                message: `Menu item ${requested.menuItemId} was not found for this restaurant`,
              });
            }
            if (
              requested.nameKey &&
              byId.name.trim().toLowerCase() !== requested.nameKey.toLowerCase()
            ) {
              throw new AppError({
                statusCode: 400,
                code: 'VALIDATION_ERROR',
                message: 'Menu item ID and name do not match',
              });
            }
            resolved = byId;
          } else if (requested.nameKey) {
            const matches = menuByLowerName.get(requested.nameKey.toLowerCase()) ?? [];
            if (matches.length === 0) {
              throw new AppError({
                statusCode: 404,
                code: 'MENU_ITEM_NOT_FOUND',
                message: `Menu item "${requested.displayName ?? requested.nameKey}" was not found for this restaurant`,
              });
            }
            if (matches.length > 1) {
              throw new AppError({
                statusCode: 409,
                code: 'AMBIGUOUS_MENU_ITEM',
                message: `Multiple menu items matched "${requested.displayName ?? requested.nameKey}"`,
              });
            }
            resolved = matches[0];
          }

          if (!resolved) {
            throw new AppError({
              statusCode: 404,
              code: 'MENU_ITEM_NOT_FOUND',
              message: 'Menu item not found for this restaurant',
            });
          }

          if (!resolved.is_available) {
            throw new AppError({
              statusCode: 409,
              code: 'MENU_ITEM_UNAVAILABLE',
              message: `Menu item "${resolved.name}" is currently unavailable`,
            });
          }

          const resolvedIdKey = resolved.id.toLowerCase();
          const prev = aggregatedByResolvedId.get(resolvedIdKey);
          const nextQty = (prev?.quantity ?? 0) + requested.quantity;
          if (nextQty > 50) {
            throw new AppError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: 'Combined quantity for a single menu item cannot exceed 50',
            });
          }

          aggregatedByResolvedId.set(resolvedIdKey, {
            menuItemId: resolved.id,
            name: resolved.name,
            unitPricePaise: resolved.price_paise,
            quantity: nextQty,
          });
        }

        const pricedLines = Array.from(aggregatedByResolvedId.values())
          .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId))
          .map((line, idx) => ({
            lineNo: idx + 1,
            ...line,
          }));

        const totalPaise = computeOrderTotalPaise(pricedLines);

        const inserted = await tx.$queryRaw<Array<{ id: string; request_hash: string }>>`
          INSERT INTO orders (
            customer_id,
            restaurant_id,
            idempotency_key,
            request_hash,
            total_paise,
            pickup_lat,
            pickup_lng,
            drop_lat,
            drop_lng
          )
          VALUES (
            ${customerId}::uuid,
            ${restaurant.id}::uuid,
            ${input.idempotencyKey},
            ${input.requestHash},
            ${totalPaise},
            ${restaurant.lat},
            ${restaurant.lng},
            ${dropLat},
            ${dropLng}
          )
          ON CONFLICT (customer_id, idempotency_key) DO NOTHING
          RETURNING id, request_hash
        `;

        if (inserted.length === 0) {
          const existingRows = await tx.$queryRaw<Array<{ id: string; request_hash: string }>>`
            SELECT id, request_hash
            FROM orders
            WHERE customer_id = ${customerId}::uuid
              AND idempotency_key = ${input.idempotencyKey}
          `;
          const existing = existingRows[0];
          if (!existing) {
            throw new AppError({
              statusCode: 500,
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to resolve idempotent order state',
            });
          }

          if (existing.request_hash !== input.requestHash) {
            throw new AppError({
              statusCode: 409,
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency-Key was already used with a different request payload',
            });
          }

          const hydrated = await this.hydrateOrder(tx, existing.id);
          if (!hydrated) {
            throw new AppError({
              statusCode: 500,
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to load existing idempotent order',
            });
          }

          return { order: hydrated, created: false };
        }

        const insertedOrder = inserted[0];
        if (!insertedOrder) {
          throw new AppError({
            statusCode: 500,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to retrieve newly inserted order',
          });
        }
        const orderId = insertedOrder.id;

        if (this.faultHooks?.onBeforeOrderItemsInsert) {
          await this.faultHooks.onBeforeOrderItemsInsert();
        }

        await tx.orderItem.createMany({
          data: pricedLines.map((item) => ({
            orderId,
            lineNo: item.lineNo,
            menuItemId: item.menuItemId,
            name: item.name,
            unitPricePaise: item.unitPricePaise,
            quantity: item.quantity,
          })),
        });

        if (this.faultHooks?.onBeforeOrderEventInsert) {
          await this.faultHooks.onBeforeOrderEventInsert();
        }

        await tx.orderEvent.create({
          data: {
            orderId,
            type: 'ORDER_CREATED',
            actorRole: 'CUSTOMER',
            actorId: customerId,
            toStatus: 'PLACED',
            data: {
              restaurant_id: restaurant.id,
              total_paise: totalPaise,
              item_count: pricedLines.length,
            },
          },
        });

        const hydrated = await this.hydrateOrder(tx, orderId);
        if (!hydrated) {
          throw new AppError({
            statusCode: 500,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to load newly created order',
          });
        }

        return { order: hydrated, created: true };
      });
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

  public async transitionOrderStatus(input: {
    orderId: string;
    targetStatus: OrderStatus;
    reason?: string;
    actor: AuthenticatedPrincipal;
  }): Promise<OrderHydratedRecord> {
    const detailed = await this.transitionOrderStatusDetailed(input);
    return detailed.order;
  }

  public async transitionOrderStatusDetailed(input: {
    orderId: string;
    targetStatus: OrderStatus;
    reason?: string;
    actor: AuthenticatedPrincipal;
  }): Promise<{ order: OrderHydratedRecord; isIdempotentRepeat: boolean }> {
    const db = this.getDb();
    const orderId = input.orderId.toLowerCase();

    try {
      return await db.$transaction(async (tx) => {
        // Lock Order first (Global lock order: Order -> DispatchOffer -> Rider)
        const lockedOrders = await tx.$queryRaw<
          Array<{
            id: string;
            customer_id: string;
            restaurant_id: string;
            status: OrderStatus;
            payment_status: PaymentStatus;
          }>
        >`
          SELECT id, customer_id, restaurant_id, status, payment_status
          FROM orders
          WHERE id = ${orderId}::uuid
          FOR UPDATE
        `;

        const lockedOrder = lockedOrders[0];
        if (!lockedOrder) {
          throw new AppError({
            statusCode: 404,
            code: 'ORDER_NOT_FOUND',
            message: 'Order not found',
          });
        }

        // Lock active DispatchOffer claim (PENDING or ACCEPTED) if present
        const activeClaims = await tx.$queryRaw<
          Array<{ id: string; rider_id: string; status: string }>
        >`
          SELECT id, rider_id, status
          FROM dispatch_offers
          WHERE order_id = ${orderId}::uuid
            AND holds_slot IS TRUE
          FOR UPDATE
        `;
        const activeClaim = activeClaims[0] ?? null;

        // For idempotent DELIVERED replay, also check COMPLETED assignment if no active claim
        let completedAssignment: { id: string; rider_id: string; status: string } | null = null;
        if (!activeClaim && lockedOrder.status === 'DELIVERED') {
          const completedRows = await tx.$queryRaw<
            Array<{ id: string; rider_id: string; status: string }>
          >`
            SELECT id, rider_id, status
            FROM dispatch_offers
            WHERE order_id = ${orderId}::uuid
              AND status = 'COMPLETED'
            ORDER BY accepted_at DESC NULLS LAST
            LIMIT 1
            FOR UPDATE
          `;
          completedAssignment = completedRows[0] ?? null;
        }

        const riderIdToLock = activeClaim?.rider_id ?? completedAssignment?.rider_id ?? null;
        if (riderIdToLock) {
          await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id
            FROM riders
            WHERE id = ${riderIdToLock}::uuid
            FOR UPDATE
          `;
        }

        const assignedRiderId =
          activeClaim?.status === 'ACCEPTED'
            ? activeClaim.rider_id
            : (completedAssignment?.rider_id ?? null);

        const decision = validateOrderTransition({
          currentStatus: lockedOrder.status,
          targetStatus: input.targetStatus,
          paymentStatus: lockedOrder.payment_status,
          customerId: lockedOrder.customer_id,
          restaurantId: lockedOrder.restaurant_id,
          assignedRiderId,
          actor: input.actor,
        });

        if (decision.isIdempotentRepeat) {
          const existing = await this.hydrateOrder(tx, orderId);
          if (!existing) {
            throw new AppError({
              statusCode: 404,
              code: 'ORDER_NOT_FOUND',
              message: 'Order not found',
            });
          }
          return { order: existing, isIdempotentRepeat: true };
        }

        const targetStatus = input.targetStatus as Exclude<OrderStatus, 'PLACED'>;

        if (targetStatus === 'DELIVERED') {
          if (!activeClaim || activeClaim.status !== 'ACCEPTED') {
            throw new AppError({
              statusCode: 409,
              code: 'ASSIGNMENT_REQUIRED',
              message: 'An accepted rider assignment is required to deliver this order',
            });
          }

          await tx.$executeRaw`
            UPDATE dispatch_offers
            SET status = 'COMPLETED'
            WHERE id = ${activeClaim.id}::uuid
          `;
          await tx.$executeRaw`
            UPDATE orders
            SET status = 'DELIVERED'
            WHERE id = ${orderId}::uuid
          `;
        } else if (targetStatus === 'CANCELLED') {
          if (activeClaim) {
            await tx.$executeRaw`
              UPDATE dispatch_offers
              SET status = 'CANCELLED',
                  end_reason = 'ORDER_CANCELLED'
              WHERE id = ${activeClaim.id}::uuid
            `;
          }

          await tx.$executeRaw`
            UPDATE orders
            SET status = 'CANCELLED',
                cancel_reason = ${input.reason ?? null},
                cancelled_by_role = ${input.actor.role}::user_role
            WHERE id = ${orderId}::uuid
          `;
        } else {
          await tx.$executeRaw`
            UPDATE orders
            SET status = ${targetStatus}::order_status
            WHERE id = ${orderId}::uuid
          `;
        }

        if (this.faultHooks?.onBeforeLifecycleEventInsert) {
          await this.faultHooks.onBeforeLifecycleEventInsert();
        }

        await tx.orderEvent.create({
          data: {
            orderId,
            type: ORDER_EVENT_TYPE_BY_STATUS[targetStatus],
            actorRole: input.actor.role,
            actorId: input.actor.id.toLowerCase(),
            fromStatus: lockedOrder.status,
            toStatus: targetStatus,
            ...(input.reason ? { data: { reason: input.reason } } : {}),
          },
        });

        const updated = await this.hydrateOrder(tx, orderId);
        if (!updated) {
          throw new AppError({
            statusCode: 404,
            code: 'ORDER_NOT_FOUND',
            message: 'Order not found',
          });
        }
        return { order: updated, isIdempotentRepeat: false };
      });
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
