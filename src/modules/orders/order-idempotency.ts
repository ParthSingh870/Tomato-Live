import { createHash } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error.js';
import type { NormalizedCreateOrderItem } from './order-input.js';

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
  menuItemId?: string;
  nameKey?: string;
  displayName?: string;
  quantity: number;
}

export function normalizeOrderItems(
  items: ReadonlyArray<NormalizedCreateOrderItem | { menu_item_id: string; quantity: number }>,
): NormalizedOrderItemInput[] {
  const aggregated = new Map<string, NormalizedOrderItemInput>();

  for (const item of items) {
    const rawId = 'menu_item_id' in item ? item.menu_item_id : item.menuItemId;
    const rawName = 'name' in item ? item.name : undefined;

    const idPart = rawId ? rawId.toLowerCase() : undefined;
    const nameKey = rawName ? rawName.trim().toLowerCase() : undefined;
    const mapKey = idPart
      ? nameKey
        ? `id:${idPart}|name:${nameKey}`
        : `id:${idPart}`
      : `name:${nameKey ?? ''}`;

    const existing = aggregated.get(mapKey);
    const nextQty = (existing?.quantity ?? 0) + item.quantity;
    if (nextQty > 50) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Combined quantity for a single menu item cannot exceed 50',
      });
    }

    const trimmedName = rawName?.trim();
    aggregated.set(mapKey, {
      ...(idPart ? { menuItemId: idPart } : {}),
      ...(nameKey ? { nameKey } : {}),
      ...(trimmedName ? { displayName: trimmedName } : {}),
      quantity: nextQty,
    });
  }

  return Array.from(aggregated.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, val]) => val);
}

function normalizeCoord(value: number): number {
  const rounded = Number(value.toFixed(7));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Deterministic SHA-256 fingerprint over normalized client-provided inputs only.
 * Preserves canonical { menu_item_id, quantity } encoding for ID-only items
 * so existing UUID-based order hashes remain 100% compatible.
 */
export function computeOrderRequestHash(input: {
  restaurantId: string;
  items: ReadonlyArray<NormalizedOrderItemInput>;
  deliveryLocation: { lat: number; lng: number } | null;
}): string {
  const canonicalItems = input.items.map((item) => {
    if (item.menuItemId && !item.nameKey) {
      return {
        menu_item_id: item.menuItemId.toLowerCase(),
        quantity: item.quantity,
      };
    }
    if (item.menuItemId && item.nameKey) {
      return {
        menu_item_id: item.menuItemId.toLowerCase(),
        name: item.nameKey,
        quantity: item.quantity,
      };
    }
    return {
      name: item.nameKey ?? '',
      quantity: item.quantity,
    };
  });

  const canonical = {
    restaurant_id: input.restaurantId.toLowerCase(),
    items: canonicalItems,
    delivery_location: input.deliveryLocation
      ? {
          lat: normalizeCoord(input.deliveryLocation.lat),
          lng: normalizeCoord(input.deliveryLocation.lng),
        }
      : null,
  };

  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
