import type { DatabaseLifecycleMetrics, HttpMetricsSnapshot } from './sim-metrics.js';
import type { HistoricalInvariantReport } from './sim-invariants.js';

export interface UnexpectedProcessExit {
  name: string;
  pid: number | undefined;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ExpirationMixEvaluationInput {
  ignoredOffersCount: number;
  lateAttemptCount: number;
  late409Count: number;
  lateOfferExpiredCodeCount: number;
  lateUnexpected200Count: number;
}

export interface ScenarioEvaluationInput {
  scenario: string;
  durationMs: number;
  timedOut: boolean;
  setupFailures: number;
  failedQueueJobs: number;
  cleanupErrors: string[];
  unexpectedProcessExits: UnexpectedProcessExit[];
  liveSampler: {
    samplesTaken: number;
    maxObservedTotalLoad: number;
    sampleErrors: string[];
  };
  http: HttpMetricsSnapshot;
  db: DatabaseLifecycleMetrics;
  historical: HistoricalInvariantReport | null;
  required: {
    minOrdersCreated?: number;
    minOrdersPaid?: number;
    minOrdersReady?: number;
    minOrdersOffered?: number;
    minOrdersDelivered?: number;
    maxWaitingReadyAfterDrain?: number;
    minExpiredOffers?: number;
    minExpected4xx?: number;
    minReassignedOrders?: number;
    requireZeroFinalCapacity?: boolean;
    expirationMix?: ExpirationMixEvaluationInput;
    extraChecks?: Record<string, boolean>;
  };
}

export interface ScenarioEvaluationResult {
  ok: boolean;
  failures: string[];
  checks: Record<string, boolean>;
}

export function evaluateScenarioResult(input: ScenarioEvaluationInput): ScenarioEvaluationResult {
  const checks: Record<string, boolean> = {
    notTimedOut: !input.timedOut,
    noSetupFailures: input.setupFailures === 0,
    noUnexpectedHttp4xx: input.http.unexpected4xx === 0,
    noUnexpectedHttp5xx: input.http.unexpected5xx === 0,
    noNetworkFailures: input.http.networkFailures === 0,
    noHttpTimeouts: input.http.timeouts === 0,
    noFailedQueueJobs: input.failedQueueJobs === 0,
    noCleanupErrors: input.cleanupErrors.length === 0,
    noUnexpectedProcessExits: input.unexpectedProcessExits.length === 0,
    noLiveSamplerErrors: input.liveSampler.sampleErrors.length === 0,
    liveSamplerSampledWhenLongRunning:
      input.durationMs <= 5_000 || input.liveSampler.samplesTaken >= 1,
    noDoubleAssignments: input.db.doubleAssignments === 0,
    noCapacityViolations: input.db.capacityViolations === 0,
    noCounterMismatches: input.db.counterMismatches === 0,
    noMeasurementErrors: input.db.measurementErrors === 0,
    historicalVerified: input.historical !== null && input.historical.ok,
  };

  if (input.required.minOrdersCreated !== undefined) {
    checks['minOrdersCreated'] = input.db.ordersCreated >= input.required.minOrdersCreated;
  }
  if (input.required.minOrdersPaid !== undefined) {
    checks['minOrdersPaid'] = input.db.ordersPaid >= input.required.minOrdersPaid;
  }
  if (input.required.minOrdersReady !== undefined) {
    checks['minOrdersReady'] = input.db.ordersReadyMilestone >= input.required.minOrdersReady;
  }
  if (input.required.minOrdersOffered !== undefined) {
    checks['minOrdersOffered'] = input.db.ordersWithFirstOffer >= input.required.minOrdersOffered;
  }
  if (input.required.minOrdersDelivered !== undefined) {
    checks['minOrdersDelivered'] = input.db.ordersDelivered >= input.required.minOrdersDelivered;
  }
  if (input.required.maxWaitingReadyAfterDrain !== undefined) {
    checks['maxWaitingReadyAfterDrain'] =
      input.db.ordersWaitingNoActiveClaim <= input.required.maxWaitingReadyAfterDrain;
  }
  if (input.required.minExpiredOffers !== undefined) {
    checks['minExpiredOffers'] = input.db.expiredOffers >= input.required.minExpiredOffers;
  }
  if (input.required.minExpected4xx !== undefined) {
    checks['minExpected4xx'] = input.http.expected4xx >= input.required.minExpected4xx;
  }
  if (input.required.minReassignedOrders !== undefined) {
    checks['minReassignedOrders'] = input.db.reassignedOrders >= input.required.minReassignedOrders;
  }
  if (input.required.requireZeroFinalCapacity) {
    checks['zeroFinalCapacity'] = input.db.acceptedOffers === 0 && input.db.maxRiderLoad === 0;
  }
  if (input.required.expirationMix) {
    const mix = input.required.expirationMix;
    checks['minIgnoredOffers'] = mix.ignoredOffersCount >= 1;
    checks['minLateAttempts'] = mix.lateAttemptCount >= 1;
    checks['zeroLateUnexpected200'] = mix.lateUnexpected200Count === 0;
    checks['allLateAttemptsGot409'] = mix.late409Count === mix.lateAttemptCount;
    checks['allLate409HaveOfferExpiredCode'] =
      mix.lateOfferExpiredCodeCount === mix.lateAttemptCount;
  }
  if (input.required.extraChecks) {
    for (const [k, v] of Object.entries(input.required.extraChecks)) {
      checks[k] = v;
    }
  }

  const failures = Object.entries(checks)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);

  return {
    ok: failures.length === 0,
    failures,
    checks,
  };
}
