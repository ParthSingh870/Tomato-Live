import { z } from 'zod';
import { AppError } from '../../shared/errors/app-error.js';

const UUID_SCHEMA = z.uuid();

const PROTECTED_ORDER_FIELDS = new Set([
  'status',
  'payment_status',
  'paymentStatus',
  'refund_status',
  'refundStatus',
  'customer_id',
  'customerId',
  'rider_id',
  'riderId',
  'isAdmin',
  'is_admin',
  'admin',
  'role',
  'roles',
  'accepted_at',
  'acceptedAt',
  'ready_at',
  'readyAt',
  'picked_up_at',
  'pickedUpAt',
  'delivered_at',
  'deliveredAt',
  'cancelled_at',
  'cancelledAt',
  'request_hash',
  'requestHash',
  'idempotency_key',
  'idempotencyKey',
  'version',
  'dispatch_round',
  'dispatchRound',
  'next_dispatch_at',
  'nextDispatchAt',
]);

const PROTECTED_ITEM_FIELDS = new Set([
  'unit_price_paise',
  'unitPricePaise',
  'total_paise',
  'totalPaise',
  'restaurant_id',
  'restaurantId',
]);

const coordsSchema = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  })
  .strict();

const optionalClientPriceSchema = z.number().min(0).optional();

const rawOrderItemSchema = z.looseObject({
  menu_item_id: z.unknown().optional(),
  menuItemId: z.unknown().optional(),
  item_id: z.unknown().optional(),
  id: z.unknown().optional(),
  name: z.unknown().optional(),
  quantity: z.unknown().optional(),
  qty: z.unknown().optional(),
  price: optionalClientPriceSchema,
  unit_price: optionalClientPriceSchema,
  total: optionalClientPriceSchema,
  amount: optionalClientPriceSchema,
});

export const createOrderCompatBodySchema = z.looseObject({
  restaurant_id: z.unknown().optional(),
  restaurantId: z.unknown().optional(),
  items: z.array(rawOrderItemSchema).min(1, 'At least one order item is required').max(50),
  delivery_location: coordsSchema.optional(),
  deliveryLocation: coordsSchema.optional(),
  dropoff: coordsSchema.optional(),
  drop_location: coordsSchema.optional(),
  delivery: coordsSchema.optional(),
  price: optionalClientPriceSchema,
  unit_price: optionalClientPriceSchema,
  total: optionalClientPriceSchema,
  amount: optionalClientPriceSchema,
});

export interface NormalizedCreateOrderItem {
  menuItemId?: string;
  name?: string;
  quantity: number;
}

export interface NormalizedCreateOrderInput {
  restaurantId: string;
  items: NormalizedCreateOrderItem[];
  deliveryLocation: { lat: number; lng: number } | null;
}

function assertNoProtectedFields(obj: Record<string, unknown>, protectedSet: Set<string>): void {
  for (const key of Object.keys(obj)) {
    if (protectedSet.has(key)) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Protected field "${key}" is not allowed in order creation payload`,
      });
    }
  }
}

function parseUuidField(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must be a valid UUID`,
    });
  }
  const parsed = UUID_SCHEMA.safeParse(value);
  if (!parsed.success) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must be a valid UUID`,
    });
  }
  return parsed.data.toLowerCase();
}

function resolveRestaurantId(raw: Record<string, unknown>): string {
  const candidates: string[] = [];
  if (raw['restaurant_id'] !== undefined) {
    candidates.push(parseUuidField(raw['restaurant_id'], 'restaurant_id'));
  }
  if (raw['restaurantId'] !== undefined) {
    candidates.push(parseUuidField(raw['restaurantId'], 'restaurantId'));
  }
  if (candidates.length === 0) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'restaurant_id is required',
    });
  }
  const first = candidates[0];
  if (!first || candidates.some((c) => c !== first)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Conflicting restaurant_id aliases provided',
    });
  }
  return first;
}

function resolveDeliveryLocation(
  parsed: z.infer<typeof createOrderCompatBodySchema>,
): { lat: number; lng: number } | null {
  const aliases = [
    parsed.delivery_location,
    parsed.deliveryLocation,
    parsed.dropoff,
    parsed.drop_location,
    parsed.delivery,
  ].filter((v): v is { lat: number; lng: number } => v !== undefined);

  if (aliases.length === 0) {
    return null;
  }

  const first = aliases[0];
  if (!first) {
    return null;
  }
  for (const loc of aliases) {
    if (loc.lat !== first.lat || loc.lng !== first.lng) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Conflicting delivery_location aliases provided',
      });
    }
  }
  return first;
}

function resolveItemQuantity(raw: Record<string, unknown>): number {
  const candidates: number[] = [];
  for (const key of ['quantity', 'qty'] as const) {
    const val = raw[key];
    if (val !== undefined) {
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 50) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `${key} must be an integer between 1 and 50`,
        });
      }
      candidates.push(val);
    }
  }

  if (candidates.length === 0) {
    return 1;
  }
  const first = candidates[0];
  if (first === undefined || candidates.some((c) => c !== first)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Conflicting quantity and qty aliases provided',
    });
  }
  return first;
}

export function parseAndNormalizeCreateOrderBody(rawBody: unknown): NormalizedCreateOrderInput {
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid order creation payload',
    });
  }

  const rawObj = rawBody as Record<string, unknown>;
  assertNoProtectedFields(rawObj, PROTECTED_ORDER_FIELDS);

  const parsed = createOrderCompatBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid order creation payload',
      details: parsed.error.issues,
    });
  }

  const restaurantId = resolveRestaurantId(rawObj);
  const deliveryLocation = resolveDeliveryLocation(parsed.data);

  const items: NormalizedCreateOrderItem[] = parsed.data.items.map((rawItem) => {
    const itemRec = rawItem as Record<string, unknown>;
    assertNoProtectedFields(itemRec, PROTECTED_ITEM_FIELDS);

    const idAliases: string[] = [];
    for (const idKey of ['menu_item_id', 'menuItemId', 'item_id', 'id'] as const) {
      if (itemRec[idKey] !== undefined) {
        idAliases.push(parseUuidField(itemRec[idKey], idKey));
      }
    }

    let menuItemId: string | undefined;
    if (idAliases.length > 0) {
      const firstId = idAliases[0];
      if (!firstId || idAliases.some((idVal) => idVal !== firstId)) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Conflicting menu item ID aliases provided',
        });
      }
      menuItemId = firstId;
    }

    let normalizedName: string | undefined;
    if (itemRec['name'] !== undefined) {
      if (typeof itemRec['name'] !== 'string') {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Item name must be a non-empty string',
        });
      }
      const trimmed = itemRec['name'].trim();
      if (trimmed.length === 0 || trimmed.length > 120) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Item name must be between 1 and 120 characters',
        });
      }
      normalizedName = trimmed;
    }

    if (!menuItemId && !normalizedName) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Each order item must specify a menu_item_id or name',
      });
    }

    const quantity = resolveItemQuantity(itemRec);

    return {
      ...(menuItemId ? { menuItemId } : {}),
      ...(normalizedName ? { name: normalizedName } : {}),
      quantity,
    };
  });

  return {
    restaurantId,
    items,
    deliveryLocation,
  };
}
