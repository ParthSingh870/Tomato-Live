import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  trackingPublisher as defaultTrackingPublisher,
  type TrackingPublisher,
} from '../tracking/tracking.publisher.js';
import { mapPaymentSuccessResponse } from './payment.mapper.js';
import {
  PaymentRepository,
  type PaymentRepositoryOptions,
  type PaymentTxResult,
} from './payment.repository.js';
import {
  normalizePaymentAmountPaise,
  type PaymentAmountUnit,
  type PaymentWebhookBody,
  type PaymentWebhookResponse,
} from './payment.schemas.js';

export interface PaymentServiceOptions extends PaymentRepositoryOptions {
  repository?: PaymentRepository;
  logger?: Logger;
  amountUnit?: PaymentAmountUnit;
  trackingPublisher?: TrackingPublisher;
}

export class PaymentService {
  private readonly repository: PaymentRepository;
  private readonly logger?: Logger | undefined;
  private readonly amountUnitOverride?: PaymentAmountUnit | undefined;
  private readonly trackingPublisher: TrackingPublisher;

  constructor(options: PaymentServiceOptions = {}) {
    this.repository = options.repository ?? new PaymentRepository(options);
    this.logger = options.logger;
    this.amountUnitOverride = options.amountUnit;
    this.trackingPublisher = options.trackingPublisher ?? defaultTrackingPublisher;
  }

  private getLogger(): Logger {
    return this.logger ?? defaultLogger;
  }

  public async handlePaymentWebhook(input: {
    payload: PaymentWebhookBody;
    signedAt: Date;
    requestId: string;
    amountUnit: PaymentAmountUnit;
  }): Promise<PaymentWebhookResponse> {
    const startMs = Date.now();
    const unit = this.amountUnitOverride ?? input.amountUnit;
    const amountPaise = normalizePaymentAmountPaise(input.payload.data.amount, unit);

    const result: PaymentTxResult = await this.repository.processSucceededWebhook({
      eventId: input.payload.id,
      eventType: input.payload.type,
      orderId: input.payload.data.order_id,
      amountPaise,
      signedAt: input.signedAt,
    });

    const latencyMs = Date.now() - startMs;
    const log = this.getLogger();

    switch (result.action) {
      case 'SUCCEEDED':
        log.info(
          {
            request_id: input.requestId,
            event_id: input.payload.id,
            order_id: result.orderId,
            outcome: result.outcome,
            refund_required: result.refundStatus === 'REQUIRED',
            duplicate_detected: false,
            latency_ms: latencyMs,
          },
          'Payment webhook processed',
        );
        void this.trackingPublisher.publishOrderEvent({
          kind: 'order_event',
          eventType: 'status',
          orderId: result.orderId,
          paymentStatus: 'SUCCEEDED',
          emittedAtMs: Date.now(),
        });
        return mapPaymentSuccessResponse(result);

      case 'DUPLICATE':
        log.warn(
          {
            request_id: input.requestId,
            event_id: input.payload.id,
            order_id: result.orderId,
            outcome: result.outcome,
            duplicate_detected: true,
            latency_ms: latencyMs,
          },
          'Duplicate payment webhook event rejected',
        );
        throw new AppError({
          statusCode: 409,
          code: 'DUPLICATE_PAYMENT_EVENT',
          message: 'Payment webhook event has already been processed',
        });

      case 'CONFLICT':
        log.warn(
          {
            request_id: input.requestId,
            event_id: input.payload.id,
            order_id: result.orderId,
            outcome: 'PAYMENT_EVENT_CONFLICT',
            duplicate_detected: true,
            latency_ms: latencyMs,
          },
          'Payment webhook event ID conflict',
        );
        throw new AppError({
          statusCode: 409,
          code: 'PAYMENT_EVENT_CONFLICT',
          message: 'Payment event ID was already used for a different order or amount',
        });

      case 'AMOUNT_MISMATCH':
        log.warn(
          {
            request_id: input.requestId,
            event_id: input.payload.id,
            order_id: result.orderId,
            outcome: 'AMOUNT_MISMATCH',
            amount_mismatch_count: 1,
            latency_ms: latencyMs,
          },
          'Payment webhook amount mismatch',
        );
        throw new AppError({
          statusCode: 409,
          code: 'AMOUNT_MISMATCH',
          message: 'Payment amount does not match authoritative order total',
        });

      case 'ALREADY_PAID':
        log.warn(
          {
            request_id: input.requestId,
            event_id: input.payload.id,
            order_id: result.orderId,
            outcome: 'ALREADY_PAID',
            latency_ms: latencyMs,
          },
          'Order has already been paid',
        );
        throw new AppError({
          statusCode: 409,
          code: 'ALREADY_PAID',
          message: 'Order has already been paid',
        });

      case 'UNKNOWN_ORDER':
        log.warn(
          {
            request_id: input.requestId,
            event_id: input.payload.id,
            order_id: result.orderId,
            outcome: 'UNKNOWN_ORDER',
            latency_ms: latencyMs,
          },
          'Payment webhook targeted unknown order',
        );
        throw new AppError({
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found',
        });
    }
  }
}

export const paymentService = new PaymentService();
