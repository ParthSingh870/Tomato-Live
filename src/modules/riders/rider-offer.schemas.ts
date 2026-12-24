import { z } from 'zod';
import { AppError } from '../../shared/errors/app-error.js';

export const riderOfferParamsSchema = z.object({
  id: z.uuid('Invalid rider ID').transform((v) => v.toLowerCase()),
  offerId: z.uuid('Invalid offer ID').transform((v) => v.toLowerCase()),
});

export const acceptOfferBodySchema = z.looseObject({});

export const riderPendingOffersResponseSchema = z.object({
  offers: z.array(
    z.object({
      offer_id: z.uuid(),
      order_id: z.uuid(),
    }),
  ),
});

export const acceptOfferResponseSchema = z.object({
  offer_id: z.uuid(),
  order_id: z.uuid(),
  rider_id: z.uuid(),
  status: z.enum(['ACCEPTED', 'COMPLETED']),
  accepted_at: z.iso.datetime(),
});

export function parseAcceptOfferBody(rawBody: unknown): void {
  if (rawBody === undefined) {
    return;
  }
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Acceptance request body must be a JSON object or empty',
    });
  }
  const parsed = acceptOfferBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid acceptance request body',
      details: parsed.error.issues,
    });
  }
}
