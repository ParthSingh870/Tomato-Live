import { z } from 'zod';
import { AppError } from '../../shared/errors/app-error.js';
import { MAX_ORDER_TOTAL_PAISE, rupeesToPaise } from '../../shared/money/money.js';

export type PaymentAmountUnit = 'RUPEES' | 'PAISE';

export const paymentWebhookBodySchema = z.looseObject({
  id: z
    .string()
    .regex(
      /^[\x21-\x7E]{1,255}$/,
      'Event ID must be 1 to 255 printable ASCII characters without whitespace',
    ),
  type: z.string().trim().min(1).max(64),
  data: z.looseObject({
    order_id: z.uuid('Invalid order ID').transform((v) => v.toLowerCase()),
    amount: z.union([
      z.number().positive('Payment amount must be positive'),
      z.string().min(1, 'Payment amount cannot be empty').max(32, 'Payment amount is too long'),
    ]),
  }),
});

export const paymentWebhookResponseSchema = z.object({
  received: z.literal(true),
  order_id: z.uuid(),
  payment_status: z.literal('SUCCEEDED'),
  refund_status: z.enum(['NONE', 'REQUIRED']).optional(),
});

export type PaymentWebhookBody = z.infer<typeof paymentWebhookBodySchema>;
export type PaymentWebhookResponse = z.infer<typeof paymentWebhookResponseSchema>;

function parseRupeesStringToPaise(raw: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Payment amount string must be a valid decimal with up to 2 decimal places',
    });
  }

  const wholePart = match[1] ?? '0';
  const fracPart = match[2] ?? '';
  if (wholePart.length > 12) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Payment amount exceeds supported order bounds',
    });
  }

  const whole = Number(wholePart);
  const frac = Number(fracPart.padEnd(2, '0'));
  const paise = whole * 100 + frac;
  if (!Number.isSafeInteger(paise) || paise < 1) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Payment amount must be positive',
    });
  }

  return paise;
}

function parsePaiseStringToPaise(raw: string): number {
  if (!/^\d{1,12}$/.test(raw)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Payment amount string in paise must be a positive integer',
    });
  }
  const paise = Number(raw);
  if (!Number.isSafeInteger(paise) || paise < 1) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Payment amount in paise must be a positive safe integer',
    });
  }
  return paise;
}

export function normalizePaymentAmountPaise(
  amount: number | string,
  unit: PaymentAmountUnit,
): number {
  let paise: number;

  if (typeof amount === 'string') {
    paise = unit === 'RUPEES' ? parseRupeesStringToPaise(amount) : parsePaiseStringToPaise(amount);
  } else if (unit === 'RUPEES') {
    paise = rupeesToPaise(amount);
  } else {
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Payment amount in paise must be a positive safe integer',
      });
    }
    paise = amount;
  }

  if (paise < 1 || paise > MAX_ORDER_TOTAL_PAISE) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Payment amount exceeds supported order bounds',
    });
  }

  return paise;
}
