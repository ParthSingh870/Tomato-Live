import type { Client } from 'pg';
import { assertAllInvariantsHold } from '../../tests/database/helpers/invariants.js';

export interface HistoricalInvariantReport {
  ok: boolean;
  liveInvariantsPassed: boolean;
  historicalDoubleAssignments: number;
  historicalOverlappingOrderClaims: number;
  historicalCapacityViolations: number;
  maxHistoricalRiderLoad: number;
  duplicateLifecycleEvents: number;
  lostReadyOrders: number;
  acceptedAfterExpiryStrictViolations: number;
  precisionBoundaryEqualities: number;
  zeroLengthIntervals: number;
  totalIntervalsChecked: number;
  violations: string[];
}

export interface LiveSamplerHandle {
  stop: () => Promise<void>;
  getStats: () => {
    samplesTaken: number;
    maxObservedTotalLoad: number;
    sampleErrors: string[];
  };
}

export function startLiveInvariantSampler(dbClient: Client, intervalMs = 2_000): LiveSamplerHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let samplesTaken = 0;
  let maxObservedTotalLoad = 0;
  const sampleErrors: string[] = [];

  const isStopped = (): boolean => stopped;

  const tick = async () => {
    if (isStopped()) return;
    try {
      await assertAllInvariantsHold(dbClient);
      const res = await dbClient.query<{ total_load: string }>(
        `SELECT COALESCE(SUM(reserved + active_load), 0)::text AS total_load FROM riders`,
      );
      const load = Number(res.rows[0]?.total_load ?? 0);
      if (load > maxObservedTotalLoad) {
        maxObservedTotalLoad = load;
      }
      samplesTaken += 1;
    } catch (err) {
      sampleErrors.push(err instanceof Error ? err.message : 'Live sampler error');
    } finally {
      if (!isStopped()) {
        timer = setTimeout(() => {
          inFlight = tick();
        }, intervalMs);
        timer.unref();
      }
    }
  };

  timer = setTimeout(() => {
    inFlight = tick();
  }, intervalMs);
  timer.unref();

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },
    getStats() {
      return { samplesTaken, maxObservedTotalLoad, sampleErrors: [...sampleErrors] };
    },
  };
}

export async function verifyHistoricalInvariants(
  dbClient: Client,
): Promise<HistoricalInvariantReport> {
  const violations: string[] = [];

  let liveInvariantsPassed = true;
  try {
    await assertAllInvariantsHold(dbClient);
  } catch (err) {
    liveInvariantsPassed = false;
    violations.push(err instanceof Error ? err.message : 'Live invariant failure');
  }

  // Historical double assignment (distinct from active claims)
  const histDouble = await dbClient.query<{ cnt: string }>(`
    SELECT COUNT(*)::text AS cnt
    FROM (
      SELECT order_id
      FROM dispatch_offers
      WHERE accepted_at IS NOT NULL OR status IN ('ACCEPTED', 'COMPLETED')
      GROUP BY order_id
      HAVING COUNT(*) > 1
    ) s
  `);
  const historicalDoubleAssignments = Number(histDouble.rows[0]?.cnt ?? 0);
  if (historicalDoubleAssignments > 0) {
    violations.push(`historicalDoubleAssignments=${String(historicalDoubleAssignments)}`);
  }

  // Duplicate lifecycle events per order
  const dupEvents = await dbClient.query<{ cnt: string }>(`
    SELECT COUNT(*)::text AS cnt
    FROM (
      SELECT order_id, type
      FROM order_events
      WHERE type IN (
        'ORDER_CREATED', 'ORDER_ACCEPTED', 'ORDER_READY',
        'OFFER_ACCEPTED', 'ORDER_PICKED_UP', 'ORDER_DELIVERED'
      )
      GROUP BY order_id, type
      HAVING COUNT(*) > 1
    ) e
  `);
  const duplicateLifecycleEvents = Number(dupEvents.rows[0]?.cnt ?? 0);
  if (duplicateLifecycleEvents > 0) {
    violations.push(`duplicateLifecycleEvents=${String(duplicateLifecycleEvents)}`);
  }

  // Lost READY orders (READY with no active claim and next_dispatch_at IS NULL)
  const lostReady = await dbClient.query<{ cnt: string }>(`
    SELECT COUNT(*)::text AS cnt
    FROM orders o
    WHERE o.status = 'READY'
      AND o.next_dispatch_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE)
  `);
  const lostReadyOrders = Number(lostReady.rows[0]?.cnt ?? 0);
  if (lostReadyOrders > 0) {
    violations.push(`lostReadyOrders=${String(lostReadyOrders)}`);
  }

  // Timestamp precision boundary check: reject accepted_at > expires_at; report equality separately
  const tsChecks = await dbClient.query<{ strict_gt: string; eq_cnt: string }>(`
    SELECT
      COUNT(*) FILTER (WHERE accepted_at IS NOT NULL AND accepted_at > expires_at)::text AS strict_gt,
      COUNT(*) FILTER (WHERE accepted_at IS NOT NULL AND accepted_at = expires_at)::text AS eq_cnt
    FROM dispatch_offers
  `);
  const acceptedAfterExpiryStrictViolations = Number(tsChecks.rows[0]?.strict_gt ?? 0);
  const precisionBoundaryEqualities = Number(tsChecks.rows[0]?.eq_cnt ?? 0);
  if (acceptedAfterExpiryStrictViolations > 0) {
    violations.push(
      `acceptedAfterExpiryStrictViolations=${String(acceptedAfterExpiryStrictViolations)}`,
    );
  }

  // Reconstruct per-rider reservation intervals (offered_at .. ended_at)
  // Process releases (-1) before acquisitions (+1) at equal stored timestamps; handle zero-length intervals
  const riderCaps = await dbClient.query<{ id: string; capacity: number }>(
    `SELECT id, capacity FROM riders`,
  );
  const capByRider = new Map(riderCaps.rows.map((r) => [r.id.toLowerCase(), r.capacity]));

  const offerIntervals = await dbClient.query<{
    order_id: string;
    rider_id: string;
    start_ms: number;
    end_ms: number | null;
  }>(`
    SELECT
      order_id,
      rider_id,
      (EXTRACT(EPOCH FROM offered_at) * 1000)::double precision AS start_ms,
      CASE
        WHEN ended_at IS NOT NULL THEN (EXTRACT(EPOCH FROM ended_at) * 1000)::double precision
        WHEN holds_slot IS TRUE THEN NULL
        ELSE (EXTRACT(EPOCH FROM COALESCE(ended_at, offered_at)) * 1000)::double precision
      END AS end_ms
    FROM dispatch_offers
  `);

  let zeroLengthIntervals = 0;
  const eventsByRider = new Map<string, Array<{ ts: number; delta: number }>>();
  const intervalsByOrder = new Map<string, Array<{ startMs: number; endMs: number | null }>>();

  for (const row of offerIntervals.rows) {
    const rid = row.rider_id.toLowerCase();
    const oid = row.order_id.toLowerCase();
    if (row.end_ms !== null && row.end_ms === row.start_ms) {
      zeroLengthIntervals += 1;
      continue;
    }
    const orderList = intervalsByOrder.get(oid) ?? [];
    orderList.push({ startMs: row.start_ms, endMs: row.end_ms });
    intervalsByOrder.set(oid, orderList);

    const list = eventsByRider.get(rid) ?? [];
    list.push({ ts: row.start_ms, delta: 1 });
    if (row.end_ms !== null) {
      list.push({ ts: row.end_ms, delta: -1 });
    }
    eventsByRider.set(rid, list);
  }

  let historicalOverlappingOrderClaims = 0;
  for (const intervals of intervalsByOrder.values()) {
    intervals.sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < intervals.length; i += 1) {
      const prev = intervals[i - 1];
      const curr = intervals[i];
      if (!prev || !curr) continue;
      // Half-open [offered_at, ended_at): overlap if prev has no end or curr starts before prev ends
      if (prev.endMs === null || curr.startMs < prev.endMs) {
        historicalOverlappingOrderClaims += 1;
      }
    }
  }
  if (historicalOverlappingOrderClaims > 0) {
    violations.push(`historicalOverlappingOrderClaims=${String(historicalOverlappingOrderClaims)}`);
  }

  let historicalCapacityViolations = 0;
  let maxHistoricalRiderLoad = 0;

  for (const [rid, events] of eventsByRider.entries()) {
    events.sort((a, b) => a.ts - b.ts || a.delta - b.delta); // -1 (release) before +1 (acquire) at equal ts
    let running = 0;
    const cap = capByRider.get(rid) ?? 0;
    for (const ev of events) {
      running += ev.delta;
      if (running > maxHistoricalRiderLoad) {
        maxHistoricalRiderLoad = running;
      }
      if (running > cap || running < 0) {
        historicalCapacityViolations += 1;
      }
    }
  }
  if (historicalCapacityViolations > 0) {
    violations.push(`historicalCapacityViolations=${String(historicalCapacityViolations)}`);
  }

  return {
    ok: violations.length === 0,
    liveInvariantsPassed,
    historicalDoubleAssignments,
    historicalOverlappingOrderClaims,
    historicalCapacityViolations,
    maxHistoricalRiderLoad,
    duplicateLifecycleEvents,
    lostReadyOrders,
    acceptedAfterExpiryStrictViolations,
    precisionBoundaryEqualities,
    zeroLengthIntervals,
    totalIntervalsChecked: offerIntervals.rows.length,
    violations,
  };
}
