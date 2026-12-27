import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  type HttpMetricsCollector,
  readResponseJsonOnce,
  sanitizeAppErrorCode,
} from './sim-metrics.js';

export interface SimActor {
  id: string;
  token: string;
}

export interface SimSetupFailure {
  step: string;
  index: number;
  status: number;
  detail: string;
}

export interface MenuCacheItem {
  id: string;
  price: number;
}

export type RiderBehaviorMode = 'normal' | 'holdDelivery' | 'expirationMix';

export interface RiderAgentTimings {
  acceptReactionMinMs: number;
  acceptReactionMaxMs: number;
  pickupDelayMinMs: number;
  pickupDelayMaxMs: number;
  deliveryDelayMinMs: number;
  deliveryDelayMaxMs: number;
}

export const DEFAULT_COMPRESSED_TIMINGS: RiderAgentTimings = {
  acceptReactionMinMs: 500,
  acceptReactionMaxMs: 3_000,
  pickupDelayMinMs: 2_000,
  pickupDelayMaxMs: 4_500,
  deliveryDelayMinMs: 3_000,
  deliveryDelayMaxMs: 6_500,
};

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

const HTTP_REQUEST_TIMEOUT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(rng: () => number, minMs: number, maxMs: number): number {
  return Math.round(minMs + rng() * Math.max(0, maxMs - minMs));
}

export async function createEvaluationActors(
  baseUrl: string,
  counts: { riders: number; restaurants: number; customers: number; capacity: number },
  metrics: HttpMetricsCollector,
): Promise<{
  riders: Array<SimActor & { capacity: number }>;
  restaurants: SimActor[];
  customers: SimActor[];
}> {
  const res = await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: counts.riders,
      restaurants: counts.restaurants,
      customers: counts.customers,
      near: { lat: 25.61, lng: 85.12 },
      rider_capacity: counts.capacity,
    }),
  });
  const { json: rawBody, rawText } = await readResponseJsonOnce(res);
  const body = rawBody as {
    riders: Array<SimActor & { capacity: number }>;
    restaurants: SimActor[];
    customers: SimActor[];
  } | null;
  metrics.recordResponse(res.status, {
    operation: 'eval_actors',
    errorCode: res.status >= 400 ? sanitizeAppErrorCode(rawText, body ?? undefined) : undefined,
  });
  if (res.status !== 201 || !body) {
    throw new Error(`POST /api/eval/actors failed with status ${String(res.status)}`);
  }
  if (
    body.riders.length !== counts.riders ||
    body.restaurants.length !== counts.restaurants ||
    body.customers.length !== counts.customers
  ) {
    throw new Error('Unexpected actor counts from POST /api/eval/actors');
  }
  return body;
}

export async function loadMenusForRestaurants(
  baseUrl: string,
  restaurants: ReadonlyArray<SimActor>,
  customerToken: string,
  metrics: HttpMetricsCollector,
): Promise<Map<string, MenuCacheItem[]>> {
  const menus = new Map<string, MenuCacheItem[]>();
  for (const r of restaurants) {
    const res = await fetch(`${baseUrl}/api/restaurants/${r.id}/menu`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    const { json: rawBody, rawText } = await readResponseJsonOnce(res);
    const body = rawBody as { items: MenuCacheItem[] } | null;
    metrics.recordResponse(res.status, {
      operation: 'load_menu',
      errorCode: res.status >= 400 ? sanitizeAppErrorCode(rawText, body ?? undefined) : undefined,
    });
    if (res.status !== 200 || !body) {
      throw new Error(`GET /api/restaurants/${r.id}/menu failed (${String(res.status)})`);
    }
    if (body.items.length === 0) {
      throw new Error(`Restaurant ${r.id} has empty menu`);
    }
    menus.set(r.id, body.items);
  }
  return menus;
}

export async function submitFullOrderWorkflow(input: {
  baseUrl: string;
  orderIndex: number;
  customer: SimActor;
  restaurant: SimActor;
  menuItems: ReadonlyArray<MenuCacheItem>;
  webhookSecret: string;
  rng: () => number;
  metrics: HttpMetricsCollector;
  failures: SimSetupFailure[];
}): Promise<string | null> {
  const {
    baseUrl,
    orderIndex,
    customer,
    restaurant,
    menuItems,
    webhookSecret,
    rng,
    metrics,
    failures,
  } = input;
  const item = menuItems[Math.floor(rng() * menuItems.length)] ?? menuItems[0];
  if (!item) {
    failures.push({ step: 'select_menu', index: orderIndex, status: 0, detail: 'No menu item' });
    return null;
  }

  try {
    const oRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `sim-ord-${String(orderIndex)}-${randomUUID()}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: item.id, quantity: 1 }],
      }),
    });
    const { json: rawOb, rawText: oRaw } = await readResponseJsonOnce(oRes);
    const ob = rawOb as {
      id?: string;
      status?: string;
      payment_status?: string;
      total?: number;
    } | null;
    metrics.recordResponse(oRes.status, {
      operation: 'create_order',
      errorCode: oRes.status >= 400 ? sanitizeAppErrorCode(oRaw, ob ?? undefined) : undefined,
    });
    if (oRes.status !== 201 || !ob) {
      failures.push({
        step: 'create_order',
        index: orderIndex,
        status: oRes.status,
        detail: 'Unexpected create order status',
      });
      return null;
    }
    if (
      !ob.id ||
      ob.status !== 'PLACED' ||
      ob.payment_status !== 'PENDING' ||
      typeof ob.total !== 'number' ||
      ob.total <= 0
    ) {
      failures.push({
        step: 'create_order_shape',
        index: orderIndex,
        status: oRes.status,
        detail: 'Invalid created order response shape',
      });
      return null;
    }

    const wBody = JSON.stringify({
      id: `evt_sim_${String(orderIndex)}_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: ob.id, amount: ob.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', webhookSecret)
      .update(`${String(ts)}.${wBody}`)
      .digest('hex');

    const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': `t=${String(ts)},v1=${sig}`,
      },
      body: wBody,
    });
    const { json: rawPayJson, rawText: payRaw } = await readResponseJsonOnce(payRes);
    const payJson = rawPayJson as { received?: boolean } | null;
    metrics.recordResponse(payRes.status, {
      operation: 'payment_webhook',
      errorCode:
        payRes.status >= 400 ? sanitizeAppErrorCode(payRaw, payJson ?? undefined) : undefined,
    });
    if (payRes.status !== 200 || payJson?.received !== true) {
      failures.push({
        step: 'payment_webhook',
        index: orderIndex,
        status: payRes.status,
        detail: 'Payment webhook rejected',
      });
      return null;
    }

    const accRes = await fetch(`${baseUrl}/api/orders/${ob.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    const { json: rawAccJson, rawText: accRaw } = await readResponseJsonOnce(accRes);
    const accJson = rawAccJson as { status?: string } | null;
    metrics.recordResponse(accRes.status, {
      operation: 'accept_order',
      errorCode:
        accRes.status >= 400 ? sanitizeAppErrorCode(accRaw, accJson ?? undefined) : undefined,
    });
    if (accRes.status !== 200 || accJson?.status !== 'ACCEPTED') {
      failures.push({
        step: 'accept_order',
        index: orderIndex,
        status: accRes.status,
        detail: 'Restaurant ACCEPTED failed',
      });
      return null;
    }

    const readyRes = await fetch(`${baseUrl}/api/orders/${ob.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });
    const { json: rawReadyJson, rawText: readyRaw } = await readResponseJsonOnce(readyRes);
    const readyJson = rawReadyJson as { status?: string } | null;
    metrics.recordResponse(readyRes.status, {
      operation: 'ready_order',
      errorCode:
        readyRes.status >= 400 ? sanitizeAppErrorCode(readyRaw, readyJson ?? undefined) : undefined,
    });
    if (readyRes.status !== 200 || readyJson?.status !== 'READY') {
      failures.push({
        step: 'ready_order',
        index: orderIndex,
        status: readyRes.status,
        detail: 'Restaurant READY failed',
      });
      return null;
    }

    return ob.id;
  } catch {
    metrics.recordNetworkFailure(false);
    failures.push({
      step: 'network_error',
      index: orderIndex,
      status: 0,
      detail: 'Network failure during order workflow',
    });
    return null;
  }
}

export class RiderAgentPool {
  private readonly baseUrl: string;
  private readonly riders: ReadonlyArray<SimActor>;
  private readonly metrics: HttpMetricsCollector;
  private readonly rng: () => number;
  private readonly timings: RiderAgentTimings;
  private readonly coords: Map<string, { lat: number; lng: number }>;
  private readonly seenOffers = new Set<string>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly pausedRiderIds = new Set<string>();

  private mode: RiderBehaviorMode;
  private deliveryHeld: boolean;
  private deliveryReleaseResolvers: Array<() => void> = [];
  private running = false;
  private pingTimers: Array<ReturnType<typeof setInterval>> = [];
  private pollTimers: Array<ReturnType<typeof setInterval>> = [];

  private ignoredOffersCount = 0;
  private lateAttemptCount = 0;
  private late409Count = 0;
  private lateOfferExpiredCodeCount = 0;
  private lateUnexpected200Count = 0;
  private acceptPaused = false;

  constructor(options: {
    baseUrl: string;
    riders: ReadonlyArray<SimActor>;
    metrics: HttpMetricsCollector;
    rng: () => number;
    mode?: RiderBehaviorMode;
    timings?: RiderAgentTimings;
  }) {
    this.baseUrl = options.baseUrl;
    this.riders = options.riders;
    this.metrics = options.metrics;
    this.rng = options.rng;
    this.mode = options.mode ?? 'normal';
    this.deliveryHeld = this.mode === 'holdDelivery';
    this.timings = options.timings ?? DEFAULT_COMPRESSED_TIMINGS;
    this.coords = new Map(
      options.riders.map((r, i) => [
        r.id,
        {
          lat: 25.61 + ((i % 10) - 5) * 0.0008,
          lng: 85.12 + (Math.floor(i / 10) - 5) * 0.0008,
        },
      ]),
    );
  }

  public pauseLocationPings(riderId: string): void {
    this.pausedRiderIds.add(riderId);
  }

  public resumeLocationPings(riderId: string): void {
    this.pausedRiderIds.delete(riderId);
  }

  public pauseOfferAcceptance(): void {
    this.acceptPaused = true;
  }

  public resumeOfferAcceptance(): void {
    this.acceptPaused = false;
  }

  public async sendSpecificLocationPing(
    rider: SimActor,
    coords: { lat: number; lng: number },
  ): Promise<void> {
    this.coords.set(rider.id, coords);
    try {
      const res = await fetch(`${this.baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify(coords),
        signal: AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS),
      });
      const { json: pingJson, rawText: pingRaw } = await readResponseJsonOnce(res);
      this.metrics.recordResponse(res.status, {
        operation: 'rider_location',
        isLocationPing: true,
        errorCode:
          res.status >= 400 ? sanitizeAppErrorCode(pingRaw, pingJson ?? undefined) : undefined,
      });
    } catch (err) {
      this.metrics.recordNetworkFailure(true, isTimeoutError(err));
    }
  }

  public setMode(mode: RiderBehaviorMode): void {
    this.mode = mode;
    if (mode !== 'holdDelivery') {
      this.releaseDeliveries();
    }
  }

  public releaseDeliveries(): void {
    this.deliveryHeld = false;
    const resolvers = this.deliveryReleaseResolvers;
    this.deliveryReleaseResolvers = [];
    for (const r of resolvers) r();
  }

  public getExpirationMixStats() {
    return {
      ignoredOffersCount: this.ignoredOffersCount,
      lateAttemptCount: this.lateAttemptCount,
      late409Count: this.late409Count,
      lateOfferExpiredCodeCount: this.lateOfferExpiredCodeCount,
      lateUnexpected200Count: this.lateUnexpected200Count,
    };
  }

  private async waitIfDeliveryHeld(): Promise<void> {
    if (!this.deliveryHeld || !this.running) return;
    await new Promise<void>((resolve) => {
      this.deliveryReleaseResolvers.push(resolve);
    });
    // Stagger post-saturation delivery completions realistically over ~25s
    await sleep(Math.round(this.rng() * 25_000));
  }

  private async sendPing(rider: SimActor): Promise<void> {
    if (!this.running || this.pausedRiderIds.has(rider.id)) return;
    const cur = this.coords.get(rider.id) ?? { lat: 25.61, lng: 85.12 };
    // Bounded synthetic coordinate step (not real-world road routing)
    const next = {
      lat: Math.max(-85, Math.min(85, cur.lat + (this.rng() - 0.5) * 0.0004)),
      lng: Math.max(-180, Math.min(180, cur.lng + (this.rng() - 0.5) * 0.0004)),
    };
    this.coords.set(rider.id, next);
    try {
      const res = await fetch(`${this.baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify(next),
      });
      const { json: pingJson, rawText: pingRaw } = await readResponseJsonOnce(res);
      this.metrics.recordResponse(res.status, {
        operation: 'rider_location',
        isLocationPing: true,
        errorCode:
          res.status >= 400 ? sanitizeAppErrorCode(pingRaw, pingJson ?? undefined) : undefined,
      });
    } catch {
      this.metrics.recordNetworkFailure(true);
    }
  }

  public async sendInitialPings(): Promise<void> {
    const batchSize = 25;
    for (let i = 0; i < this.riders.length; i += batchSize) {
      const slice = this.riders.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (r) => {
          const cur = this.coords.get(r.id) ?? { lat: 25.61, lng: 85.12 };
          const res = await fetch(`${this.baseUrl}/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${r.token}`,
            },
            body: JSON.stringify(cur),
          });
          const { json: pingJson, rawText: pingRaw } = await readResponseJsonOnce(res);
          this.metrics.recordResponse(res.status, {
            operation: 'rider_location',
            isLocationPing: true,
            errorCode:
              res.status >= 400 ? sanitizeAppErrorCode(pingRaw, pingJson ?? undefined) : undefined,
          });
        }),
      );
    }
  }

  private trackTask(p: Promise<void>): void {
    this.activeTasks.add(p);
    void p.finally(() => {
      this.activeTasks.delete(p);
    });
  }

  private isRunning(): boolean {
    return this.running;
  }

  private async handleOffer(rider: SimActor, offerId: string, orderId: string): Promise<void> {
    if (!this.running) return;

    if (this.mode === 'expirationMix') {
      const roll = this.rng();
      if (this.ignoredOffersCount === 0 || (roll >= 0.7 && roll < 0.9)) {
        this.ignoredOffersCount += 1;
        return; // Ignore so 30s expiration triggers naturally
      }
      if (this.lateAttemptCount === 0 || roll >= 0.9) {
        this.lateAttemptCount += 1;
        await sleep(32_000);
        if (!this.isRunning()) return;
        try {
          const t0 = performance.now();
          const lateRes = await fetch(
            `${this.baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${rider.token}` },
              signal: AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS),
            },
          );
          const latMs = performance.now() - t0;
          const { json: rawLateBody, rawText: lateRaw } = await readResponseJsonOnce(lateRes);
          const lateBody = rawLateBody as {
            error?: { code?: string };
          } | null;
          const lateErrCode =
            lateRes.status >= 400
              ? sanitizeAppErrorCode(lateRaw, lateBody ?? undefined)
              : undefined;
          if (lateRes.status === 409) {
            this.late409Count += 1;
            const hasOfferExpiredCode = lateBody?.error?.code === 'OFFER_EXPIRED';
            if (hasOfferExpiredCode) {
              this.lateOfferExpiredCodeCount += 1;
            }
            this.metrics.recordResponse(409, {
              operation: 'accept_offer_late',
              errorCode: lateErrCode,
              isExpected4xx: hasOfferExpiredCode,
              lateRejectionLatencyMs: latMs,
            });
          } else if (lateRes.status === 200) {
            this.lateUnexpected200Count += 1;
            this.metrics.recordResponse(200, {
              operation: 'accept_offer_late',
              lateRejectionLatencyMs: latMs,
            });
          } else {
            this.metrics.recordResponse(lateRes.status, {
              operation: 'accept_offer_late',
              errorCode: lateErrCode,
              lateRejectionLatencyMs: latMs,
            });
          }
        } catch (err) {
          this.metrics.recordNetworkFailure(false, isTimeoutError(err));
        }
        return;
      }
    }

    const reactMs = randomBetween(
      this.rng,
      this.timings.acceptReactionMinMs,
      this.timings.acceptReactionMaxMs,
    );
    await sleep(reactMs);
    if (!this.isRunning()) return;

    try {
      const t0 = performance.now();
      const accRes = await fetch(
        `${this.baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
          signal: AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS),
        },
      );
      const acceptLatencyMs = performance.now() - t0;
      const { json: accBody, rawText: accRaw } = await readResponseJsonOnce(accRes);
      this.metrics.recordResponse(accRes.status, {
        operation: 'accept_offer',
        errorCode:
          accRes.status >= 400 ? sanitizeAppErrorCode(accRaw, accBody ?? undefined) : undefined,
        isExpected4xx: false,
        acceptLatencyMs,
      });
      if (accRes.status !== 200) {
        return;
      }

      if (this.deliveryHeld) {
        await this.waitIfDeliveryHeld();
      }
      if (!this.isRunning()) return;

      await sleep(
        randomBetween(this.rng, this.timings.pickupDelayMinMs, this.timings.pickupDelayMaxMs),
      );
      if (!this.isRunning()) return;

      const puRes = await fetch(`${this.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      const { json: puBody, rawText: puRaw } = await readResponseJsonOnce(puRes);
      this.metrics.recordResponse(puRes.status, {
        operation: 'pickup_order',
        errorCode:
          puRes.status >= 400 ? sanitizeAppErrorCode(puRaw, puBody ?? undefined) : undefined,
      });
      if (puRes.status !== 200) return;

      await sleep(
        randomBetween(this.rng, this.timings.deliveryDelayMinMs, this.timings.deliveryDelayMaxMs),
      );
      if (!this.isRunning()) return;

      const delRes = await fetch(`${this.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      const { json: delBody, rawText: delRaw } = await readResponseJsonOnce(delRes);
      this.metrics.recordResponse(delRes.status, {
        operation: 'deliver_order',
        errorCode:
          delRes.status >= 400 ? sanitizeAppErrorCode(delRaw, delBody ?? undefined) : undefined,
      });
    } catch {
      this.metrics.recordNetworkFailure(false);
    }
  }

  private async pollOffers(rider: SimActor): Promise<void> {
    if (!this.running || this.acceptPaused) return;
    try {
      const res = await fetch(`${this.baseUrl}/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
        signal: AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS),
      });
      const { json: rawBody, rawText } = await readResponseJsonOnce(res);
      const body = rawBody as {
        offers: Array<{ offer_id: string; order_id: string }>;
      } | null;
      this.metrics.recordResponse(res.status, {
        operation: 'poll_offers',
        errorCode: res.status >= 400 ? sanitizeAppErrorCode(rawText, body ?? undefined) : undefined,
      });
      if (res.status !== 200 || !body) {
        return;
      }
      for (const off of body.offers) {
        if (!this.seenOffers.has(off.offer_id)) {
          this.seenOffers.add(off.offer_id);
          this.trackTask(this.handleOffer(rider, off.offer_id, off.order_id));
        }
      }
    } catch (err) {
      this.metrics.recordNetworkFailure(false, isTimeoutError(err));
    }
  }

  public start(): void {
    if (this.running) return;
    this.running = true;

    for (let i = 0; i < this.riders.length; i += 1) {
      const rider = this.riders[i];
      if (!rider) continue;
      const staggerMs = (i * 37) % 900;

      const pTimer = setInterval(() => {
        void this.sendPing(rider);
      }, 5_000);
      pTimer.unref();
      this.pingTimers.push(pTimer);

      const startPoll = setTimeout(() => {
        if (!this.running) return;
        void this.pollOffers(rider);
        const oTimer = setInterval(() => {
          void this.pollOffers(rider);
        }, 1_000);
        oTimer.unref();
        this.pollTimers.push(oTimer);
      }, staggerMs);
      startPoll.unref();
    }
  }

  public async stop(): Promise<void> {
    this.running = false;
    this.releaseDeliveries();
    for (const t of this.pingTimers) clearInterval(t);
    for (const t of this.pollTimers) clearInterval(t);
    this.pingTimers = [];
    this.pollTimers = [];
    if (this.activeTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeTasks));
    }
  }
}
