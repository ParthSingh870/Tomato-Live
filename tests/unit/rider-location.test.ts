import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { createRiderRedisKeys } from '../../src/infrastructure/redis/redis-keys.js';
import {
  isRiderCapacityEligible,
  type RiderAvailabilityRepository,
  type RiderCapacityRecord,
} from '../../src/modules/riders/rider-availability.repository.js';
import {
  isLocationFresh,
  RiderLocationRepository,
  type GeoRadiusCandidate,
} from '../../src/modules/riders/rider-location.repository.js';
import type { LatestRiderLocation } from '../../src/modules/riders/rider-location.types.js';
import {
  haversineDistanceMeters,
  RiderSearchService,
  sortEligibleCandidates,
} from '../../src/modules/riders/rider-search.service.js';
import {
  parseRiderLocationBody,
  REDIS_GEO_MAX_LAT,
  REDIS_GEO_MIN_LAT,
  riderIdParamSchema,
} from '../../src/modules/riders/rider.schemas.js';
import { AppError } from '../../src/shared/errors/app-error.js';
import {
  assertIsolatedRedisNamespace,
  getVerifiedTestRedisConfig,
} from '../database/helpers/test-redis.js';

describe('Rider location schemas, freshness, capacity, ranking & keys (unit)', () => {
  it('validates positive, negative, zero, Redis boundary coordinates, and aliases', () => {
    expect(parseRiderLocationBody({ lat: 25.61, lng: 85.12 })).toEqual({ lat: 25.61, lng: 85.12 });
    expect(parseRiderLocationBody({ lat: -33.86, lng: -151.2 })).toEqual({
      lat: -33.86,
      lng: -151.2,
    });
    expect(parseRiderLocationBody({ lat: 0, lng: -0 })).toEqual({ lat: 0, lng: 0 });
    expect(parseRiderLocationBody({ lat: REDIS_GEO_MAX_LAT, lng: 180 })).toEqual({
      lat: REDIS_GEO_MAX_LAT,
      lng: 180,
    });
    expect(parseRiderLocationBody({ lat: REDIS_GEO_MIN_LAT, lng: -180 })).toEqual({
      lat: REDIS_GEO_MIN_LAT,
      lng: -180,
    });
    expect(parseRiderLocationBody({ latitude: 25.61, longitude: 85.12 })).toEqual({
      lat: 25.61,
      lng: 85.12,
    });
  });

  it('rejects invalid types, out-of-bound coordinates, missing fields, conflicting aliases, and bad UUIDs', () => {
    for (const bad of [
      null,
      '25.61,85.12',
      true,
      [],
      {},
      { lat: 25.61 },
      { lng: 85.12 },
      { lat: '25.61', lng: 85.12 },
      { lat: null, lng: 85.12 },
      { lat: true, lng: 85.12 },
      { lat: 85.06, lng: 85.12 },
      { lat: -85.06, lng: 85.12 },
      { lat: 25.61, lng: 180.1 },
      { lat: 25.61, lng: -180.1 },
      { lat: 25.61, latitude: 25.62, lng: 85.12 },
      { lat: 25.61, lng: 85.12, longitude: 85.13 },
    ]) {
      expect(() => parseRiderLocationBody(bad)).toThrow(AppError);
    }

    expect(riderIdParamSchema.safeParse({ id: 'not-a-uuid' }).success).toBe(false);
    const upper = '11111111-1111-4111-8111-1111111111AA';
    const parsedId = riderIdParamSchema.safeParse({ id: upper });
    expect(parsedId.success).toBe(true);
    if (parsedId.success) {
      expect(parsedId.data.id).toBe(upper.toLowerCase());
    }
  });

  it('enforces exact 60,000 ms offline boundary and rejects missing/future timestamps', () => {
    const now = 1_700_000_100_000;
    const offlineAfterMs = 60_000;

    expect(isLocationFresh(now, now, offlineAfterMs)).toBe(true); // age 0 ms
    expect(isLocationFresh(now - 5_000, now, offlineAfterMs)).toBe(true); // age 5,000 ms
    expect(isLocationFresh(now - 59_999, now, offlineAfterMs)).toBe(true); // age 59,999 ms
    expect(isLocationFresh(now - 60_000, now, offlineAfterMs)).toBe(false); // age 60,000 ms
    expect(isLocationFresh(now - 60_001, now, offlineAfterMs)).toBe(false); // age 60,001 ms
    expect(isLocationFresh(now + 1, now, offlineAfterMs)).toBe(false); // future
    expect(isLocationFresh(Number.NaN, now, offlineAfterMs)).toBe(false); // missing
  });

  it('evaluates rider capacity eligibility across reserved and activeLoad slots', () => {
    expect(isRiderCapacityEligible({ id: 'r1', capacity: 2, reserved: 0, activeLoad: 0 })).toBe(
      true,
    );
    expect(isRiderCapacityEligible({ id: 'r2', capacity: 2, reserved: 1, activeLoad: 0 })).toBe(
      true,
    );
    expect(isRiderCapacityEligible({ id: 'r3', capacity: 2, reserved: 0, activeLoad: 1 })).toBe(
      true,
    );
    expect(isRiderCapacityEligible({ id: 'r4', capacity: 2, reserved: 1, activeLoad: 1 })).toBe(
      false,
    );
    expect(isRiderCapacityEligible({ id: 'r5', capacity: 2, reserved: 2, activeLoad: 0 })).toBe(
      false,
    );
    expect(isRiderCapacityEligible({ id: 'r6', capacity: 2, reserved: 0, activeLoad: 2 })).toBe(
      false,
    );
  });

  it('sorts eligible candidates nearest-first with deterministic UUID tie-breaking', () => {
    const sorted = sortEligibleCandidates([
      {
        riderId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        distanceMeters: 200,
        lastSeenAt: '2026-01-01T00:00:00.000Z',
        capacity: 2,
        reserved: 0,
        activeLoad: 0,
        availableSlots: 2,
      },
      {
        riderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        distanceMeters: 200,
        lastSeenAt: '2026-01-01T00:00:00.000Z',
        capacity: 2,
        reserved: 0,
        activeLoad: 0,
        availableSlots: 2,
      },
      {
        riderId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        distanceMeters: 100,
        lastSeenAt: '2026-01-01T00:00:00.000Z',
        capacity: 2,
        reserved: 0,
        activeLoad: 0,
        availableSlots: 2,
      },
    ]);

    expect(sorted.map((c) => c.riderId)).toEqual([
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ]);
  });

  it('generates hash-tagged Redis keys isolated by namespace prefix', () => {
    const keys = createRiderRedisKeys('tomato-live-test-unit');
    expect(keys.geoKey).toBe('tomato-live-test-unit:{riders}:geo');
    expect(keys.lastSeenKey).toBe('tomato-live-test-unit:{riders}:last-seen');
    expect(keys.locationKey('11111111-1111-4111-8111-1111111111AA')).toBe(
      'tomato-live-test-unit:{riders}:location:11111111-1111-4111-8111-1111111111aa',
    );
  });

  it('computes Haversine distance accurately for zero, negative, and antimeridian wraparound', () => {
    expect(haversineDistanceMeters(0, 0, 0, 0)).toBe(0);
    // ~111.19 km per degree of latitude
    const oneDegLat = haversineDistanceMeters(25.0, 85.0, 26.0, 85.0);
    expect(oneDegLat).toBeGreaterThan(110_000);
    expect(oneDegLat).toBeLessThan(112_000);
    // Negative southern/western coordinates
    const negCoords = haversineDistanceMeters(-33.86, -151.2, -33.87, -151.2);
    expect(negCoords).toBeGreaterThan(1_000);
    expect(negCoords).toBeLessThan(1_200);
    // Antimeridian wraparound: +179.99 to -179.99 is 0.02 deg (~2.22 km), not 359.98 deg
    const dateline = haversineDistanceMeters(0, 179.99, 0, -179.99);
    expect(dateline).toBeGreaterThan(2_000);
    expect(dateline).toBeLessThan(2_400);
  });

  it('Fix 1: rejects moved-outside-radius, disappeared, and stale riders; re-sorts moved riders; revalidates', async () => {
    const rMovedOut = '11111111-1111-4111-8111-111111111101';
    const rMovedFarther = '11111111-1111-4111-8111-111111111102';
    const rStayedNear = '11111111-1111-4111-8111-111111111103';
    const rDisappeared = '11111111-1111-4111-8111-111111111104';
    const rBecameStale = '11111111-1111-4111-8111-111111111105';

    const nowIso = new Date().toISOString();
    const latestMap = new Map<string, LatestRiderLocation>([
      [
        rMovedOut,
        {
          riderId: rMovedOut,
          lat: 26.61,
          lng: 85.12,
          lastSeenAt: nowIso,
          lastSeenMs: Date.now(),
          online: true,
        },
      ], // moved ~111 km north
      [
        rMovedFarther,
        {
          riderId: rMovedFarther,
          lat: 25.63,
          lng: 85.12,
          lastSeenAt: nowIso,
          lastSeenMs: Date.now(),
          online: true,
        },
      ], // moved ~2.22 km north
      [
        rStayedNear,
        {
          riderId: rStayedNear,
          lat: 25.611,
          lng: 85.12,
          lastSeenAt: nowIso,
          lastSeenMs: Date.now(),
          online: true,
        },
      ], // ~111 m north
      [
        rDisappeared,
        {
          riderId: rDisappeared,
          lat: null,
          lng: null,
          lastSeenAt: null,
          lastSeenMs: null,
          online: false,
        },
      ],
      [
        rBecameStale,
        {
          riderId: rBecameStale,
          lat: null,
          lng: null,
          lastSeenAt: null,
          lastSeenMs: null,
          online: false,
        },
      ],
    ]);

    const fakeLocRepo = {
      searchGeoRadius: (): Promise<GeoRadiusCandidate[]> =>
        Promise.resolve([
          { riderId: rMovedOut, distanceMeters: 50 },
          { riderId: rMovedFarther, distanceMeters: 50 },
          { riderId: rDisappeared, distanceMeters: 80 },
          { riderId: rBecameStale, distanceMeters: 90 },
          { riderId: rStayedNear, distanceMeters: 111 },
        ]),
      getLatestLocationsBatch: (ids: ReadonlyArray<string>) =>
        Promise.resolve(
          ids.map(
            (id) =>
              latestMap.get(id) ?? {
                riderId: id,
                lat: null,
                lng: null,
                lastSeenAt: null,
                lastSeenMs: null,
                online: false,
              },
          ),
        ),
      getLatestLocation: (id: string) =>
        Promise.resolve(
          latestMap.get(id) ?? {
            riderId: id,
            lat: null,
            lng: null,
            lastSeenAt: null,
            lastSeenMs: null,
            online: false,
          },
        ),
    } as unknown as RiderLocationRepository;

    const fakeAvailRepo = {
      findRiderCapacities: (ids: ReadonlyArray<string>) => {
        const m = new Map<string, RiderCapacityRecord>();
        for (const id of ids) {
          m.set(id, { id, capacity: 2, reserved: 0, activeLoad: 0 });
        }
        return Promise.resolve(m);
      },
    } as unknown as RiderAvailabilityRepository;

    const search = new RiderSearchService({
      locationRepository: fakeLocRepo,
      availabilityRepository: fakeAvailRepo,
      initialCount: 10,
      defaultRadiusKm: 5,
    });

    const results = await search.findNearestEligibleRiders({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 5,
    });

    // rMovedOut (> 5km), rDisappeared, rBecameStale are excluded; rStayedNear (~111m) beats rMovedFarther (~2.22km)
    expect(results.map((r) => r.riderId)).toEqual([rStayedNear, rMovedFarther]);
    expect(results[0]?.distanceMeters).toBeLessThan(200);
    expect(results[1]?.distanceMeters).toBeGreaterThan(2_000);

    // Revalidation rejects moved-outside-radius, offline, and full capacity, and accepts eligible
    expect(
      await search.revalidateCandidateForPickup({
        riderId: rMovedOut,
        pickupLat: 25.61,
        pickupLng: 85.12,
        radiusKm: 5,
      }),
    ).toEqual({ eligible: false, reason: 'OUT_OF_RADIUS' });

    expect(
      await search.revalidateCandidateForPickup({
        riderId: rBecameStale,
        pickupLat: 25.61,
        pickupLng: 85.12,
        radiusKm: 5,
      }),
    ).toEqual({ eligible: false, reason: 'OFFLINE_OR_MISSING' });

    const validReval = await search.revalidateCandidateForPickup({
      riderId: rStayedNear,
      pickupLat: 25.61,
      pickupLng: 85.12,
      radiusKm: 5,
    });
    expect(validReval.eligible).toBe(true);
  });

  it('Fix 4: distinguishes scan truncation from radius exhaustion and handles boundary ties', async () => {
    const nowIso = new Date().toISOString();
    const totalRiders = 150;
    const allIds = Array.from(
      { length: totalRiders },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    );

    const makeFakeRepo = (onlineIndices: Set<number>) =>
      ({
        searchGeoRadius: (
          _lng: number,
          _lat: number,
          _rad: number,
          count: number,
        ): Promise<GeoRadiusCandidate[]> =>
          Promise.resolve(
            allIds.slice(0, count).map((riderId, idx) => ({
              riderId,
              distanceMeters: idx === 19 || idx === 20 ? 500 : idx * 10,
            })),
          ),
        getLatestLocationsBatch: (ids: ReadonlyArray<string>) =>
          Promise.resolve(
            ids.map((id) => {
              const idx = Number(id.slice(-12)) - 1;
              if (!onlineIndices.has(idx)) {
                return {
                  riderId: id,
                  lat: null,
                  lng: null,
                  lastSeenAt: null,
                  lastSeenMs: null,
                  online: false,
                };
              }
              return {
                riderId: id,
                lat: 25.61 + idx * 0.00005,
                lng: 85.12,
                lastSeenAt: nowIso,
                lastSeenMs: Date.now(),
                online: true,
              };
            }),
          ),
      }) as unknown as RiderLocationRepository;

    const fakeAvail = {
      findRiderCapacities: (ids: ReadonlyArray<string>) =>
        Promise.resolve(
          new Map(ids.map((id) => [id, { id, capacity: 2, reserved: 0, activeLoad: 0 }])),
        ),
    } as unknown as RiderAvailabilityRepository;

    // First 100 unavailable, rider 101 available (within maxScanCount 200)
    const searchFoundBeyond100 = new RiderSearchService({
      locationRepository: makeFakeRepo(new Set([100])),
      availabilityRepository: fakeAvail,
      initialCount: 20,
      maxScanCount: 200,
    });
    const res101 = await searchFoundBeyond100.findNearestEligibleRidersWithMeta({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 1,
    });
    expect(res101.candidates.map((c) => c.riderId)).toEqual([allIds[100]]);
    expect(res101.searchTruncated).toBe(false);

    // Available candidate beyond configured scan budget (50) -> explicit RIDER_SEARCH_SCAN_LIMIT_REACHED
    const searchTruncated = new RiderSearchService({
      locationRepository: makeFakeRepo(new Set([120])),
      availabilityRepository: fakeAvail,
      initialCount: 20,
      maxScanCount: 50,
    });
    await expect(
      searchTruncated.findNearestEligibleRiders({ pickupLat: 25.61, pickupLng: 85.12, limit: 1 }),
    ).rejects.toMatchObject({ code: 'RIDER_SEARCH_SCAN_LIMIT_REACHED', statusCode: 503 });

    // Entire radius genuinely exhausted -> [] with radiusExhausted=true
    const searchExhausted = new RiderSearchService({
      locationRepository: makeFakeRepo(new Set()),
      availabilityRepository: fakeAvail,
      initialCount: 20,
      maxScanCount: 500,
    });
    const exhaustedMeta = await searchExhausted.findNearestEligibleRidersWithMeta({
      pickupLat: 25.61,
      pickupLng: 85.12,
      limit: 1,
    });
    expect(exhaustedMeta.candidates).toEqual([]);
    expect(exhaustedMeta.radiusExhausted).toBe(true);
    expect(exhaustedMeta.searchTruncated).toBe(false);
  });

  it('Fix 5: propagates Redis pipeline/reply errors as 503 while marking inconsistent/out-of-bounds records offline', async () => {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const now = 1_700_000_100_000;

    // Pipeline command error -> 503 LOCATION_SERVICE_UNAVAILABLE
    const pipeErrRepo = new RiderLocationRepository({
      keyPrefix: 'tl-test-unit',
      redis: {
        status: 'ready',
        pipeline: () => ({
          time: () => undefined,
          zmscore: () => undefined,
          hgetall: () => undefined,
          exec: () =>
            Promise.resolve([
              [null, [String(Math.floor(now / 1000)), '0']],
              [null, [String(now - 1000)]],
              [new Error('READONLY You cannot write'), null],
            ]),
        }),
      } as unknown as Redis,
    });
    await expect(pipeErrRepo.getLatestLocationsBatch([id1])).rejects.toMatchObject({
      statusCode: 503,
      code: 'LOCATION_SERVICE_UNAVAILABLE',
    });

    // Pipeline connection failure -> 503 LOCATION_SERVICE_UNAVAILABLE
    const connFailRepo = new RiderLocationRepository({
      keyPrefix: 'tl-test-unit',
      redis: {
        status: 'ready',
        pipeline: () => ({
          time: () => undefined,
          zmscore: () => undefined,
          hgetall: () => undefined,
          exec: () => Promise.reject(new Error('Connection is closed')),
        }),
      } as unknown as Redis,
    });
    await expect(connFailRepo.getLatestLocationsBatch([id1])).rejects.toMatchObject({
      statusCode: 503,
      code: 'LOCATION_SERVICE_UNAVAILABLE',
    });

    // Unexpected GEOSEARCH reply -> 503 LOCATION_SERVICE_UNAVAILABLE
    const badGeoRepo = new RiderLocationRepository({
      keyPrefix: 'tl-test-unit',
      redis: {
        status: 'ready',
        call: () => Promise.resolve('UNEXPECTED_STRING_REPLY'),
      } as unknown as Redis,
    });
    await expect(badGeoRepo.searchGeoRadius(85.12, 25.61, 5, 10)).rejects.toMatchObject({
      statusCode: 503,
      code: 'LOCATION_SERVICE_UNAVAILABLE',
    });

    // Inconsistent score/hash, future timestamp, out-of-bounds stored coords -> online: false
    const inconsistentRepo = new RiderLocationRepository({
      keyPrefix: 'tl-test-unit',
      redis: {
        status: 'ready',
        pipeline: () => ({
          time: () => undefined,
          zmscore: () => undefined,
          hgetall: () => undefined,
          exec: () =>
            Promise.resolve([
              [null, [String(Math.floor(now / 1000)), '0']],
              [
                null,
                [String(now - 1000), String(now + 5000), String(now - 1000), String(now - 1000)],
              ],
              [null, { lat: '25.61', lng: '85.12', last_seen_ms: String(now - 2000) }], // mismatched score/hash
              [null, { lat: '25.61', lng: '85.12', last_seen_ms: String(now + 5000) }], // future ts
              [null, { lat: '95.0', lng: '85.12', last_seen_ms: String(now - 1000) }], // invalid stored lat
              [null, {}], // missing hash
            ]),
        }),
      } as unknown as Redis,
    });
    const res = await inconsistentRepo.getLatestLocationsBatch([id1, id1, id1, id1]);
    expect(res.every((r) => !r.online)).toBe(true);
    expect(res.every((r) => r.lastSeenAt === null && r.lastSeenMs === null)).toBe(true);
  });

  it('Task A: distinguishes fresh (<60s), exact 60s boundary, 75s stale (with or without lastSeenKey), and never-received', async () => {
    const now = Date.now();
    const idFresh = '00000000-0000-4000-8000-000000000011';
    const idBoundary = '00000000-0000-4000-8000-000000000012';
    const idStalePair = '00000000-0000-4000-8000-000000000013';
    const idStaleHashOnly = '00000000-0000-4000-8000-000000000014';
    const idNever = '00000000-0000-4000-8000-000000000015';

    const repo = new RiderLocationRepository({
      keyPrefix: 'tl-test-unit',
      offlineAfterSeconds: 60,
      redis: {
        status: 'ready',
        pipeline: () => ({
          time: () => undefined,
          zmscore: () => undefined,
          hgetall: () => undefined,
          exec: () =>
            Promise.resolve([
              [null, [String(Math.floor(now / 1000)), String((now % 1000) * 1000)]],
              [
                null,
                [String(now - 59_000), String(now - 60_000), String(now - 75_000), null, null],
              ],
              [null, { lat: '25.61', lng: '85.12', last_seen_ms: String(now - 59_000) }],
              [null, { lat: '25.61', lng: '85.12', last_seen_ms: String(now - 60_000) }],
              [null, { lat: '25.61', lng: '85.12', last_seen_ms: String(now - 75_000) }],
              [null, { lat: '25.61', lng: '85.12', last_seen_ms: String(now - 75_000) }],
              [null, {}],
            ]),
        }),
      } as unknown as Redis,
    });

    const results = await repo.getLatestLocationsBatch([
      idFresh,
      idBoundary,
      idStalePair,
      idStaleHashOnly,
      idNever,
    ]);

    expect(results[0]).toMatchObject({ online: true, lat: 25.61, lng: 85.12 });
    expect(results[0]?.lastSeenMs).toBe(now - 59_000);

    expect(results[1]).toMatchObject({ online: false, lat: null, lng: null });
    expect(results[1]?.lastSeenMs).toBe(now - 60_000);
    expect(results[1]?.lastSeenAt).toBe(new Date(now - 60_000).toISOString());

    expect(results[2]).toMatchObject({ online: false, lat: null, lng: null });
    expect(results[2]?.lastSeenMs).toBe(now - 75_000);

    expect(results[3]).toMatchObject({ online: false, lat: null, lng: null });
    expect(results[3]?.lastSeenMs).toBe(now - 75_000);

    expect(results[4]).toMatchObject({
      online: false,
      lat: null,
      lng: null,
      lastSeenMs: null,
      lastSeenAt: null,
    });
  });

  it('Fix 10: rejects production or non-local Redis test namespaces and endpoints', () => {
    expect(() => assertIsolatedRedisNamespace('')).toThrow();
    expect(() => assertIsolatedRedisNamespace('tomato-live')).toThrow();
    expect(() => assertIsolatedRedisNamespace('prod-prefix')).toThrow();
    expect(assertIsolatedRedisNamespace('tl-test-123')).toBe('tl-test-123');
    expect(assertIsolatedRedisNamespace('tl-bench-123')).toBe('tl-bench-123');

    const prevUrl = process.env['REDIS_URL'];
    try {
      process.env['REDIS_URL'] = 'redis://:pass@127.0.0.1:6379';
      expect(() => getVerifiedTestRedisConfig()).toThrow();
      process.env['REDIS_URL'] = 'redis://:pass@10.0.0.5:6380';
      expect(() => getVerifiedTestRedisConfig()).toThrow();
      process.env['REDIS_URL'] = 'redis://:pass@127.0.0.1:6380';
      expect(getVerifiedTestRedisConfig().port).toBe(6380);
    } finally {
      if (prevUrl !== undefined) process.env['REDIS_URL'] = prevUrl;
    }
  });
});
