import { randomInt } from 'node:crypto';
import { env } from '../../config/env.js';
import { extractPgError } from '../../shared/database/pg-errors.js';

export type DispatchRetryReason = 'NO_ELIGIBLE_RIDER' | 'RIDER_CONTENTION' | 'LOCATION_UNAVAILABLE';

export interface DispatchPolicyConfig {
  offerTtlMs: number;
  candidateLimit: number;
  noRiderRetryMs: number;
  contentionRetryMs: number;
  locationFailureRetryMs: number;
}

export function getDefaultDispatchPolicyConfig(): DispatchPolicyConfig {
  return {
    offerTtlMs: env.DISPATCH_OFFER_TTL_MS,
    candidateLimit: env.DISPATCH_CANDIDATE_LIMIT,
    noRiderRetryMs: env.DISPATCH_NO_RIDER_RETRY_MS,
    contentionRetryMs: env.DISPATCH_CONTENTION_RETRY_MS,
    locationFailureRetryMs: env.DISPATCH_LOCATION_FAILURE_RETRY_MS,
  };
}

export function computeRetryDelayMs(
  reason: DispatchRetryReason,
  policy: DispatchPolicyConfig,
  jitterFactor = true,
): number {
  let baseMs: number;
  let maxJitterMs: number;

  switch (reason) {
    case 'NO_ELIGIBLE_RIDER':
      baseMs = policy.noRiderRetryMs;
      maxJitterMs = 250;
      break;
    case 'RIDER_CONTENTION':
      baseMs = policy.contentionRetryMs;
      maxJitterMs = 150;
      break;
    case 'LOCATION_UNAVAILABLE':
      baseMs = policy.locationFailureRetryMs;
      maxJitterMs = 500;
      break;
  }

  if (!jitterFactor) {
    return baseMs;
  }
  return baseMs + randomInt(0, maxJitterMs + 1);
}

const TRANSIENT_PG_SQLSTATES = new Set(['40P01', '40001', '55P03']);

export function isTransientPgContentionError(
  err: unknown,
  sqlStates: ReadonlySet<string> = TRANSIENT_PG_SQLSTATES,
): boolean {
  const pg = extractPgError(err);
  return pg.sqlState !== undefined && sqlStates.has(pg.sqlState);
}

export async function withPgContentionRetry<T>(
  operation: () => Promise<T>,
  maxAttempts = 3,
  sqlStates: ReadonlySet<string> = TRANSIENT_PG_SQLSTATES,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await operation();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientPgContentionError(err, sqlStates)) {
        throw err;
      }
      const backoffMs = 15 * attempt + randomInt(0, 35);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
}
