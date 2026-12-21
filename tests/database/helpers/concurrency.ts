import type { Client } from 'pg';

export interface Barrier {
  arrive: () => Promise<void>;
}

export function createBarrier(count: number): Barrier {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    async arrive(): Promise<void> {
      arrived += 1;
      if (arrived >= count) {
        release();
      }
      await gate;
    },
  };
}

export async function waitUntilWaitingOnLock(
  probeClient: Client,
  targetPid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await probeClient.query<{ waiting: boolean }>(
      `SELECT (wait_event_type = 'Lock') AS waiting
       FROM pg_stat_activity
       WHERE pid = $1`,
      [targetPid],
    );
    if (res.rows[0]?.waiting === true) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for PID ${String(targetPid)} to block on a lock`);
}

export interface RetryStats {
  attempts: number;
  deadlocks: number;
  lockTimeouts: number;
}

const RETRYABLE_SQLSTATES = new Set(['40P01', '55P03', '40001']);

export async function withDeadlockRetry<T>(
  fn: () => Promise<T>,
  stats: RetryStats,
  maxAttempts = 3,
): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    stats.attempts += 1;
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '40P01') stats.deadlocks += 1;
      if (code === '55P03') stats.lockTimeouts += 1;

      if (!code || !RETRYABLE_SQLSTATES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      const jitterMs = 20 + ((attempt * 37) % 60);
      await new Promise((r) => setTimeout(r, jitterMs));
    }
  }
  throw new Error('Unreachable');
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}
