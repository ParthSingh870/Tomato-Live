import type { Client } from 'pg';

export interface LatencySummary {
  sampleCount: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface HttpMetricsSnapshot {
  totalRequests: number;
  successful2xx: number;
  expected4xx: number;
  unexpected4xx: number;
  unexpected5xx: number;
  networkFailures: number;
  timeouts: number;
  requestsPerSecond: number;
  locationPingAttempts: number;
  locationPingSuccesses: number;
  locationPingSuccessRate: number;
  acceptanceHttpLatencyMs: LatencySummary;
  lateRejectionHttpLatencyMs: LatencySummary;
  serverErrors: Record<string, number>;
}

export const RECOGNIZED_APP_ERROR_CODES: ReadonlySet<string> = new Set([
  'ALREADY_PAID',
  'AMBIGUOUS_MENU_ITEM',
  'AMOUNT_MISMATCH',
  'ASSIGNMENT_REQUIRED',
  'DATABASE_CONTENTION',
  'DATABASE_UNAVAILABLE',
  'DUPLICATE_PAYMENT_EVENT',
  'FORBIDDEN',
  'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_KEY_REQUIRED',
  'INTERNAL_SERVER_ERROR',
  'INVALID_CREDENTIALS',
  'INVALID_JSON',
  'INVALID_OFFER_TRANSITION',
  'INVALID_ORDER_TRANSITION',
  'INVALID_SIGNATURE',
  'INVALID_TOKEN',
  'LOCATION_SERVICE_UNAVAILABLE',
  'MENU_ITEM_NOT_FOUND',
  'MENU_ITEM_UNAVAILABLE',
  'NOT_FOUND',
  'OFFER_EXPIRED',
  'OFFER_NOT_ACTIVE',
  'OFFER_NOT_FOUND',
  'OFFER_NOT_YET_EXPIRED',
  'ORDER_ALREADY_CLAIMED',
  'ORDER_NOT_DISPATCHABLE',
  'ORDER_NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'PAYMENT_EVENT_CONFLICT',
  'PAYMENT_REQUIRED',
  'RATE_LIMIT_EXCEEDED',
  'RESTAURANT_NOT_FOUND',
  'RIDER_AT_CAPACITY',
  'RIDER_NOT_FOUND',
  'RIDER_SEARCH_SCAN_LIMIT_REACHED',
  'TOKEN_EXPIRED',
  'UNAUTHORIZED',
  'UNSUPPORTED_CONTENT_ENCODING',
  'UNSUPPORTED_EVENT_TYPE',
  'UNSUPPORTED_FUNCTION_CALL',
  'VALIDATION_ERROR',
]);

export function sanitizeAppErrorCode(
  rawBody: string | null | undefined,
  parsedJson?: unknown,
): string {
  let obj: unknown = parsedJson;
  if (obj === undefined) {
    if (typeof rawBody !== 'string') return 'UNPARSEABLE';
    const trimmed = rawBody.trim();
    if (!trimmed || trimmed.startsWith('<')) return 'UNPARSEABLE';
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return 'UNPARSEABLE';
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return 'UNPARSEABLE';
  }
  const errObj = (obj as { error?: unknown }).error;
  if (!errObj || typeof errObj !== 'object' || Array.isArray(errObj)) {
    return 'UNKNOWN';
  }
  const rawCode = (errObj as { code?: unknown }).code;
  if (typeof rawCode !== 'string') {
    return 'UNKNOWN';
  }
  const normalized = rawCode.trim().toUpperCase();
  if (!normalized || !/^[A-Z0-9_]+$/.test(normalized)) {
    return 'UNKNOWN';
  }
  return RECOGNIZED_APP_ERROR_CODES.has(normalized) ? normalized : 'UNKNOWN';
}

export async function readResponseJsonOnce(
  res: Response,
): Promise<{ json: unknown; rawText: string }> {
  const rawText = await res.text();
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.startsWith('<')) {
    return { json: null, rawText };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return { json: parsed, rawText };
  } catch {
    return { json: null, rawText };
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

export function summarizeLatencies(values: ReadonlyArray<number>): {
  summary: LatencySummary;
  measurementErrors: number;
} {
  let measurementErrors = 0;
  const valid: number[] = [];
  for (const v of values) {
    if (!Number.isFinite(v) || v < 0) {
      measurementErrors += 1;
    } else {
      valid.push(v);
    }
  }
  valid.sort((a, b) => a - b);
  const sum = valid.reduce((a, b) => a + b, 0);
  return {
    measurementErrors,
    summary: {
      sampleCount: valid.length,
      meanMs: valid.length === 0 ? 0 : Number((sum / valid.length).toFixed(2)),
      p50Ms: percentile(valid, 0.5),
      p95Ms: percentile(valid, 0.95),
      p99Ms: percentile(valid, 0.99),
      maxMs: Number((valid[valid.length - 1] ?? 0).toFixed(2)),
    },
  };
}

export class HttpMetricsCollector {
  private totalRequests = 0;
  private successful2xx = 0;
  private expected4xx = 0;
  private unexpected4xx = 0;
  private unexpected5xx = 0;
  private networkFailures = 0;
  private timeouts = 0;
  private locationPingAttempts = 0;
  private locationPingSuccesses = 0;
  private readonly acceptLatenciesMs: number[] = [];
  private readonly lateRejectionLatenciesMs: number[] = [];
  private readonly serverErrors = new Map<string, number>();
  private readonly startedAtMs = performance.now();

  public recordResponse(
    status: number,
    options: {
      operation?: string | undefined;
      errorCode?: string | undefined;
      isExpected4xx?: boolean | undefined;
      isLocationPing?: boolean | undefined;
      acceptLatencyMs?: number | undefined;
      lateRejectionLatencyMs?: number | undefined;
    } = {},
  ): void {
    this.totalRequests += 1;
    if (options.isLocationPing) {
      this.locationPingAttempts += 1;
    }
    if (status >= 200 && status < 300) {
      this.successful2xx += 1;
      if (options.isLocationPing) {
        this.locationPingSuccesses += 1;
      }
    } else if (status >= 400 && status < 500) {
      if (options.isExpected4xx) {
        this.expected4xx += 1;
      } else {
        this.unexpected4xx += 1;
      }
    } else if (status >= 500) {
      this.unexpected5xx += 1;
      const op = (options.operation ?? 'unknown_op').replace(/[^a-zA-Z0-9_-]/g, '_');
      const code = options.errorCode ?? 'UNKNOWN';
      const key = `${op}:${String(status)}:${code}`;
      this.serverErrors.set(key, (this.serverErrors.get(key) ?? 0) + 1);
    }
    if (options.acceptLatencyMs !== undefined) {
      this.acceptLatenciesMs.push(options.acceptLatencyMs);
    }
    if (options.lateRejectionLatencyMs !== undefined) {
      this.lateRejectionLatenciesMs.push(options.lateRejectionLatencyMs);
    }
  }

  public recordNetworkFailure(isLocationPing = false, isTimeout = false): void {
    this.totalRequests += 1;
    this.networkFailures += 1;
    if (isTimeout) {
      this.timeouts += 1;
    }
    if (isLocationPing) {
      this.locationPingAttempts += 1;
    }
  }

  public snapshot(): HttpMetricsSnapshot {
    const elapsedSec = Math.max(0.001, (performance.now() - this.startedAtMs) / 1000);
    const { summary } = summarizeLatencies(this.acceptLatenciesMs);
    const lateSummary = summarizeLatencies(this.lateRejectionLatenciesMs).summary;
    return {
      totalRequests: this.totalRequests,
      successful2xx: this.successful2xx,
      expected4xx: this.expected4xx,
      unexpected4xx: this.unexpected4xx,
      unexpected5xx: this.unexpected5xx,
      networkFailures: this.networkFailures,
      timeouts: this.timeouts,
      requestsPerSecond: Number((this.totalRequests / elapsedSec).toFixed(2)),
      locationPingAttempts: this.locationPingAttempts,
      locationPingSuccesses: this.locationPingSuccesses,
      locationPingSuccessRate:
        this.locationPingAttempts === 0
          ? 1
          : Number((this.locationPingSuccesses / this.locationPingAttempts).toFixed(4)),
      acceptanceHttpLatencyMs: summary,
      lateRejectionHttpLatencyMs: lateSummary,
      serverErrors: Object.fromEntries(this.serverErrors.entries()),
    };
  }
}

export interface DatabaseLifecycleMetrics {
  ordersCreated: number;
  ordersPaid: number;
  ordersAcceptedMilestone: number;
  ordersReadyMilestone: number;
  ordersWithFirstOffer: number;
  ordersAcceptedByRider: number;
  ordersPickedUpMilestone: number;
  ordersDelivered: number;
  ordersCancelled: number;
  ordersCurrentlyReady: number;
  ordersWaitingNoActiveClaim: number;
  totalOffers: number;
  expiredOffers: number;
  acceptedOffers: number;
  completedOffers: number;
  reassignedOrders: number;
  maxRiderLoad: number;
  capacityViolations: number;
  counterMismatches: number;
  doubleAssignments: number;
  measurementErrors: number;
  firstOfferLatencyMs: LatencySummary;
  offerAcceptanceLatencyMs: LatencySummary;
  readyToAcceptedLatencyMs: LatencySummary;
  reassignmentLatencyMs: LatencySummary;
  endToEndDeliveryTimeMs: LatencySummary;
}

export async function collectDatabaseMetrics(dbClient: Client): Promise<DatabaseLifecycleMetrics> {
  const counts = await dbClient.query<{
    orders_created: string;
    orders_paid: string;
    orders_accepted_m: string;
    orders_ready_m: string;
    orders_first_offer: string;
    orders_rider_accepted: string;
    orders_picked_up_m: string;
    orders_delivered: string;
    orders_cancelled: string;
    orders_cur_ready: string;
    orders_waiting: string;
    total_offers: string;
    expired_offers: string;
    accepted_offers: string;
    completed_offers: string;
    reassigned_orders: string;
    max_rider_load: string;
    cap_violations: string;
    reserved_mismatches: string;
    active_load_mismatches: string;
    double_assignments: string;
  }>(`
    SELECT
      (SELECT COUNT(*)::text FROM orders) AS orders_created,
      (SELECT COUNT(*)::text FROM orders WHERE payment_status = 'SUCCEEDED') AS orders_paid,
      (SELECT COUNT(*)::text FROM orders WHERE accepted_at IS NOT NULL) AS orders_accepted_m,
      (SELECT COUNT(*)::text FROM orders WHERE ready_at IS NOT NULL) AS orders_ready_m,
      (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers) AS orders_first_offer,
      (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers WHERE accepted_at IS NOT NULL) AS orders_rider_accepted,
      (SELECT COUNT(*)::text FROM orders WHERE picked_up_at IS NOT NULL) AS orders_picked_up_m,
      (SELECT COUNT(*)::text FROM orders WHERE status = 'DELIVERED') AS orders_delivered,
      (SELECT COUNT(*)::text FROM orders WHERE status = 'CANCELLED') AS orders_cancelled,
      (SELECT COUNT(*)::text FROM orders WHERE status = 'READY') AS orders_cur_ready,
      (SELECT COUNT(*)::text FROM orders o WHERE o.status = 'READY' AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE)) AS orders_waiting,
      (SELECT COUNT(*)::text FROM dispatch_offers) AS total_offers,
      (SELECT COUNT(*)::text FROM dispatch_offers WHERE status = 'EXPIRED') AS expired_offers,
      (SELECT COUNT(*)::text FROM dispatch_offers WHERE status = 'ACCEPTED') AS accepted_offers,
      (SELECT COUNT(*)::text FROM dispatch_offers WHERE status = 'COMPLETED') AS completed_offers,
      (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers WHERE dispatch_round > 0) AS reassigned_orders,
      (SELECT COALESCE(MAX(reserved + active_load), 0)::text FROM riders) AS max_rider_load,
      (SELECT COUNT(*)::text FROM riders WHERE reserved + active_load > capacity) AS cap_violations,
      (SELECT COUNT(*)::text FROM riders r WHERE r.reserved <> (SELECT COUNT(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'PENDING')) AS reserved_mismatches,
      (SELECT COUNT(*)::text FROM riders r WHERE r.active_load <> (SELECT COUNT(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'ACCEPTED')) AS active_load_mismatches,
      (SELECT COUNT(*)::text FROM (SELECT order_id FROM dispatch_offers WHERE accepted_at IS NOT NULL GROUP BY order_id HAVING COUNT(*) > 1) s) AS double_assignments
  `);

  const c = counts.rows[0];
  if (!c) throw new Error('Failed to query database metrics');

  const firstOfferRows = await dbClient.query<{ ms: number }>(`
    SELECT (EXTRACT(EPOCH FROM (MIN(d.offered_at) - o.ready_at)) * 1000)::double precision AS ms
    FROM orders o
    JOIN dispatch_offers d ON d.order_id = o.id
    WHERE o.ready_at IS NOT NULL
    GROUP BY o.id, o.ready_at
  `);
  const acceptRows = await dbClient.query<{ ms: number }>(`
    SELECT (EXTRACT(EPOCH FROM (accepted_at - offered_at)) * 1000)::double precision AS ms
    FROM dispatch_offers
    WHERE accepted_at IS NOT NULL
  `);
  const readyToAcceptedRows = await dbClient.query<{ ms: number }>(`
    SELECT (EXTRACT(EPOCH FROM (d.accepted_at - o.ready_at)) * 1000)::double precision AS ms
    FROM dispatch_offers d
    JOIN orders o ON o.id = d.order_id
    WHERE d.accepted_at IS NOT NULL AND o.ready_at IS NOT NULL
  `);
  const reassignRows = await dbClient.query<{ ms: number }>(`
    SELECT (EXTRACT(EPOCH FROM (d2.offered_at - d1.ended_at)) * 1000)::double precision AS ms
    FROM dispatch_offers d1
    JOIN dispatch_offers d2
      ON d2.order_id = d1.order_id
     AND d2.dispatch_round = d1.dispatch_round + 1
    WHERE d1.status = 'EXPIRED' AND d1.ended_at IS NOT NULL
  `);
  const e2eRows = await dbClient.query<{ ms: number }>(`
    SELECT (EXTRACT(EPOCH FROM (delivered_at - ready_at)) * 1000)::double precision AS ms
    FROM orders
    WHERE status = 'DELIVERED' AND ready_at IS NOT NULL AND delivered_at IS NOT NULL
  `);

  const fo = summarizeLatencies(firstOfferRows.rows.map((r) => r.ms));
  const acc = summarizeLatencies(acceptRows.rows.map((r) => r.ms));
  const rta = summarizeLatencies(readyToAcceptedRows.rows.map((r) => r.ms));
  const rea = summarizeLatencies(reassignRows.rows.map((r) => r.ms));
  const e2e = summarizeLatencies(e2eRows.rows.map((r) => r.ms));

  return {
    ordersCreated: Number(c.orders_created),
    ordersPaid: Number(c.orders_paid),
    ordersAcceptedMilestone: Number(c.orders_accepted_m),
    ordersReadyMilestone: Number(c.orders_ready_m),
    ordersWithFirstOffer: Number(c.orders_first_offer),
    ordersAcceptedByRider: Number(c.orders_rider_accepted),
    ordersPickedUpMilestone: Number(c.orders_picked_up_m),
    ordersDelivered: Number(c.orders_delivered),
    ordersCancelled: Number(c.orders_cancelled),
    ordersCurrentlyReady: Number(c.orders_cur_ready),
    ordersWaitingNoActiveClaim: Number(c.orders_waiting),
    totalOffers: Number(c.total_offers),
    expiredOffers: Number(c.expired_offers),
    acceptedOffers: Number(c.accepted_offers),
    completedOffers: Number(c.completed_offers),
    reassignedOrders: Number(c.reassigned_orders),
    maxRiderLoad: Number(c.max_rider_load),
    capacityViolations: Number(c.cap_violations),
    counterMismatches: Number(c.reserved_mismatches) + Number(c.active_load_mismatches),
    doubleAssignments: Number(c.double_assignments),
    measurementErrors:
      fo.measurementErrors +
      acc.measurementErrors +
      rta.measurementErrors +
      rea.measurementErrors +
      e2e.measurementErrors,
    firstOfferLatencyMs: fo.summary,
    offerAcceptanceLatencyMs: acc.summary,
    readyToAcceptedLatencyMs: rta.summary,
    reassignmentLatencyMs: rea.summary,
    endToEndDeliveryTimeMs: e2e.summary,
  };
}
