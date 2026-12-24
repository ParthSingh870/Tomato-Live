import { AppError } from '../errors/app-error.js';

export interface PgErrorDetails {
  sqlState?: string;
  constraint?: string;
  message?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function isPgSqlState(code: unknown): code is string {
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && !/^P\d{4}$/.test(code);
}

function extractConstraintName(rec: Record<string, unknown>, message?: string): string | undefined {
  const direct = rec['constraint'];
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }
  const constraintObj = asRecord(direct);
  if (constraintObj && typeof constraintObj['index'] === 'string') {
    return constraintObj['index'];
  }
  if (message) {
    const match = /violates (?:check|unique|foreign key) constraint "([^"]+)"/.exec(message);
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Extract PostgreSQL SQLSTATE and constraint metadata from direct pg errors
 * or Prisma 7 driver-adapter wrapped errors, ignoring Prisma Pxxxx wrapper codes.
 */
export function extractPgError(err: unknown): PgErrorDetails {
  let current: unknown = err;

  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    const rec = asRecord(current);
    if (!rec) {
      break;
    }

    const meta = asRecord(rec['meta']);
    const driverError = meta ? asRecord(meta['driverAdapterError']) : null;
    if (driverError) {
      current = driverError['cause'] ?? driverError;
      continue;
    }

    const rawCode = rec['originalCode'] ?? rec['code'];
    if (isPgSqlState(rawCode)) {
      const msgCandidate = rec['originalMessage'] ?? rec['message'];
      const message = typeof msgCandidate === 'string' ? msgCandidate : undefined;
      const constraint = extractConstraintName(rec, message);
      return {
        sqlState: rawCode,
        ...(constraint ? { constraint } : {}),
        ...(message ? { message } : {}),
      };
    }

    if (meta && isPgSqlState(meta['code'])) {
      const message = typeof meta['message'] === 'string' ? meta['message'] : undefined;
      const constraint = extractConstraintName(meta, message);
      return {
        sqlState: meta['code'],
        ...(constraint ? { constraint } : {}),
        ...(message ? { message } : {}),
      };
    }

    current = rec['cause'];
  }

  return {};
}

function extractPrismaError(err: unknown): { code?: string; message?: string } {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    const rec = asRecord(current);
    if (!rec) break;
    const rawCode = rec['code'];
    if (typeof rawCode === 'string' && /^P\d{4}$/.test(rawCode)) {
      const message = typeof rec['message'] === 'string' ? rec['message'] : undefined;
      return {
        code: rawCode,
        ...(message ? { message } : {}),
      };
    }
    current = rec['cause'];
  }
  return {};
}

function isConfirmedTransactionTimeoutMessage(message?: string): boolean {
  if (!message) return false;
  return /timed out|timeout|unable to start a transaction|transaction.*expired/i.test(message);
}

export function mapDatabaseError(err: unknown): AppError | null {
  const pg = extractPgError(err);
  if (!pg.sqlState) {
    const prismaErr = extractPrismaError(err);
    if (prismaErr.code === 'P2024') {
      return new AppError({
        statusCode: 503,
        code: 'DATABASE_CONTENTION',
        message: 'Database connection pool timed out; please retry',
      });
    }
    if (prismaErr.code === 'P2028' && isConfirmedTransactionTimeoutMessage(prismaErr.message)) {
      return new AppError({
        statusCode: 503,
        code: 'DATABASE_CONTENTION',
        message: 'Database transaction timed out; please retry',
      });
    }
    return null;
  }

  switch (pg.sqlState) {
    case 'TL001':
      return new AppError({
        statusCode: 409,
        code: 'OFFER_EXPIRED',
        message: 'Dispatch offer has expired',
      });
    case 'TL002':
      if (pg.message?.includes('OFFER_NOT_YET_EXPIRED')) {
        return new AppError({
          statusCode: 409,
          code: 'OFFER_NOT_YET_EXPIRED',
          message: 'Dispatch offer has not expired yet',
        });
      }
      if (pg.message?.includes('END_REASON_REQUIRED')) {
        return new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Dispatch offer cancellation requires an end reason',
        });
      }
      return new AppError({
        statusCode: 409,
        code: 'INVALID_OFFER_TRANSITION',
        message: 'Dispatch offer state transition is not permitted',
      });
    case 'TL003':
      return new AppError({
        statusCode: 409,
        code: 'ORDER_NOT_DISPATCHABLE',
        message: 'Order is not in a dispatchable state',
      });
    case 'TL004':
      return new AppError({
        statusCode: 409,
        code: 'INVALID_ORDER_TRANSITION',
        message: 'Order state transition is not permitted',
      });
    case 'TL005':
      return new AppError({
        statusCode: 409,
        code: pg.message?.includes('ASSIGNMENT')
          ? 'ASSIGNMENT_REQUIRED'
          : 'INVALID_ORDER_TRANSITION',
        message: 'Order assignment or claim state prevents this transition',
      });
    case 'TL007':
      return new AppError({
        statusCode: 409,
        code: 'INVALID_ORDER_TRANSITION',
        message: 'Payment or refund state regression is not permitted',
      });
    case '23505':
      if (pg.constraint === 'dispatch_offers_one_active_claim_per_order') {
        return new AppError({
          statusCode: 409,
          code: 'ORDER_ALREADY_CLAIMED',
          message: 'Order already has an active dispatch claim',
        });
      }
      return null;
    case '23514':
      if (pg.constraint === 'orders_paid_before_progress') {
        return new AppError({
          statusCode: 409,
          code: 'PAYMENT_REQUIRED',
          message: 'Order must be paid before restaurant acceptance',
        });
      }
      if (pg.constraint === 'riders_capacity_not_exceeded') {
        return new AppError({
          statusCode: 409,
          code: 'RIDER_AT_CAPACITY',
          message: 'Rider has reached maximum concurrent capacity',
        });
      }
      return new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Request violates database validation constraints',
      });
    case '40P01':
    case '55P03':
    case '40001':
      return new AppError({
        statusCode: 503,
        code: 'DATABASE_CONTENTION',
        message: 'Temporary database lock contention; please retry',
      });
    case '57014':
      if (pg.message && /statement timeout|lock timeout/i.test(pg.message)) {
        return new AppError({
          statusCode: 503,
          code: 'DATABASE_CONTENTION',
          message: 'Database statement timed out; please retry',
        });
      }
      return null;
    default:
      return null;
  }
}
