import { z } from 'zod';

const uuidSchema = z.uuid('order_id must be a valid UUID').trim();
const questionTextSchema = z
  .string()
  .trim()
  .min(1, 'question cannot be empty')
  .max(1000, 'question must not exceed 1000 characters');

export const supportAskRequestSchema = z
  .object({
    order_id: uuidSchema.optional(),
    orderId: uuidSchema.optional(),
    question: questionTextSchema.optional(),
    message: questionTextSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.order_id && val.orderId && val.order_id.toLowerCase() !== val.orderId.toLowerCase()) {
      ctx.addIssue({
        code: 'custom',
        path: ['orderId'],
        message: 'Conflicting order_id and orderId values',
      });
    }
    if (!val.order_id && !val.orderId) {
      ctx.addIssue({
        code: 'custom',
        path: ['order_id'],
        message: 'order_id is required',
      });
    }
    if (val.question && val.message && val.question !== val.message) {
      ctx.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'Conflicting question and message values',
      });
    }
    if (!val.question && !val.message) {
      ctx.addIssue({
        code: 'custom',
        path: ['question'],
        message: 'question is required',
      });
    }
  })
  .transform((val) => ({
    order_id: (val.order_id ?? val.orderId ?? '').toLowerCase(),
    question: val.question ?? val.message ?? '',
  }));

export const delayReasonEnumSchema = z.enum([
  'NONE',
  'PAYMENT_PENDING',
  'RESTAURANT_ACCEPTANCE_DELAY',
  'PREPARATION_DELAY',
  'NO_RIDER_AVAILABLE',
  'OFFERS_TIMED_OUT',
  'RIDER_TO_RESTAURANT_DELAY',
  'RIDER_GPS_STALE',
  'IN_TRANSIT_DELAY',
  'UNKNOWN',
]);

export const supportAskResponseSchema = z.object({
  order_id: z.uuid(),
  answer: z.string(),
  facts: z.object({
    status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
    payment_status: z.enum(['PENDING', 'SUCCEEDED']),
    refund_status: z.enum(['NONE', 'REQUIRED']),
    eta_minutes: z.number().int().nullable(),
    delay_reason: delayReasonEnumSchema,
  }),
  tools_called: z.array(
    z.object({
      name: z.enum([
        'getOrderStatus',
        'getRiderLocation',
        'getEstimatedArrival',
        'getOrderTimeline',
        'getDelayReason',
      ]),
      ms: z.number().int().nonnegative(),
    }),
  ),
  source: z.enum(['llm', 'fallback']),
  model: z.string().nullable(),
  request_id: z.string(),
});

export const adminDelaysQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(50).default(20),
});

export const adminDelaysResponseSchema = z.object({
  page: z.number().int().min(1),
  page_size: z.number().int().min(1).max(50),
  total_on_page: z.number().int().nonnegative(),
  has_more: z.boolean(),
  counts_scope: z.literal('page'),
  counts_by_reason: z.record(z.string(), z.number().int().nonnegative()),
  orders: z.array(
    z.object({
      order_id: z.uuid(),
      status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
      delay_reason: delayReasonEnumSchema,
      confidence: z.enum(['CONFIRMED', 'POSSIBLE', 'UNAVAILABLE']),
      evidence: z.string(),
    }),
  ),
});
