import { describe, expect, it } from 'vitest';
import {
  calculateDynamicEta,
  EtaSpeedTracker,
  haversineDistanceKm,
  isValidCoordinate,
  type EtaEngineConfig,
} from '../../src/modules/tracking/eta.service.js';

const testConfig: EtaEngineConfig = {
  roadFactor: 1.3,
  defaultSpeedKmh: 18,
  minSpeedKmh: 8,
  maxSpeedKmh: 40,
  ewmaAlpha: 0.3,
  defaultAssignmentWaitSeconds: 120,
};

describe('Phase 8 Dynamic ETA Engine & EWMA Speed Tracker', () => {
  it('computes known Haversine distances, handles identical/pole/dateline coordinates, and validates coordinate ordering', () => {
    expect(haversineDistanceKm(25.61, 85.12, 25.61, 85.12)).toBe(0);
    // ~1 degree latitude is ~111.19 km
    const oneDegLatKm = haversineDistanceKm(25, 85, 26, 85);
    expect(oneDegLatKm).toBeGreaterThan(110.5);
    expect(oneDegLatKm).toBeLessThan(112.0);

    // Dateline wraparound (+179.9 to -179.9 is ~0.2 deg, ~22 km at equator)
    const datelineKm = haversineDistanceKm(0, 179.9, 0, -179.9);
    expect(datelineKm).toBeGreaterThan(20);
    expect(datelineKm).toBeLessThan(25);

    // Near-pole coordinates remain finite
    const poleKm = haversineDistanceKm(89.9, 0, 89.9, 180);
    expect(Number.isFinite(poleKm)).toBe(true);
    expect(poleKm).toBeGreaterThan(20);

    expect(isValidCoordinate(91, 0)).toBe(false);
    expect(isValidCoordinate(0, 181)).toBe(false);
    expect(isValidCoordinate(Number.NaN, 85)).toBe(false);
    expect(isValidCoordinate(25.61, 85.12)).toBe(true);
  });

  it('calculates EWMA smoothed speed and ignores invalid/zero-dt/jitter/jump/stale samples', () => {
    const tracker = new EtaSpeedTracker(100, 120_000);
    const t0 = 1_700_000_000_000;

    // First sample establishes anchor (returns null)
    expect(tracker.recordSample('r1', 25.61, 85.12, t0, testConfig)).toBeNull();

    // Zero or negative elapsed time ignored
    expect(tracker.recordSample('r1', 25.62, 85.12, t0, testConfig)).toBeNull();
    expect(tracker.recordSample('r1', 25.62, 85.12, t0 - 1000, testConfig)).toBeNull();

    // Stationary GPS jitter (<5m) keeps existing state
    expect(tracker.recordSample('r1', 25.61001, 85.12001, t0 + 5_000, testConfig)).toBeNull();

    // Realistic move: ~1.11 km in 180s = ~22.2 km/h -> first valid speed
    const s1 = tracker.recordSample('r1', 25.62, 85.12, t0 + 185_000 - 80_000, testConfig);
    expect(s1).not.toBeNull();
    expect(s1 ?? 0).toBeGreaterThanOrEqual(testConfig.minSpeedKmh);
    expect(s1 ?? 999).toBeLessThanOrEqual(testConfig.maxSpeedKmh);

    // Impossible GPS jump (>120 km/h) ignored: keeps s1
    const afterJump = tracker.recordSample('r1', 26.62, 85.12, t0 + 110_000, testConfig);
    expect(afterJump).toBeCloseTo(s1 ?? 0, 2);

    // EWMA smoothing on slower valid move (~9.8 km/h): 0.30 km in 110s (<120s maxSampleAgeMs)
    const s2 = tracker.recordSample('r1', 25.6227, 85.12, t0 + 215_000, testConfig);
    expect(s2).not.toBeNull();
    expect(s2 ?? 999).toBeLessThan(s1 ?? 0);

    // Stale (>120s) returns null on lookup
    expect(tracker.getSmoothedSpeedKmh('r1', t0 + 215_000 + 125_000)).toBeNull();
  });

  it('Phase 8.1: filters stationary ~25m alternating GPS jitter while capturing genuine slow movement', () => {
    const tracker = new EtaSpeedTracker(100, 120_000);
    const t0 = 1_700_000_000_000;

    // Stationary rider bouncing ~25m back-and-forth every 5s (would look like 18 km/h without window)
    expect(tracker.recordSample('jitter-rider', 25.61, 85.12, t0, testConfig)).toBeNull();
    expect(
      tracker.recordSample('jitter-rider', 25.61022, 85.12, t0 + 5_000, testConfig),
    ).toBeNull();
    expect(tracker.recordSample('jitter-rider', 25.61, 85.12, t0 + 10_000, testConfig)).toBeNull();
    expect(
      tracker.recordSample('jitter-rider', 25.61022, 85.12, t0 + 15_000, testConfig),
    ).toBeNull();
    expect(tracker.getSmoothedSpeedKmh('jitter-rider', t0 + 16_000)).toBeNull();

    // Genuine slow movement (~8.5 km/h = ~70m per 30s in consistent direction)
    expect(tracker.recordSample('slow-rider', 25.61, 85.12, t0, testConfig)).toBeNull();
    const s1 = tracker.recordSample('slow-rider', 25.61063, 85.12, t0 + 30_000, testConfig);
    const s2 = tracker.recordSample('slow-rider', 25.61126, 85.12, t0 + 60_000, testConfig);
    expect(s1).not.toBeNull();
    expect(s2).not.toBeNull();
    expect(s2 ?? 0).toBeGreaterThanOrEqual(testConfig.minSpeedKmh);
    expect(s2 ?? 999).toBeLessThanOrEqual(12);
  });

  it('computes accurate stage-specific ETAs for unpaid, unassigned, assigned, picked-up, delivered, and cancelled orders', () => {
    const now = 1_700_000_000_000;
    const base = {
      pickupLat: 25.61,
      pickupLng: 85.12,
      dropLat: 25.63, // ~2.22 km
      dropLng: 85.12,
      avgPrepMinutes: 15,
      acceptedAtMs: now - 5 * 60_000,
      deliveredAtMs: null,
      nowMs: now,
    };

    // Unpaid PLACED order -> UNAVAILABLE
    const unpaid = calculateDynamicEta(
      {
        ...base,
        status: 'PLACED',
        paymentStatus: 'PENDING',
        hasAssignedRider: false,
        riderLocation: null,
        smoothedSpeedKmh: null,
      },
      testConfig,
    );
    expect(unpaid).toEqual({
      minutes: null,
      estimated_at: null,
      confidence: 'UNAVAILABLE',
      method: 'UNAVAILABLE',
    });

    // Unassigned READY order -> LOW confidence PREP_PLUS_DISTANCE
    const unassigned = calculateDynamicEta(
      {
        ...base,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: false,
        riderLocation: null,
        smoothedSpeedKmh: null,
      },
      testConfig,
    );
    expect(unassigned.confidence).toBe('LOW');
    expect(unassigned.method).toBe('PREP_PLUS_DISTANCE');
    expect(unassigned.minutes).toBeGreaterThan(0);

    // Assigned before pickup with live rider -> MEDIUM/HIGH
    const assigned = calculateDynamicEta(
      {
        ...base,
        status: 'ACCEPTED',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: true,
        riderLocation: { lat: 25.605, lng: 85.12, status: 'LIVE' },
        smoothedSpeedKmh: 20,
      },
      testConfig,
    );
    expect(assigned.confidence).toBe('HIGH');
    expect(assigned.method).toBe('PREP_PLUS_DISTANCE');
    expect(assigned.minutes).toBeGreaterThanOrEqual(10);

    // Picked up: ETA decreases as rider approaches customer, increases when farther away
    const farPickedUp = calculateDynamicEta(
      {
        ...base,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: true,
        riderLocation: { lat: 25.6, lng: 85.12, status: 'LIVE' },
        smoothedSpeedKmh: 18,
      },
      testConfig,
    );
    const nearPickedUp = calculateDynamicEta(
      {
        ...base,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: true,
        riderLocation: { lat: 25.625, lng: 85.12, status: 'LIVE' },
        smoothedSpeedKmh: 18,
      },
      testConfig,
    );
    expect(farPickedUp.minutes ?? 0).toBeGreaterThan(nearPickedUp.minutes ?? 999);
    expect(nearPickedUp.method).toBe('DISTANCE_SPEED');

    // Missing location -> safe finite fallback with LOW confidence
    const missingLoc = calculateDynamicEta(
      {
        ...base,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: true,
        riderLocation: { lat: null, lng: null, status: 'NEVER_RECEIVED' },
        smoothedSpeedKmh: null,
      },
      testConfig,
    );
    expect(missingLoc.confidence).toBe('LOW');
    expect(Number.isFinite(missingLoc.minutes)).toBe(true);

    // Delivered -> 0 minutes
    const delivered = calculateDynamicEta(
      {
        ...base,
        status: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: true,
        riderLocation: null,
        smoothedSpeedKmh: null,
        deliveredAtMs: now,
      },
      testConfig,
    );
    expect(delivered.minutes).toBe(0);
    expect(delivered.method).toBe('DELIVERED');

    // Cancelled -> UNAVAILABLE
    const cancelled = calculateDynamicEta(
      {
        ...base,
        status: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        hasAssignedRider: false,
        riderLocation: null,
        smoothedSpeedKmh: null,
      },
      testConfig,
    );
    expect(cancelled.minutes).toBeNull();
    expect(cancelled.confidence).toBe('UNAVAILABLE');
  });
});
