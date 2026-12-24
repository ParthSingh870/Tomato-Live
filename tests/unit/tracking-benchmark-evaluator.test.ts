import { describe, expect, it } from 'vitest';
import {
  evaluateBenchmarkResult,
  type BenchmarkEvaluationInput,
  type BenchmarkStageEvaluationInput,
} from '../../scripts/benchmark-tracking.js';

function makeValidStage(
  overrides: Partial<BenchmarkStageEvaluationInput> = {},
): BenchmarkStageEvaluationInput {
  return {
    concurrentSubscribers: 100,
    requiredMinDurationMs: 60_000,
    actualSustainedDurationMs: 60_100,
    connectionsAttempted: 100,
    connectionsEstablished: 100,
    expectedLocationDeliveries: 1200,
    observedLocationDeliveries: 1200,
    missingUpdates: 0,
    duplicateEvents: 0,
    unexpectedDisconnects: 0,
    incorrectOrderEvents: 0,
    incorrectRiderEvents: 0,
    incorrectCoordinateEvents: 0,
    ...overrides,
  };
}

function makeValidInput(
  overrides: Partial<BenchmarkEvaluationInput> = {},
): BenchmarkEvaluationInput {
  return {
    setupOk: true,
    unexpectedExits: [],
    cleanupErrors: [],
    devUnchanged: true,
    stages: [makeValidStage()],
    ...overrides,
  };
}

describe('evaluateBenchmarkResult negative controls', () => {
  it('passes when all setup, stage, and cleanup invariants hold', () => {
    const res = evaluateBenchmarkResult(makeValidInput());
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
  });

  it('rejects missing location event', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({
        stages: [makeValidStage({ observedLocationDeliveries: 1199, missingUpdates: 1 })],
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('missing updates'))).toBe(true);
  });

  it('rejects duplicate event', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({
        stages: [makeValidStage({ duplicateEvents: 1 })],
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('duplicate events'))).toBe(true);
  });

  it('rejects incorrect rider event', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({
        stages: [makeValidStage({ incorrectRiderEvents: 1 })],
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('incorrect rider events'))).toBe(true);
  });

  it('rejects incorrect coordinate event', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({
        stages: [makeValidStage({ incorrectCoordinateEvents: 1 })],
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('incorrect coordinate events'))).toBe(true);
  });

  it('rejects incorrect order event', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({
        stages: [makeValidStage({ incorrectOrderEvents: 1 })],
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('incorrect order events'))).toBe(true);
  });

  it('rejects failed setup', () => {
    const res = evaluateBenchmarkResult(makeValidInput({ setupOk: false }));
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('Setup failed'))).toBe(true);
  });

  it('rejects short sustained duration', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({
        stages: [makeValidStage({ actualSustainedDurationMs: 59_500 })],
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('sustained duration'))).toBe(true);
  });

  it('rejects unexpected child process exit', () => {
    const res = evaluateBenchmarkResult(
      makeValidInput({ unexpectedExits: ['api-a:code=1,sig=null'] }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('Unexpected process exits'))).toBe(true);
  });

  it('rejects cleanup failure', () => {
    const res = evaluateBenchmarkResult(makeValidInput({ cleanupErrors: ['Redis cleanup error'] }));
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('Cleanup errors'))).toBe(true);
  });
});
