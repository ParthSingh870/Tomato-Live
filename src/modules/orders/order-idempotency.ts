import { createHash } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error.js';

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

export function validateIdempotencyKeyHeader(
  rawHeaders: string[],
  headerValue: string | undefined,
): string {
  let headerCount = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === 'idempotency-key') {
      headerCount += 1;
    }
  }

  if (headerCount > 1) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Duplicate Idempotency-Key headers are not permitted',
    });
  }

  if (headerValue === undefined || headerValue.trim() === '') {
    throw new AppError({
      statusCode: 400,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Idempotency-Key header is required',
    });
  }

  if (!IDEMPOTENCY_KEY_PATTERN.test(headerValue)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Idempotency-Key must be 1 to 255 printable ASCII characters without whitespace',
    });
  }

  return headerValue;
}

export interface NormalizedOrderItemInput {
  menuItemId: string;
  quantity: number;
}

export function normalizeOrderItems(
  items: ReadonlyArray<{ menu_item_id: string; quantity: number }>,
): NormalizedOrderItemInput[] {
  const quantities = new Map<string, number>();

  for (const item of items) {
    const normalizedId = item.menu_item_id.toLowerCase();
    const nextQty = (quantities.get(normalizedId) ?? 0) + item.quantity;
    if (nextQty > 50) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Combined quantity for a single menu item cannot exceed 50',
      });
    }
    quantities.set(normalizedId, nextQty);
  }

  return Array.from(quantities.entries())
    .map(([menuItemId, quantity]) => ({ menuItemId, quantity }))
    .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId));
}

function normalizeCoord(value: number): number {
  const rounded = Number(value.toFixed(7));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Deterministic SHA-256 fingerprint over normalized client-provided inputs only.
 * Omitted delivery_location is represented as null so mutable customer home
 * coordinates do not alter the fingerprint of an identical HTTP request.
 */
export function computeOrderRequestHash(input: {
  restaurantId: string;
  items: ReadonlyArray<NormalizedOrderItemInput>;
  deliveryLocation: { lat: number; lng: number } | null;
}): string {
  const canonical = {
    restaurant_id: input.restaurantId.toLowerCase(),
    items: [...input.items]
      .map((item) => ({
        menu_item_id: item.menuItemId.toLowerCase(),
        quantity: item.quantity,
      }))
      .sort((a, b) => a.menu_item_id.localeCompare(b.menu_item_id)),
    delivery_location: input.deliveryLocation
      ? {
          lat: normalizeCoord(input.deliveryLocation.lat),
          lng: normalizeCoord(input.deliveryLocation.lng),
        }
      : null,
  };

  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
