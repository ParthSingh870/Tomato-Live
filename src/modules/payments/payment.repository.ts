import type {
  OrderStatus,
  PaymentEventOutcome,
  PaymentStatus,
  PrismaClient,
  RefundStatus,
} from '../../generated/prisma/client.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import { mapDatabaseError } from '../../shared/database/pg-errors.js';
import { AppError } from '../../shared/errors/app-error.js';

export interface PaymentFaultInjectionHooks {
  onAfterPaymentEventInsert?: () => Promise<void> | void;
  onAfterOrderPaymentUpdate?: () => Promise<void> | void;
  onBeforePaymentOrderEventInsert?: () => Promise<void> | void;
}

export interface PaymentRepositoryOptions {
  prisma?: PrismaClient;
  faultHooks?: PaymentFaultInjectionHooks;
}

export type PaymentTxResult =
  | {
      action: 'SUCCEEDED';
      orderId: string;
      orderStatus: OrderStatus;
      paymentStatus: PaymentStatus;
      refundStatus: RefundStatus;
      outcome: PaymentEventOutcome;
    }
  | { action: 'DUPLICATE'; orderId: string; outcome: PaymentEventOutcome }
  | { action: 'CONFLICT'; orderId: string }
  | { action: 'AMOUNT_MISMATCH'; orderId: string }
  | { action: 'ALREADY_PAID'; orderId: string }
  | { action: 'UNKNOWN_ORDER'; orderId: string };

export class PaymentRepository {
  private readonly prisma?: PrismaClient | undefined;
  private readonly faultHooks?: PaymentFaultInjectionHooks | undefined;

  constructor(options: PaymentRepositoryOptions = {}) {
    this.prisma = options.prisma;
    this.faultHooks = options.faultHooks;
  }

  private getDb(): PrismaClient {
    return this.prisma ?? getPrismaClient();
  }

  public async processSucceededWebhook(input: {
    eventId: string;
    eventType: string;
    orderId: string;
    amountPaise: number;
    signedAt: Date;
  }): Promise<PaymentTxResult> {
    const db = this.getDb();
    const orderId = input.orderId.toLowerCase();

    try {
      return await db.$transaction(async (tx) => {
        // Lock Order first (Global lock order: Order -> PaymentEvent)
        const lockedOrders = await tx.$queryRaw<
          Array<{
            id: string;
            status: OrderStatus;
            total_paise: number;
            payment_status: PaymentStatus;
            refund_status: RefundStatus;
          }>
        >`
          SELECT id, status, total_paise, payment_status, refund_status
          FROM orders
          WHERE id = ${orderId}::uuid
          FOR UPDATE
        `;

        const lockedOrder = lockedOrders[0];
        if (!lockedOrder) {
          const insertedUnknown = await tx.$queryRaw<Array<{ id: string }>>`
            INSERT INTO payment_events (
              id, order_ref, order_id, type, amount_paise, signed_at, outcome
            )
            VALUES (
              ${input.eventId},
              ${orderId},
              NULL,
              ${input.eventType},
              ${input.amountPaise},
              ${input.signedAt},
              'UNKNOWN_ORDER'::payment_event_outcome
            )
            ON CONFLICT (id) DO NOTHING
            RETURNING id
          `;

          if (insertedUnknown.length === 0) {
            const existingRows = await tx.$queryRaw<
              Array<{ order_ref: string; amount_paise: number | null }>
            >`
              SELECT order_ref, amount_paise
              FROM payment_events
              WHERE id = ${input.eventId}
            `;
            const existing = existingRows[0];
            if (
              existing &&
              existing.order_ref.toLowerCase() === orderId &&
              existing.amount_paise === input.amountPaise
            ) {
              return { action: 'DUPLICATE', orderId, outcome: 'UNKNOWN_ORDER' };
            }
            return { action: 'CONFLICT', orderId };
          }

          return { action: 'UNKNOWN_ORDER', orderId };
        }

        let intendedOutcome: PaymentEventOutcome;
        if (input.amountPaise !== lockedOrder.total_paise) {
          intendedOutcome = 'AMOUNT_MISMATCH';
        } else if (lockedOrder.payment_status === 'SUCCEEDED') {
          intendedOutcome = 'ALREADY_PAID';
        } else if (lockedOrder.status === 'CANCELLED') {
          intendedOutcome = 'ORDER_CANCELLED';
        } else {
          intendedOutcome = 'PROCESSED';
        }

        const insertedEvents = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO payment_events (
            id, order_ref, order_id, type, amount_paise, signed_at, outcome
          )
          VALUES (
            ${input.eventId},
            ${orderId},
            ${orderId}::uuid,
            ${input.eventType},
            ${input.amountPaise},
            ${input.signedAt},
            ${intendedOutcome}::payment_event_outcome
          )
          ON CONFLICT (id) DO NOTHING
          RETURNING id
        `;

        if (insertedEvents.length === 0) {
          const existingRows = await tx.$queryRaw<
            Array<{
              order_ref: string;
              amount_paise: number | null;
              outcome: PaymentEventOutcome;
            }>
          >`
            SELECT order_ref, amount_paise, outcome
            FROM payment_events
            WHERE id = ${input.eventId}
          `;
          const existing = existingRows[0];
          if (!existing) {
            throw new AppError({
              statusCode: 500,
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to resolve payment event state',
            });
          }

          if (
            existing.order_ref.toLowerCase() !== orderId ||
            existing.amount_paise !== input.amountPaise
          ) {
            return { action: 'CONFLICT', orderId };
          }

          return { action: 'DUPLICATE', orderId, outcome: existing.outcome };
        }

        if (this.faultHooks?.onAfterPaymentEventInsert) {
          await this.faultHooks.onAfterPaymentEventInsert();
        }

        if (intendedOutcome === 'AMOUNT_MISMATCH') {
          return { action: 'AMOUNT_MISMATCH', orderId };
        }

        if (intendedOutcome === 'ALREADY_PAID') {
          return { action: 'ALREADY_PAID', orderId };
        }

        const updatedRows = await tx.$queryRaw<
          Array<{
            id: string;
            status: OrderStatus;
            payment_status: PaymentStatus;
            refund_status: RefundStatus;
          }>
        >`
          UPDATE orders
          SET payment_status = 'SUCCEEDED',
              paid_at = clock_timestamp(),
              paid_amount_paise = total_paise
          WHERE id = ${orderId}::uuid
            AND payment_status = 'PENDING'
          RETURNING id, status, payment_status, refund_status
        `;

        const updatedOrder = updatedRows[0];
        if (!updatedOrder) {
          throw new AppError({
            statusCode: 500,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update order payment status',
          });
        }

        if (this.faultHooks?.onAfterOrderPaymentUpdate) {
          await this.faultHooks.onAfterOrderPaymentUpdate();
        }

        if (this.faultHooks?.onBeforePaymentOrderEventInsert) {
          await this.faultHooks.onBeforePaymentOrderEventInsert();
        }

        await tx.orderEvent.create({
          data: {
            orderId,
            type: 'PAYMENT_SUCCEEDED',
            actorRole: null,
            actorId: null,
            fromStatus: lockedOrder.status,
            toStatus: updatedOrder.status,
            data: {
              payment_event_id: input.eventId,
              amount_paise: input.amountPaise,
              refund_status: updatedOrder.refund_status,
            },
          },
        });

        return {
          action: 'SUCCEEDED',
          orderId,
          orderStatus: updatedOrder.status,
          paymentStatus: updatedOrder.payment_status,
          refundStatus: updatedOrder.refund_status,
          outcome: intendedOutcome,
        };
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
