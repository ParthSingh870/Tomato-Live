import { describe, expect, it } from 'vitest';
import type { OrderStatus, Role } from '../../src/generated/prisma/enums.js';
import {
  computeOrderRequestHash,
  normalizeOrderItems,
  validateIdempotencyKeyHeader,
} from '../../src/modules/orders/order-idempotency.js';
import { validateOrderTransition } from '../../src/modules/orders/order-state-machine.js';
import { extractPgError, mapDatabaseError } from '../../src/shared/database/pg-errors.js';
import { AppError } from '../../src/shared/errors/app-error.js';
import {
  computeOrderTotalPaise,
  MAX_ORDER_TOTAL_PAISE,
  paiseToRupees,
  rupeesToPaise,
} from '../../src/shared/money/money.js';

describe('Money utility (paise <-> rupees)', () => {
  it('converts integer paise to numeric rupees accurately', () => {
    expect(paiseToRupees(53000)).toBe(530);
    expect(paiseToRupees(19950)).toBe(199.5);
    expect(paiseToRupees(1005)).toBe(10.05);
    expect(paiseToRupees(1)).toBe(0.01);
    expect(paiseToRupees(0)).toBe(0);
  });

  it('converts valid decimal rupees to exact integer paise and round-trips cleanly', () => {
    const validCases: Array<[number, number]> = [
      [0, 0],
      [1, 100],
      [0.01, 1],
      [0.1, 10],
      [0.29, 29],
      [1.01, 101],
      [1.15, 115],
      [10.99, 1099],
      [530, 53000],
      [530.25, 53025],
      [100000, 10000000],
    ];

    for (const [rupees, expectedPaise] of validCases) {
      const paise = rupeesToPaise(rupees);
      expect(paise).toBe(expectedPaise);
      expect(paiseToRupees(paise)).toBe(rupees);
    }
  });

  it('rejects negative, non-finite, scientific-notation, sub-paise, and unsafe integer amounts', () => {
    const invalidCases = [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.001,
      1.005,
      1.999,
      1.000000001,
      0.00000001,
      Number.MAX_SAFE_INTEGER,
    ];

    for (const bad of invalidCases) {
      expect(() => rupeesToPaise(bad)).toThrow(AppError);
    }
  });

  it('computes order totals in integer paise and enforces MAX_ORDER_TOTAL_PAISE', () => {
    expect(
      computeOrderTotalPaise([
        { unitPricePaise: 35000, quantity: 1 },
        { unitPricePaise: 18000, quantity: 1 },
      ]),
    ).toBe(53000);

    expect(computeOrderTotalPaise([{ unitPricePaise: MAX_ORDER_TOTAL_PAISE, quantity: 1 }])).toBe(
      MAX_ORDER_TOTAL_PAISE,
    );

    expect(() =>
      computeOrderTotalPaise([
        { unitPricePaise: MAX_ORDER_TOTAL_PAISE, quantity: 1 },
        { unitPricePaise: 1, quantity: 1 },
      ]),
    ).toThrow(AppError);
  });
});

describe('Order idempotency normalization & header validation', () => {
  it('validates Idempotency-Key header format and rejects duplicates/whitespace', () => {
    expect(validateIdempotencyKeyHeader(['Idempotency-Key', 'abc-123'], 'abc-123')).toBe('abc-123');
    expect(() => validateIdempotencyKeyHeader([], undefined)).toThrow(AppError);
    expect(() => validateIdempotencyKeyHeader(['Idempotency-Key', '   '], '   ')).toThrow(AppError);
    expect(() =>
      validateIdempotencyKeyHeader(['Idempotency-Key', 'a'.repeat(256)], 'a'.repeat(256)),
    ).toThrow(AppError);
    expect(() =>
      validateIdempotencyKeyHeader(['Idempotency-Key', 'k1', 'idempotency-key', 'k2'], 'k1, k2'),
    ).toThrow(AppError);
  });

  it('produces identical SHA-256 hashes for equivalent normalized requests and mixed-case UUIDs', () => {
    const itemALower = '11111111-1111-4111-8111-111111111111';
    const itemAUpper = '11111111-1111-4111-8111-111111111111'.toUpperCase();
    const itemAMixed = '11111111-1111-4111-8111-1111111111aa';
    const itemAMixedUpper = '11111111-1111-4111-8111-1111111111AA';
    const itemB = '22222222-2222-4222-8222-222222222222';
    const restaurantId = '33333333-3333-4333-8333-333333333333';

    const h1 = computeOrderRequestHash({
      restaurantId,
      items: normalizeOrderItems([
        { menu_item_id: itemB, quantity: 1 },
        { menu_item_id: itemALower, quantity: 1 },
        { menu_item_id: itemAUpper, quantity: 2 },
      ]),
      deliveryLocation: { lat: 25.61, lng: -0 },
    });

    const h2 = computeOrderRequestHash({
      restaurantId: restaurantId.toUpperCase(),
      items: normalizeOrderItems([
        { menu_item_id: itemAUpper, quantity: 3 },
        { menu_item_id: itemB.toUpperCase(), quantity: 1 },
      ]),
      deliveryLocation: { lat: 25.61, lng: 0 },
    });

    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);

    // Omitted deliveryLocation (null) differs from explicit deliveryLocation
    const hNull = computeOrderRequestHash({
      restaurantId,
      items: normalizeOrderItems([{ menu_item_id: itemB, quantity: 1 }]),
      deliveryLocation: null,
    });
    const hExplicit = computeOrderRequestHash({
      restaurantId,
      items: normalizeOrderItems([{ menu_item_id: itemB, quantity: 1 }]),
      deliveryLocation: { lat: 25.61, lng: 85.12 },
    });
    expect(hNull).not.toBe(hExplicit);

    // Mixed-case duplicates cannot bypass 50-item quantity cap
    expect(() =>
      normalizeOrderItems([
        { menu_item_id: itemAMixed, quantity: 30 },
        { menu_item_id: itemAMixedUpper, quantity: 21 },
      ]),
    ).toThrow(AppError);
  });
});

describe('PostgreSQL & Prisma 7 error extraction', () => {
  it('ignores Prisma P2010 wrapper code and extracts nested TL005 / 23514 / 40P01 SQLSTATE', () => {
    const prismaWrappedTl005 = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: {
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: 'TL005',
            originalMessage: 'PICKUP_REQUIRES_ASSIGNMENT',
            code: 'TL005',
            message: 'PICKUP_REQUIRES_ASSIGNMENT',
          },
        },
      },
    };
    expect(extractPgError(prismaWrappedTl005)).toEqual({
      sqlState: 'TL005',
      message: 'PICKUP_REQUIRES_ASSIGNMENT',
    });
    const mappedTl005 = mapDatabaseError(prismaWrappedTl005);
    expect(mappedTl005?.statusCode).toBe(409);
    expect(mappedTl005?.code).toBe('ASSIGNMENT_REQUIRED');

    const prismaWrappedCheck = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: '23514',
            originalMessage:
              'new row for relation "orders" violates check constraint "orders_paid_before_progress"',
          },
        },
      },
    };
    const mappedCheck = mapDatabaseError(prismaWrappedCheck);
    expect(mappedCheck?.statusCode).toBe(409);
    expect(mappedCheck?.code).toBe('PAYMENT_REQUIRED');

    const directPgDeadlock = {
      code: '40P01',
      message: 'deadlock detected',
    };
    const mappedDeadlock = mapDatabaseError(directPgDeadlock);
    expect(mappedDeadlock?.statusCode).toBe(503);
    expect(mappedDeadlock?.code).toBe('DATABASE_CONTENTION');

    const unknownPrismaError = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2025',
      message: 'Record not found',
    };
    expect(extractPgError(unknownPrismaError)).toEqual({});
    expect(mapDatabaseError(unknownPrismaError)).toBeNull();

    expect(
      mapDatabaseError({
        code: 'P2010',
        meta: {
          driverAdapterError: { cause: { originalCode: 'TL001', message: 'OFFER_EXPIRED' } },
        },
      })?.code,
    ).toBe('OFFER_EXPIRED');
    expect(
      mapDatabaseError({
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: { originalCode: 'TL002', message: 'OFFER_NOT_YET_EXPIRED' },
          },
        },
      })?.code,
    ).toBe('OFFER_NOT_YET_EXPIRED');
    expect(
      mapDatabaseError({
        code: 'P2010',
        meta: {
          driverAdapterError: { cause: { originalCode: 'TL002', message: 'END_REASON_REQUIRED' } },
        },
      })?.code,
    ).toBe('VALIDATION_ERROR');
    expect(
      mapDatabaseError({
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: { originalCode: 'TL002', message: 'ILLEGAL_OFFER_TRANSITION' },
          },
        },
      })?.code,
    ).toBe('INVALID_OFFER_TRANSITION');
    expect(
      mapDatabaseError({
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: { originalCode: 'TL003', message: 'ORDER_NOT_DISPATCHABLE' },
          },
        },
      })?.code,
    ).toBe('ORDER_NOT_DISPATCHABLE');
    expect(
      mapDatabaseError({
        code: 'P2002',
        meta: {
          driverAdapterError: {
            cause: {
              originalCode: '23505',
              constraint: { index: 'dispatch_offers_one_active_claim_per_order' },
            },
          },
        },
      })?.code,
    ).toBe('ORDER_ALREADY_CLAIMED');
    expect(
      mapDatabaseError({
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: {
              originalCode: '23514',
              originalMessage: 'violates check constraint "riders_capacity_not_exceeded"',
            },
          },
        },
      })?.code,
    ).toBe('RIDER_AT_CAPACITY');
  });
});

describe('Order state machine exhaustive matrix & authorization-before-disclosure', () => {
  const ALL_STATUSES: OrderStatus[] = [
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
    'CANCELLED',
  ];
  const ALL_ROLES: Role[] = ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'];

  const customerId = '11111111-1111-4111-8111-111111111111';
  const restaurantId = '22222222-2222-4222-8222-222222222222';
  const riderId = '33333333-3333-4333-8333-333333333333';
  const adminId = '44444444-4444-4444-8444-444444444444';

  const actorByRole = {
    CUSTOMER: { id: customerId, role: 'CUSTOMER' as const, displayName: 'C', jti: 'j1' },
    RESTAURANT: { id: restaurantId, role: 'RESTAURANT' as const, displayName: 'R', jti: 'j2' },
    RIDER: { id: riderId, role: 'RIDER' as const, displayName: 'D', jti: 'j3' },
    ADMIN: { id: adminId, role: 'ADMIN' as const, displayName: 'A', jti: 'j4' },
  };

  const expectedLegal = new Set([
    'PLACED>ACCEPTED:RESTAURANT',
    'ACCEPTED>READY:RESTAURANT',
    'READY>PICKED_UP:RIDER',
    'PICKED_UP>DELIVERED:RIDER',
    'PLACED>CANCELLED:CUSTOMER',
    'PLACED>CANCELLED:RESTAURANT',
    'PLACED>CANCELLED:ADMIN',
    'ACCEPTED>CANCELLED:CUSTOMER',
    'ACCEPTED>CANCELLED:RESTAURANT',
    'ACCEPTED>CANCELLED:ADMIN',
    'READY>CANCELLED:CUSTOMER',
    'READY>CANCELLED:RESTAURANT',
    'READY>CANCELLED:ADMIN',
  ]);

  const cases: Array<{ from: OrderStatus; to: OrderStatus; role: Role }> = [];
  for (const from of ALL_STATUSES) {
    for (const to of ALL_STATUSES) {
      for (const role of ALL_ROLES) {
        cases.push({ from, to, role });
      }
    }
  }

  it.each(cases)('evaluates $from -> $to for $role', ({ from, to, role }) => {
    const key = `${from}>${to}:${role}`;
    const isRepeatAllowed =
      from === to &&
      from !== 'PLACED' &&
      ((to === 'ACCEPTED' && role === 'RESTAURANT') ||
        (to === 'READY' && role === 'RESTAURANT') ||
        (to === 'PICKED_UP' && role === 'RIDER') ||
        (to === 'DELIVERED' && role === 'RIDER') ||
        (to === 'CANCELLED' && (role === 'CUSTOMER' || role === 'RESTAURANT' || role === 'ADMIN')));

    if (expectedLegal.has(key) || isRepeatAllowed) {
      const res = validateOrderTransition({
        currentStatus: from,
        targetStatus: to,
        paymentStatus: 'SUCCEEDED',
        customerId,
        restaurantId,
        assignedRiderId: riderId,
        actor: actorByRole[role],
      });
      expect(res.isIdempotentRepeat).toBe(isRepeatAllowed);
    } else {
      expect(() =>
        validateOrderTransition({
          currentStatus: from,
          targetStatus: to,
          paymentStatus: 'SUCCEEDED',
          customerId,
          restaurantId,
          assignedRiderId: riderId,
          actor: actorByRole[role],
        }),
      ).toThrow(AppError);
    }
  });

  it('rejects unrelated callers with 403 FORBIDDEN without disclosing currentStatus even when targeting PLACED', () => {
    const otherCustomer = {
      id: '99999999-9999-4999-8999-999999999999',
      role: 'CUSTOMER' as const,
      displayName: 'OtherC',
      jti: 'j9',
    };
    const otherRestaurant = {
      id: '88888888-8888-4888-8888-888888888888',
      role: 'RESTAURANT' as const,
      displayName: 'OtherR',
      jti: 'j8',
    };
    const otherRider = {
      id: '77777777-7777-4777-8777-777777777777',
      role: 'RIDER' as const,
      displayName: 'OtherD',
      jti: 'j7',
    };

    for (const [actor, target] of [
      [otherCustomer, 'PLACED'],
      [otherCustomer, 'CANCELLED'],
      [otherRestaurant, 'PLACED'],
      [otherRestaurant, 'ACCEPTED'],
      [otherRestaurant, 'READY'],
      [otherRider, 'DELIVERED'],
    ] as const) {
      let caught: AppError | undefined;
      try {
        validateOrderTransition({
          currentStatus: 'DELIVERED',
          targetStatus: target,
          paymentStatus: 'SUCCEEDED',
          customerId,
          restaurantId,
          assignedRiderId: riderId,
          actor,
        });
      } catch (err) {
        caught = err as AppError;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect(caught?.statusCode).toBe(403);
      expect(caught?.code).toBe('FORBIDDEN');
      expect(caught?.message).not.toContain('DELIVERED');
    }
  });
});
