import { AppError } from '../errors/app-error.js';

export const MAX_ORDER_TOTAL_PAISE = 10_000_000;

/**
 * Convert integer paise to numeric rupees for public API responses.
 */
export function paiseToRupees(paise: number): number {
  if (!Number.isSafeInteger(paise) || paise < 0) {
    throw new AppError({
      statusCode: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Invalid internal monetary amount',
    });
  }
  return Number((paise / 100).toFixed(2));
}

/**
 * Convert numeric rupees (e.g. from future payment webhooks) to integer paise
 * using exact decimal string parsing.
 * Scientific notation and >2 decimal places are rejected rather than rounded.
 */
export function rupeesToPaise(rupees: number): number {
  if (typeof rupees !== 'number' || !Number.isFinite(rupees) || rupees < 0) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Monetary amount must be a non-negative finite number',
    });
  }

  const raw = String(rupees);
  if (/[eE]/.test(raw)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Monetary amount cannot use scientific notation or sub-paise precision',
    });
  }

  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid monetary amount format',
    });
  }

  const wholePart = match[1] ?? '0';
  const fracPart = match[2] ?? '';
  if (fracPart.length > 2) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Monetary amount cannot have more than two decimal places',
    });
  }

  const whole = Number(wholePart);
  const paiseFraction = Number(fracPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(whole)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Monetary amount exceeds safe integer range',
    });
  }

  const totalPaise = whole * 100 + paiseFraction;
  if (!Number.isSafeInteger(totalPaise)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Monetary amount exceeds safe integer range',
    });
  }

  return totalPaise;
}

/**
 * Compute order total in integer paise without floating-point arithmetic.
 */
export function computeOrderTotalPaise(
  lines: ReadonlyArray<{ unitPricePaise: number; quantity: number }>,
): number {
  let totalPaise = 0;

  for (const line of lines) {
    if (!Number.isSafeInteger(line.unitPricePaise) || line.unitPricePaise < 1) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid menu item price',
      });
    }
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid order item quantity',
      });
    }

    const lineTotal = line.unitPricePaise * line.quantity;
    if (!Number.isSafeInteger(lineTotal) || !Number.isSafeInteger(totalPaise + lineTotal)) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Order total exceeds maximum allowed amount',
      });
    }

    totalPaise += lineTotal;
  }

  if (totalPaise < 1 || totalPaise > MAX_ORDER_TOTAL_PAISE) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Order total exceeds maximum allowed amount',
    });
  }

  return totalPaise;
}
