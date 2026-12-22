import type { Logger } from 'pino';
import { env } from '../../config/env.js';
import { logger as defaultLogger } from '../../config/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  isRiderCapacityEligible,
  riderAvailabilityRepository as defaultAvailabilityRepo,
  type RiderAvailabilityRepository,
} from './rider-availability.repository.js';
import {
  riderLocationRepository as defaultLocationRepo,
  type RiderLocationRepository,
} from './rider-location.repository.js';
import type {
  CandidateRevalidationResult,
  EligibleRiderCandidate,
  NearestEligibleRidersQuery,
  NearestEligibleRidersResult,
} from './rider-location.types.js';
import { assertValidRedisGeoCoordinates } from './rider.schemas.js';

const EARTH_RADIUS_METERS = 6_371_000;
const METADATA_BATCH_SIZE = 200;

export interface RiderSearchServiceOptions {
  locationRepository?: RiderLocationRepository;
  availabilityRepository?: RiderAvailabilityRepository;
  initialCount?: number;
  defaultRadiusKm?: number;
  maxScanCount?: number;
  logger?: Logger;
}

/**
 * Great-circle Haversine distance in meters (mean Earth radius 6,371,000 m),
 * handling negative/zero coordinates and shortest antimeridian wraparound across +/-180 lng.
 */
export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  // Shortest angular delta across +/-180 longitude boundary
  const wrappedDLngDeg = ((lng2 - lng1 + 540) % 360) - 180;
  const dLng = toRad(wrappedDLngDeg);

  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinHalfLng * sinHalfLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));

  return Math.round(EARTH_RADIUS_METERS * c * 100) / 100;
}

export function sortEligibleCandidates(
  candidates: ReadonlyArray<EligibleRiderCandidate>,
): EligibleRiderCandidate[] {
  return [...candidates].sort(
    (a, b) => a.distanceMeters - b.distanceMeters || a.riderId.localeCompare(b.riderId),
  );
}

export class RiderSearchService {
  private readonly locationRepo: RiderLocationRepository;
  private readonly availabilityRepo: RiderAvailabilityRepository;
  private readonly initialCount: number;
  private readonly defaultRadiusKm: number;
  private readonly maxScanCount: number;
  private readonly logger?: Logger | undefined;

  constructor(options: RiderSearchServiceOptions = {}) {
    this.locationRepo = options.locationRepository ?? defaultLocationRepo;
    this.availabilityRepo = options.availabilityRepository ?? defaultAvailabilityRepo;
    this.initialCount = options.initialCount ?? env.RIDER_SEARCH_INITIAL_COUNT;
    this.defaultRadiusKm = options.defaultRadiusKm ?? env.RIDER_SEARCH_RADIUS_KM;
    this.maxScanCount = options.maxScanCount ?? env.RIDER_SEARCH_MAX_SCAN_COUNT;
    this.logger = options.logger;
  }

  private getLogger(): Logger {
    return this.logger ?? defaultLogger;
  }

  public async findNearestEligibleRidersWithMeta(
    query: NearestEligibleRidersQuery,
  ): Promise<NearestEligibleRidersResult> {
    assertValidRedisGeoCoordinates(query.pickupLat, query.pickupLng);

    const radiusKm = query.radiusKm ?? this.defaultRadiusKm;
    const limit = query.limit ?? 10;

    if (!Number.isFinite(radiusKm) || radiusKm <= 0) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Search radius must be a positive number',
      });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Candidate limit must be an integer between 1 and 200',
      });
    }

    const radiusMeters = radiusKm * 1000;
    const startMs = Date.now();
    const excluded = new Set((query.excludeRiderIds ?? []).map((id) => id.toLowerCase()));
    const examined = new Set<string>();
    const eligible: EligibleRiderCandidate[] = [];

    let excludedStaleCount = 0;
    let excludedOutOfRadiusCount = 0;
    let excludedCapacityCount = 0;
    let expansions = 0;
    let radiusExhausted = false;
    let searchTruncated = false;

    let searchCount = Math.min(this.maxScanCount, Math.max(this.initialCount, limit * 4));

    while (searchCount <= this.maxScanCount) {
      expansions += 1;
      const geoResults = await this.locationRepo.searchGeoRadius(
        query.pickupLng,
        query.pickupLat,
        radiusKm,
        searchCount,
      );

      const newBatch = geoResults.filter((g) => {
        if (examined.has(g.riderId)) {
          return false;
        }
        examined.add(g.riderId);
        return !excluded.has(g.riderId);
      });

      for (let offset = 0; offset < newBatch.length; offset += METADATA_BATCH_SIZE) {
        const chunk = newBatch.slice(offset, offset + METADATA_BATCH_SIZE);
        const batchIds = chunk.map((g) => g.riderId);
        const freshnessList = await this.locationRepo.getLatestLocationsBatch(batchIds);

        const inRadiusFresh: Array<{
          riderId: string;
          distanceMeters: number;
          lastSeenAt: string;
        }> = [];

        for (const loc of freshnessList) {
          if (!loc.online || loc.lat === null || loc.lng === null || loc.lastSeenAt === null) {
            excludedStaleCount += 1;
            continue;
          }

          const actualDistanceMeters = haversineDistanceMeters(
            query.pickupLat,
            query.pickupLng,
            loc.lat,
            loc.lng,
          );
          if (actualDistanceMeters > radiusMeters) {
            excludedOutOfRadiusCount += 1;
            continue;
          }

          inRadiusFresh.push({
            riderId: loc.riderId,
            distanceMeters: actualDistanceMeters,
            lastSeenAt: loc.lastSeenAt,
          });
        }

        if (inRadiusFresh.length > 0) {
          const capacityMap = await this.availabilityRepo.findRiderCapacities(
            inRadiusFresh.map((item) => item.riderId),
          );

          for (const item of inRadiusFresh) {
            const cap = capacityMap.get(item.riderId);
            if (!cap || !isRiderCapacityEligible(cap)) {
              excludedCapacityCount += 1;
              continue;
            }

            eligible.push({
              riderId: item.riderId,
              distanceMeters: item.distanceMeters,
              lastSeenAt: item.lastSeenAt,
              capacity: cap.capacity,
              reserved: cap.reserved,
              activeLoad: cap.activeLoad,
              availableSlots: cap.capacity - cap.reserved - cap.activeLoad,
            });
          }
        }
      }

      radiusExhausted = geoResults.length < searchCount;
      if (radiusExhausted) {
        break;
      }

      if (eligible.length >= limit) {
        const sortedSoFar = sortEligibleCandidates(eligible);
        const kthDistance = sortedSoFar[limit - 1]?.distanceMeters ?? Number.POSITIVE_INFINITY;
        const boundaryDistance =
          geoResults[geoResults.length - 1]?.distanceMeters ?? Number.POSITIVE_INFINITY;
        // Stop only when GEO boundary strictly exceeds kth actual distance so boundary ties are not cut off
        if (boundaryDistance > kthDistance) {
          break;
        }
      }

      if (searchCount === this.maxScanCount) {
        searchTruncated = true;
        break;
      }
      searchCount = Math.min(searchCount * 2, this.maxScanCount);
    }

    const sorted = sortEligibleCandidates(eligible).slice(0, limit);

    this.getLogger().debug(
      {
        search_latency_ms: Date.now() - startMs,
        candidates_examined: examined.size,
        eligible_count: sorted.length,
        excluded_stale_count: excludedStaleCount,
        excluded_out_of_radius_count: excludedOutOfRadiusCount,
        excluded_capacity_count: excludedCapacityCount,
        expansions,
        radius_exhausted: radiusExhausted,
        search_truncated: searchTruncated,
      },
      'Nearest eligible rider search completed',
    );

    return {
      candidates: sorted,
      radiusExhausted,
      searchTruncated,
      candidatesExamined: examined.size,
      expansions,
    };
  }

  public async findNearestEligibleRiders(
    query: NearestEligibleRidersQuery,
  ): Promise<EligibleRiderCandidate[]> {
    const result = await this.findNearestEligibleRidersWithMeta(query);
    if (result.candidates.length === 0 && result.searchTruncated) {
      throw new AppError({
        statusCode: 503,
        code: 'RIDER_SEARCH_SCAN_LIMIT_REACHED',
        message: 'Rider search scan budget reached before exhausting search radius',
      });
    }
    return result.candidates;
  }

  /**
   * Reusable Phase 7 pre-offer revalidation check.
   * Verifies current Redis location freshness and Haversine distance against pickup/radius,
   * followed by PostgreSQL capacity eligibility, without creating any offer or holding DB locks across Redis.
   */
  public async revalidateCandidateForPickup(input: {
    riderId: string;
    pickupLat: number;
    pickupLng: number;
    radiusKm?: number;
  }): Promise<CandidateRevalidationResult> {
    assertValidRedisGeoCoordinates(input.pickupLat, input.pickupLng);
    const radiusKm = input.radiusKm ?? this.defaultRadiusKm;
    if (!Number.isFinite(radiusKm) || radiusKm <= 0) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Search radius must be a positive number',
      });
    }

    const normalizedId = input.riderId.toLowerCase();
    const latest = await this.locationRepo.getLatestLocation(normalizedId);
    if (
      !latest.online ||
      latest.lat === null ||
      latest.lng === null ||
      latest.lastSeenAt === null
    ) {
      return { eligible: false, reason: 'OFFLINE_OR_MISSING' };
    }

    const distanceMeters = haversineDistanceMeters(
      input.pickupLat,
      input.pickupLng,
      latest.lat,
      latest.lng,
    );
    if (distanceMeters > radiusKm * 1000) {
      return { eligible: false, reason: 'OUT_OF_RADIUS' };
    }

    const capacityMap = await this.availabilityRepo.findRiderCapacities([normalizedId]);
    const cap = capacityMap.get(normalizedId);
    if (!cap || !isRiderCapacityEligible(cap)) {
      return { eligible: false, reason: 'INSUFFICIENT_CAPACITY' };
    }

    return {
      eligible: true,
      candidate: {
        riderId: normalizedId,
        distanceMeters,
        lastSeenAt: latest.lastSeenAt,
        capacity: cap.capacity,
        reserved: cap.reserved,
        activeLoad: cap.activeLoad,
        availableSlots: cap.capacity - cap.reserved - cap.activeLoad,
      },
    };
  }
}

export const riderSearchService = new RiderSearchService();
