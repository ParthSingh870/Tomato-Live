import { describe, expect, it } from 'vitest';
import { createSeededPrng, parseSimulatorArgs } from '../../scripts/simulator/sim-config.js';
import {
  evaluateScenarioResult,
  type ScenarioEvaluationInput,
} from '../../scripts/simulator/sim-evaluator.js';
import type { HistoricalInvariantReport } from '../../scripts/simulator/sim-invariants.js';
import {
  HttpMetricsCollector,
  readResponseJsonOnce,
  sanitizeAppErrorCode,
  summarizeLatencies,
} from '../../scripts/simulator/sim-metrics.js';

function makePassingInput(
  overrides: Partial<ScenarioEvaluationInput> = {},
): ScenarioEvaluationInput {
  const historical: HistoricalInvariantReport = {
    ok: true,
    liveInvariantsPassed: true,
    historicalDoubleAssignments: 0,
    historicalOverlappingOrderClaims: 0,
    historicalCapacityViolations: 0,
    maxHistoricalRiderLoad: 2,
    duplicateLifecycleEvents: 0,
    lostReadyOrders: 0,
    acceptedAfterExpiryStrictViolations: 0,
    precisionBoundaryEqualities: 0,
    zeroLengthIntervals: 0,
    totalIntervalsChecked: 10,
    violations: [],
  };

  return {
    scenario: 'A',
    durationMs: 12_000,
    timedOut: false,
    setupFailures: 0,
    failedQueueJobs: 0,
    cleanupErrors: [],
    unexpectedProcessExits: [],
    liveSampler: {
      samplesTaken: 5,
      maxObservedTotalLoad: 4,
      sampleErrors: [],
    },
    http: {
      totalRequests: 100,
      successful2xx: 100,
      expected4xx: 0,
      unexpected4xx: 0,
      unexpected5xx: 0,
      networkFailures: 0,
      timeouts: 0,
      requestsPerSecond: 25,
      locationPingAttempts: 20,
      locationPingSuccesses: 20,
      locationPingSuccessRate: 1,
      acceptanceHttpLatencyMs: {
        sampleCount: 10,
        meanMs: 12,
        p50Ms: 11,
        p95Ms: 18,
        p99Ms: 20,
        maxMs: 20,
      },
      lateRejectionHttpLatencyMs: {
        sampleCount: 0,
        meanMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        maxMs: 0,
      },
      serverErrors: {},
    },
    db: {
      ordersCreated: 10,
      ordersPaid: 10,
      ordersAcceptedMilestone: 10,
      ordersReadyMilestone: 10,
      ordersWithFirstOffer: 10,
      ordersAcceptedByRider: 10,
      ordersPickedUpMilestone: 10,
      ordersDelivered: 10,
      ordersCancelled: 0,
      ordersCurrentlyReady: 0,
      ordersWaitingNoActiveClaim: 0,
      totalOffers: 10,
      expiredOffers: 0,
      acceptedOffers: 0,
      completedOffers: 10,
      reassignedOrders: 0,
      maxRiderLoad: 0,
      capacityViolations: 0,
      counterMismatches: 0,
      doubleAssignments: 0,
      measurementErrors: 0,
      firstOfferLatencyMs: {
        sampleCount: 10,
        meanMs: 100,
        p50Ms: 90,
        p95Ms: 150,
        p99Ms: 160,
        maxMs: 160,
      },
      offerAcceptanceLatencyMs: {
        sampleCount: 10,
        meanMs: 50,
        p50Ms: 45,
        p95Ms: 80,
        p99Ms: 90,
        maxMs: 90,
      },
      readyToAcceptedLatencyMs: {
        sampleCount: 10,
        meanMs: 150,
        p50Ms: 135,
        p95Ms: 230,
        p99Ms: 250,
        maxMs: 250,
      },
      reassignmentLatencyMs: {
        sampleCount: 0,
        meanMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        maxMs: 0,
      },
      endToEndDeliveryTimeMs: {
        sampleCount: 10,
        meanMs: 1200,
        p50Ms: 1150,
        p95Ms: 1500,
        p99Ms: 1600,
        maxMs: 1600,
      },
    },
    historical,
    required: {
      minOrdersCreated: 10,
      minOrdersDelivered: 10,
      requireZeroFinalCapacity: true,
    },
    ...overrides,
  };
}

describe('Phase 7D.1 simulator config, metrics, and evaluator', () => {
  it('parses CLI arguments and rejects invalid or removed flags', () => {
    const parsed = parseSimulatorArgs([
      '--scenario',
      'b',
      '--orders',
      '300',
      '--seed',
      '42',
      '--smoke',
    ]);
    expect(parsed).toEqual({
      scenario: 'B',
      orders: 300,
      seed: 42,
      smoke: true,
    });

    expect(() => parseSimulatorArgs(['--unknown', '1'])).toThrow(/Unknown simulator argument/);
    expect(() => parseSimulatorArgs(['--accept-prob', '0.5'])).toThrow(
      /Unknown simulator argument/,
    );
  });

  it('produces deterministic sequences for a given PRNG seed', () => {
    const r1 = createSeededPrng(20261224);
    const r2 = createSeededPrng(20261224);
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()]);
  });

  it('summarizes valid latencies and flags negative or NaN values as measurementErrors', () => {
    const res = summarizeLatencies([10, 20, -5, Number.NaN, 30, 40]);
    expect(res.measurementErrors).toBe(2);
    expect(res.summary.sampleCount).toBe(4);
    expect(res.summary.p50Ms).toBe(20);
    expect(res.summary.maxMs).toBe(40);
  });

  it('passes when all invariants, thresholds, and HTTP checks succeed', () => {
    const result = evaluateScenarioResult(makePassingInput());
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it('negative controls: fails on cleanup errors, unexpected process exits, sampler failures, missing samples, timeouts, incorrect 409 codes, and unexpected late 200s', () => {
    const base = makePassingInput();

    const cleanupFail = evaluateScenarioResult({
      ...base,
      cleanupErrors: ['Redis quit error'],
    });
    expect(cleanupFail.ok).toBe(false);
    expect(cleanupFail.failures).toContain('noCleanupErrors');

    const exitFail = evaluateScenarioResult({
      ...base,
      unexpectedProcessExits: [{ name: 'worker-1', pid: 1234, code: 1, signal: null }],
    });
    expect(exitFail.ok).toBe(false);
    expect(exitFail.failures).toContain('noUnexpectedProcessExits');

    const samplerError = evaluateScenarioResult({
      ...base,
      liveSampler: { samplesTaken: 3, maxObservedTotalLoad: 2, sampleErrors: ['I4 violated'] },
    });
    expect(samplerError.ok).toBe(false);
    expect(samplerError.failures).toContain('noLiveSamplerErrors');

    const missingSamples = evaluateScenarioResult({
      ...base,
      durationMs: 10_000,
      liveSampler: { samplesTaken: 0, maxObservedTotalLoad: 0, sampleErrors: [] },
    });
    expect(missingSamples.ok).toBe(false);
    expect(missingSamples.failures).toContain('liveSamplerSampledWhenLongRunning');

    const timeoutFail = evaluateScenarioResult({
      ...base,
      http: { ...base.http, timeouts: 1, networkFailures: 1 },
    });
    expect(timeoutFail.ok).toBe(false);
    expect(timeoutFail.failures).toContain('noHttpTimeouts');

    const wrong409Code = evaluateScenarioResult({
      ...base,
      required: {
        ...base.required,
        expirationMix: {
          ignoredOffersCount: 2,
          lateAttemptCount: 2,
          late409Count: 2,
          lateOfferExpiredCodeCount: 1, // wrong error code on 1 of 2 409s
          lateUnexpected200Count: 0,
        },
      },
    });
    expect(wrong409Code.ok).toBe(false);
    expect(wrong409Code.failures).toContain('allLate409HaveOfferExpiredCode');

    const unexpectedLate200 = evaluateScenarioResult({
      ...base,
      required: {
        ...base.required,
        expirationMix: {
          ignoredOffersCount: 2,
          lateAttemptCount: 2,
          late409Count: 1,
          lateOfferExpiredCodeCount: 1,
          lateUnexpected200Count: 1, // late acceptance unexpectedly succeeded
        },
      },
    });
    expect(unexpectedLate200.ok).toBe(false);
    expect(unexpectedLate200.failures).toContain('zeroLateUnexpected200');
  });

  it('negative controls: fails on double assignment, capacity violation, unexpected 5xx, historical failure, timeout, or measurement errors', () => {
    const base = makePassingInput();

    const doubleAssign = evaluateScenarioResult({
      ...base,
      db: { ...base.db, doubleAssignments: 1 },
    });
    expect(doubleAssign.ok).toBe(false);
    expect(doubleAssign.failures).toContain('noDoubleAssignments');

    const capViol = evaluateScenarioResult({
      ...base,
      db: { ...base.db, capacityViolations: 1 },
    });
    expect(capViol.ok).toBe(false);
    expect(capViol.failures).toContain('noCapacityViolations');

    const http5xx = evaluateScenarioResult({
      ...base,
      http: { ...base.http, unexpected5xx: 1 },
    });
    expect(http5xx.ok).toBe(false);
    expect(http5xx.failures).toContain('noUnexpectedHttp5xx');

    const histFail = evaluateScenarioResult({
      ...base,
      historical: base.historical ? { ...base.historical, ok: false } : null,
    });
    expect(histFail.ok).toBe(false);
    expect(histFail.failures).toContain('historicalVerified');

    const timedOut = evaluateScenarioResult({ ...base, timedOut: true });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.failures).toContain('notTimedOut');

    const badLatency = evaluateScenarioResult({
      ...base,
      db: { ...base.db, measurementErrors: 1 },
    });
    expect(badLatency.ok).toBe(false);
    expect(badLatency.failures).toContain('noMeasurementErrors');
  });

  describe('Task 1: safe simulator HTTP error diagnostics', () => {
    it('extracts recognized application error codes and rejects unknown/HTML/empty/malformed/secret bodies', async () => {
      expect(
        sanitizeAppErrorCode(
          JSON.stringify({ error: { code: 'DATABASE_CONTENTION', message: 'secret=xyz' } }),
        ),
      ).toBe('DATABASE_CONTENTION');
      expect(sanitizeAppErrorCode('')).toBe('UNPARSEABLE');
      expect(sanitizeAppErrorCode('   ')).toBe('UNPARSEABLE');
      expect(sanitizeAppErrorCode('<html><body>502 Bad Gateway</body></html>')).toBe('UNPARSEABLE');
      expect(sanitizeAppErrorCode('{bad json')).toBe('UNPARSEABLE');
      expect(sanitizeAppErrorCode(JSON.stringify({ error: { code: 'INVALID CODE!' } }))).toBe(
        'UNKNOWN',
      );
      expect(sanitizeAppErrorCode(JSON.stringify({ error: { code: 'SOME_UNLISTED_CODE' } }))).toBe(
        'UNKNOWN',
      );
      expect(
        sanitizeAppErrorCode(
          JSON.stringify({
            error: {
              code: 'INTERNAL_SERVER_ERROR',
              message: 'postgres://user:pass@host/db Bearer eyJhbGciOi.eyJzdWIi.sig',
            },
          }),
        ),
      ).toBe('INTERNAL_SERVER_ERROR');

      // readResponseJsonOnce reads response body strictly once
      const res = new Response(
        JSON.stringify({
          error: { code: 'DATABASE_CONTENTION', message: 'Bearer secret.jwt.tok' },
        }),
        { status: 503 },
      );
      const { json, rawText } = await readResponseJsonOnce(res);
      expect(res.bodyUsed).toBe(true);
      expect(sanitizeAppErrorCode(rawText, json ?? undefined)).toBe('DATABASE_CONTENTION');
    });

    it('keeps unexpected 4xx responses out of serverErrors', () => {
      const collector = new HttpMetricsCollector();
      collector.recordResponse(404, { operation: 'load_menu', errorCode: 'NOT_FOUND' });
      expect(collector.snapshot()).toMatchObject({
        totalRequests: 1,
        unexpected4xx: 1,
        unexpected5xx: 0,
        serverErrors: {},
      });
    });

    it('aggregates serverErrors without double-counting totalRequests or unexpected5xx and ignores 2xx', () => {
      const collector = new HttpMetricsCollector();
      collector.recordResponse(201, { operation: 'create_order' });
      collector.recordResponse(200, { operation: 'payment_webhook' });
      collector.recordResponse(409, {
        operation: 'payment_webhook',
        errorCode: 'DUPLICATE_PAYMENT_EVENT',
        isExpected4xx: true,
      });
      collector.recordResponse(503, {
        operation: 'create_order',
        errorCode: 'DATABASE_CONTENTION',
      });
      collector.recordResponse(503, {
        operation: 'create_order',
        errorCode: 'DATABASE_CONTENTION',
      });
      collector.recordResponse(500, {
        operation: 'payment_webhook',
        errorCode: 'INTERNAL_SERVER_ERROR',
      });

      const snap = collector.snapshot();
      expect(snap.totalRequests).toBe(6);
      expect(snap.successful2xx).toBe(2);
      expect(snap.expected4xx).toBe(1);
      expect(snap.unexpected4xx).toBe(0);
      expect(snap.unexpected5xx).toBe(3);
      expect(snap.serverErrors).toEqual({
        'create_order:503:DATABASE_CONTENTION': 2,
        'payment_webhook:500:INTERNAL_SERVER_ERROR': 1,
      });
    });
  });
});
