import type { NextFunction, Request, Response } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { verifyWebhookSignature } from './payment-signature.js';
import { paymentWebhookBodySchema, type PaymentAmountUnit } from './payment.schemas.js';
import { paymentService, type PaymentService } from './payment.service.js';

export interface PaymentControllerOptions {
  paymentService?: PaymentService;
  webhookSecret?: string;
  toleranceSeconds?: number;
  amountUnit?: PaymentAmountUnit;
  nowSeconds?: () => number;
}

export function createPostPaymentWebhookHandler(options: PaymentControllerOptions = {}) {
  const service = options.paymentService ?? paymentService;

  return async function postPaymentWebhookHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const secret = options.webhookSecret ?? env.PAYMENT_WEBHOOK_SECRET;
      const toleranceSeconds = options.toleranceSeconds ?? env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS;
      const amountUnit = options.amountUnit ?? env.PAYMENT_AMOUNT_UNIT;
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      const verified = verifyWebhookSignature({
        rawHeaders: req.rawHeaders,
        signatureHeader: req.header('x-signature'),
        rawBody,
        secret,
        toleranceSeconds,
        ...(options.nowSeconds ? { nowSeconds: options.nowSeconds() } : {}),
      });

      let decodedJson: unknown;
      try {
        decodedJson = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_JSON',
          message: 'Malformed JSON request body',
        });
      }

      const parsed = paymentWebhookBodySchema.safeParse(decodedJson);
      if (!parsed.success) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid payment webhook payload',
          details: parsed.error.issues,
        });
      }

      if (parsed.data.type !== 'payment.succeeded') {
        throw new AppError({
          statusCode: 400,
          code: 'UNSUPPORTED_EVENT_TYPE',
          message: 'Unsupported payment webhook event type',
        });
      }

      const response = await service.handlePaymentWebhook({
        payload: parsed.data,
        signedAt: verified.signedAt,
        requestId: req.requestId || 'unknown',
        amountUnit,
      });

      res.status(200).json(response);
    } catch (err) {
      next(err);
    }
  };
}
