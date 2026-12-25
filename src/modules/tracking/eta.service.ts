import type { OrderStatus, PaymentStatus } from '../../generated/prisma/client.js';
import { env } from '../../config/env.js';
import type {
  TrackingEtaConfidence,
  TrackingEtaPayload,
  TrackingRiderLocationStatus,
} from './tracking.types.js';

export interface EtaEngineConfig {
  roadFactor: number;
  defaultSpeedKmh: number;
  minSpeedKmh: number;
  maxSpeedKmh: number;
  ewmaAlpha: number;
  defaultAssignmentWaitSeconds: number;
}

export function getDefaultEtaConfig(): EtaEngineConfig {
  return {
    roadFactor: env.ETA_ROAD_FACTOR,
    defaultSpeedKmh: env.ETA_DEFAULT_SPEED_KMH,
    minSpeedKmh: env.ETA_MIN_SPEED_KMH,
    maxSpeedKmh: env.ETA_MAX_SPEED_KMH,
    ewmaAlpha: env.ETA_SPEED_EWMA_ALPHA,
    defaultAssignmentWaitSeconds: env.ETA_DEFAULT_ASSIGNMENT_WAIT_SECONDS,
  };
}

const EARTH_RADIUS_KM = 6_371;

export function isValidCoordinate(
  lat: number | null | undefined,
  lng: number | null | undefined,
): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_KM * c;
}

interface SpeedSample {
  lat: number;
  lng: number;
  timestampMs: number;
}

interface SpeedState {
  samples: SpeedSample[];
  smoothedSpeedKmh: number | null;
}

const MAX_SPEED_WINDOW_SAMPLES = 5;
const SUSTAINED_NET_DISPLACEMENT_KM = 0.025;
const MIN_STRAIGHTNESS_RATIO = 0.45;

export class EtaSpeedTracker {
  private readonly riders = new Map<string, SpeedState>();
  private readonly maxEntries: number;
  private readonly maxSampleAgeMs: number;

  constructor(maxEntries = 10_000, maxSampleAgeMs = 120_000) {
    this.maxEntries = maxEntries;
    this.maxSampleAgeMs = maxSampleAgeMs;
  }

  public recordSample(
    riderId: string,
    lat: number,
    lng: number,
    timestampMs: number,
    config: EtaEngineConfig = getDefaultEtaConfig(),
  ): number | null {
    if (!isValidCoordinate(lat, lng) || !Number.isFinite(timestampMs) || timestampMs <= 0) {
      return null;
    }
    const key = riderId.toLowerCase();
    const prev = this.riders.get(key);

    if (!prev || prev.samples.length === 0) {
      this.evictIfNeeded();
      this.riders.set(key, {
        samples: [{ lat, lng, timestampMs }],
        smoothedSpeedKmh: null,
      });
      return null;
    }

    const last = prev.samples[prev.samples.length - 1];
    if (!last) {
      this.riders.set(key, { samples: [{ lat, lng, timestampMs }], smoothedSpeedKmh: null });
      return null;
    }

    const elapsedMs = timestampMs - last.timestampMs;
    if (elapsedMs <= 0) {
      return prev.smoothedSpeedKmh;
    }
    if (elapsedMs > this.maxSampleAgeMs) {
      this.riders.set(key, {
        samples: [{ lat, lng, timestampMs }],
        smoothedSpeedKmh: null,
      });
      return null;
    }

    const distKm = haversineDistanceKm(last.lat, last.lng, lat, lng);
    const rawSpeedKmh = distKm / (elapsedMs / 3_600_000);
    if (!Number.isFinite(rawSpeedKmh) || rawSpeedKmh > 120) {
      // Impossible GPS jump (> 120 km/h): ignore sample
      return prev.smoothedSpeedKmh;
    }

    const nextSamples = prev.samples
      .filter((s) => timestampMs - s.timestampMs <= this.maxSampleAgeMs)
      .concat({ lat, lng, timestampMs })
      .slice(-MAX_SPEED_WINDOW_SAMPLES);

    if (distKm < 0.005) {
      // Stationary / micro-jitter (< 5m): advance window without distorting EWMA
      this.riders.set(key, { samples: nextSamples, smoothedSpeedKmh: prev.smoothedSpeedKmh });
      return prev.smoothedSpeedKmh;
    }

    // Check sustained net displacement & straightness across the bounded window to filter GPS oscillation
    const first = nextSamples[0];
    let pathKm = 0;
    for (let i = 1; i < nextSamples.length; i += 1) {
      const a = nextSamples[i - 1];
      const b = nextSamples[i];
      if (a && b) {
        pathKm += haversineDistanceKm(a.lat, a.lng, b.lat, b.lng);
      }
    }
    const netKm = first ? haversineDistanceKm(first.lat, first.lng, lat, lng) : distKm;
    const straightness = pathKm > 0 ? netKm / pathKm : 1;

    if (
      nextSamples.length >= 3 &&
      (netKm < SUSTAINED_NET_DISPLACEMENT_KM || straightness < MIN_STRAIGHTNESS_RATIO)
    ) {
      // Alternating / oscillating stationary GPS jitter (e.g. ~25m bounce every 5s)
      this.riders.set(key, { samples: nextSamples, smoothedSpeedKmh: null });
      return null;
    }

    // Single-step guard for 2-sample windows: require >= 25m step (or >= 15s elapsed) before trusting speed
    if (nextSamples.length === 2 && distKm < SUSTAINED_NET_DISPLACEMENT_KM && elapsedMs < 15_000) {
      this.riders.set(key, { samples: nextSamples, smoothedSpeedKmh: prev.smoothedSpeedKmh });
      return prev.smoothedSpeedKmh;
    }

    const clampedSpeed = Math.max(config.minSpeedKmh, Math.min(config.maxSpeedKmh, rawSpeedKmh));
    const smoothed =
      prev.smoothedSpeedKmh === null
        ? clampedSpeed
        : config.ewmaAlpha * clampedSpeed + (1 - config.ewmaAlpha) * prev.smoothedSpeedKmh;
    const boundedSmoothed = Math.max(config.minSpeedKmh, Math.min(config.maxSpeedKmh, smoothed));

    this.riders.set(key, {
      samples: nextSamples,
      smoothedSpeedKmh: Number(boundedSmoothed.toFixed(2)),
    });
    return boundedSmoothed;
  }

  public getSmoothedSpeedKmh(riderId: string, nowMs: number = Date.now()): number | null {
    const state = this.riders.get(riderId.toLowerCase());
    if (!state || state.samples.length === 0) return null;
    const last = state.samples[state.samples.length - 1];
    if (!last || nowMs - last.timestampMs > this.maxSampleAgeMs) {
      this.riders.delete(riderId.toLowerCase());
      return null;
    }
    return state.smoothedSpeedKmh;
  }

  public clearRider(riderId: string): void {
    this.riders.delete(riderId.toLowerCase());
  }

  public size(): number {
    return this.riders.size;
  }

  private evictIfNeeded(): void {
    if (this.riders.size < this.maxEntries) return;
    const oldestKey = this.riders.keys().next().value;
    if (oldestKey !== undefined) {
      this.riders.delete(oldestKey);
    }
  }
}

export interface CalculateDynamicEtaInput {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  avgPrepMinutes: number;
  acceptedAtMs: number | null;
  deliveredAtMs: number | null;
  hasAssignedRider: boolean;
  riderLocation: {
    lat: number | null;
    lng: number | null;
    status: TrackingRiderLocationStatus;
  } | null;
  smoothedSpeedKmh: number | null;
  nowMs?: number;
}

export function calculateDynamicEta(
  input: CalculateDynamicEtaInput,
  config: EtaEngineConfig = getDefaultEtaConfig(),
): TrackingEtaPayload {
  const nowMs = input.nowMs ?? Date.now();

  if (input.status === 'DELIVERED') {
    const ts = new Date(input.deliveredAtMs ?? nowMs).toISOString();
    return {
      minutes: 0,
      estimated_at: ts,
      confidence: 'HIGH',
      method: 'DELIVERED',
    };
  }

  if (input.status === 'CANCELLED') {
    return {
      minutes: null,
      estimated_at: null,
      confidence: 'UNAVAILABLE',
      method: 'UNAVAILABLE',
    };
  }

  if (input.status === 'PLACED' && input.paymentStatus !== 'SUCCEEDED') {
    return {
      minutes: null,
      estimated_at: null,
      confidence: 'UNAVAILABLE',
      method: 'UNAVAILABLE',
    };
  }

  if (
    !isValidCoordinate(input.pickupLat, input.pickupLng) ||
    !isValidCoordinate(input.dropLat, input.dropLng)
  ) {
    return {
      minutes: null,
      estimated_at: null,
      confidence: 'UNAVAILABLE',
      method: 'UNAVAILABLE',
    };
  }

  const hasValidSmoothedSpeed =
    input.smoothedSpeedKmh !== null &&
    Number.isFinite(input.smoothedSpeedKmh) &&
    input.smoothedSpeedKmh >= config.minSpeedKmh &&
    input.smoothedSpeedKmh <= config.maxSpeedKmh;
  const effectiveSpeedKmh = hasValidSmoothedSpeed
    ? (input.smoothedSpeedKmh as number)
    : config.defaultSpeedKmh;

  const restToCustKm =
    haversineDistanceKm(input.pickupLat, input.pickupLng, input.dropLat, input.dropLng) *
    config.roadFactor;
  const restToCustMin = (restToCustKm / effectiveSpeedKmh) * 60;

  // Stage C: After PICKED_UP
  if (input.status === 'PICKED_UP') {
    const riderLat = input.riderLocation?.lat ?? null;
    const riderLng = input.riderLocation?.lng ?? null;
    const hasLiveRider =
      input.riderLocation !== null &&
      input.riderLocation.status === 'LIVE' &&
      riderLat !== null &&
      riderLng !== null &&
      isValidCoordinate(riderLat, riderLng);

    const travelMin = hasLiveRider
      ? ((haversineDistanceKm(riderLat, riderLng, input.dropLat, input.dropLng) *
          config.roadFactor) /
          effectiveSpeedKmh) *
        60
      : restToCustMin;

    const minutes = Math.max(1, Math.ceil(Number.isFinite(travelMin) ? travelMin : 1));
    const confidence: TrackingEtaConfidence = hasLiveRider
      ? hasValidSmoothedSpeed
        ? 'HIGH'
        : 'MEDIUM'
      : 'LOW';

    return {
      minutes,
      estimated_at: new Date(nowMs + minutes * 60_000).toISOString(),
      confidence,
      method: 'DISTANCE_SPEED',
    };
  }

  // Remaining restaurant preparation time
  const prepMinutes = Math.max(0, input.avgPrepMinutes);
  let remainingPrepMin = 0;
  if (input.status !== 'READY') {
    if (input.acceptedAtMs !== null && Number.isFinite(input.acceptedAtMs)) {
      const elapsedMin = Math.max(0, (nowMs - input.acceptedAtMs) / 60_000);
      remainingPrepMin = Math.max(0, prepMinutes - elapsedMin);
    } else {
      remainingPrepMin = prepMinutes;
    }
  }

  // Stage A: Before rider assignment
  if (!input.hasAssignedRider) {
    const assignmentWaitMin = config.defaultAssignmentWaitSeconds / 60;
    const fallbackFirstMileMin = ((1.5 * config.roadFactor) / config.defaultSpeedKmh) * 60;
    const totalMin =
      Math.max(remainingPrepMin, assignmentWaitMin + fallbackFirstMileMin) + restToCustMin;
    const minutes = Math.max(1, Math.ceil(Number.isFinite(totalMin) ? totalMin : 1));
    return {
      minutes,
      estimated_at: new Date(nowMs + minutes * 60_000).toISOString(),
      confidence: 'LOW',
      method: 'PREP_PLUS_DISTANCE',
    };
  }

  // Stage B: Rider assigned, before PICKED_UP
  const riderLat = input.riderLocation?.lat ?? null;
  const riderLng = input.riderLocation?.lng ?? null;
  const hasLiveRider =
    input.riderLocation !== null &&
    input.riderLocation.status === 'LIVE' &&
    riderLat !== null &&
    riderLng !== null &&
    isValidCoordinate(riderLat, riderLng);

  const firstMileMin = hasLiveRider
    ? ((haversineDistanceKm(riderLat, riderLng, input.pickupLat, input.pickupLng) *
        config.roadFactor) /
        effectiveSpeedKmh) *
      60
    : ((1.5 * config.roadFactor) / config.defaultSpeedKmh) * 60;

  const totalMin = Math.max(remainingPrepMin, firstMileMin) + restToCustMin;
  const minutes = Math.max(1, Math.ceil(Number.isFinite(totalMin) ? totalMin : 1));
  const confidence: TrackingEtaConfidence = hasLiveRider
    ? hasValidSmoothedSpeed
      ? 'HIGH'
      : 'MEDIUM'
    : 'LOW';

  return {
    minutes,
    estimated_at: new Date(nowMs + minutes * 60_000).toISOString(),
    confidence,
    method: 'PREP_PLUS_DISTANCE',
  };
}

export const sharedEtaSpeedTracker = new EtaSpeedTracker();
