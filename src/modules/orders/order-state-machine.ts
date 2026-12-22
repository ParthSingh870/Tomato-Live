import type { OrderStatus, PaymentStatus, Role } from '../../generated/prisma/enums.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';

export interface OrderTransitionContext {
  currentStatus: OrderStatus;
  targetStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  customerId: string;
  restaurantId: string;
  assignedRiderId: string | null;
  actor: AuthenticatedPrincipal;
}

export interface OrderTransitionDecision {
  isIdempotentRepeat: boolean;
}

const LEGAL_TRANSITIONS: Record<OrderStatus, ReadonlyArray<OrderStatus>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const TARGET_ALLOWED_ROLES: Record<Exclude<OrderStatus, 'PLACED'>, ReadonlyArray<Role>> = {
  ACCEPTED: ['RESTAURANT'],
  READY: ['RESTAURANT'],
  PICKED_UP: ['RIDER'],
  DELIVERED: ['RIDER'],
  CANCELLED: ['CUSTOMER', 'RESTAURANT', 'ADMIN'],
};

function assertActorOwnsOrder(ctx: OrderTransitionContext): void {
  const actorId = ctx.actor.id.toLowerCase();

  switch (ctx.actor.role) {
    case 'CUSTOMER':
      if (ctx.customerId.toLowerCase() !== actorId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Customers may only update their own orders',
        });
      }
      break;
    case 'RESTAURANT':
      if (ctx.restaurantId.toLowerCase() !== actorId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Restaurants may only update their own orders',
        });
      }
      break;
    case 'RIDER':
      if (ctx.assignedRiderId && ctx.assignedRiderId.toLowerCase() !== actorId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Riders may only update orders assigned to them',
        });
      }
      break;
    case 'ADMIN':
      break;
  }
}

export function validateOrderTransition(ctx: OrderTransitionContext): OrderTransitionDecision {
  // Verify resource ownership BEFORE revealing any status-dependent information.
  assertActorOwnsOrder(ctx);

  if (ctx.targetStatus === 'PLACED') {
    throw new AppError({
      statusCode: 409,
      code: 'INVALID_ORDER_TRANSITION',
      message: 'Order cannot be transitioned to PLACED',
    });
  }

  const allowedRoles = TARGET_ALLOWED_ROLES[ctx.targetStatus];
  if (!allowedRoles.includes(ctx.actor.role)) {
    throw new AppError({
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Your role is not permitted to perform this status transition',
    });
  }

  if (ctx.actor.role === 'RIDER' && !ctx.assignedRiderId) {
    throw new AppError({
      statusCode: 409,
      code: 'ASSIGNMENT_REQUIRED',
      message: 'An accepted rider assignment is required for this transition',
    });
  }

  if (ctx.currentStatus === ctx.targetStatus) {
    return { isIdempotentRepeat: true };
  }

  const legalTargets = LEGAL_TRANSITIONS[ctx.currentStatus];
  if (!legalTargets.includes(ctx.targetStatus)) {
    throw new AppError({
      statusCode: 409,
      code: 'INVALID_ORDER_TRANSITION',
      message: `Cannot transition order from ${ctx.currentStatus} to ${ctx.targetStatus}`,
    });
  }

  if (ctx.targetStatus === 'ACCEPTED' && ctx.paymentStatus !== 'SUCCEEDED') {
    throw new AppError({
      statusCode: 409,
      code: 'PAYMENT_REQUIRED',
      message: 'Order must have succeeded payment before restaurant acceptance',
    });
  }

  return { isIdempotentRepeat: false };
}
