import { describe, expect, it } from 'vitest';
import { mapDatabaseError } from '../../src/shared/database/pg-errors.js';

describe('Database error and timeout mapping', () => {
  it('maps 55P03 lock timeout to 503 DATABASE_CONTENTION', () => {
    const err = {
      code: 'P2010',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: '55P03',
            originalMessage: 'canceling statement due to lock timeout',
          },
        },
      },
    };
    const mapped = mapDatabaseError(err);
    expect(mapped?.statusCode).toBe(503);
    expect(mapped?.code).toBe('DATABASE_CONTENTION');
  });

  it('maps 57014 statement timeout to 503 DATABASE_CONTENTION and ignores non-timeout 57014', () => {
    const timeoutErr = {
      code: '57014',
      message: 'canceling statement due to statement timeout',
    };
    const mapped = mapDatabaseError(timeoutErr);
    expect(mapped?.statusCode).toBe(503);
    expect(mapped?.code).toBe('DATABASE_CONTENTION');

    const userCancelErr = {
      code: '57014',
      message: 'canceling statement due to user request',
    };
    expect(mapDatabaseError(userCancelErr)).toBeNull();
  });

  it('maps Prisma P2024 pool timeout to 503 DATABASE_CONTENTION', () => {
    const err = {
      code: 'P2024',
      message: 'Timed out fetching a new connection from the connection pool.',
    };
    const mapped = mapDatabaseError(err);
    expect(mapped?.statusCode).toBe(503);
    expect(mapped?.code).toBe('DATABASE_CONTENTION');
  });

  it('maps confirmed P2028 transaction timeout to 503 and does not misclassify non-timeout P2028', () => {
    const txTimeoutErr = {
      code: 'P2028',
      message: 'Transaction API error: Unable to start a transaction in the given time.',
    };
    const mappedTimeout = mapDatabaseError(txTimeoutErr);
    expect(mappedTimeout?.statusCode).toBe(503);
    expect(mappedTimeout?.code).toBe('DATABASE_CONTENTION');

    const txClosedErr = {
      code: 'P2028',
      message: 'Transaction API error: Transaction already closed.',
    };
    expect(mapDatabaseError(txClosedErr)).toBeNull();
  });

  it('preserves TL001 mapping to 409 OFFER_EXPIRED', () => {
    const err = {
      code: 'P2010',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: 'TL001',
            originalMessage: 'OFFER_EXPIRED',
          },
        },
      },
    };
    const mapped = mapDatabaseError(err);
    expect(mapped?.statusCode).toBe(409);
    expect(mapped?.code).toBe('OFFER_EXPIRED');
  });
});
