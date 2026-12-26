import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { EligibleRiderCandidate } from '../riders/rider-location.types.js';
import {
  riderSearchService as defaultRiderSearchService,
  type RiderSearchService,
} from '../riders/rider-search.service.js';
import {
  computeRetryDelayMs,
  getDefaultDispatchPolicyConfig,
  type DispatchPolicyConfig,
} from './dispatch.policy.js';
import {
  dispatchRepository as defaultDispatchRepo,
  type DispatchRepository,
} from './dispatch.repository.js';

export type DispatchOrderOutcome =
  | { outcome: 'NOT_FOUND' }
  | { outcome: 'NOT_DISPATCHABLE' }
  | { outcome: 'ALREADY_ASSIGNED'; offerId: string; riderId: string }
  | { outcome: 'ACTIVE_OFFER_EXISTS'; offerId: string; riderId: string }
  | { outcome: 'SCHEDULED_IN_FUTURE'; nextDispatchAt: Date }
  | {
      outcome: 'OFFER_CREATED';
      offerId: string;
      riderId: string;
      dispatchRound: number;
      candidateRank: number;
      distanceM: number;
      expiresAt: Date;
      expiredPreviousOfferId: string | null;
    }
  | {
      outcome: 'RETRY_SCHEDULED';
      reason: 'NO_ELIGIBLE_RIDER' | 'RIDER_CONTENTION' | 'LOCATION_UNAVAILABLE';
      nextDispatchAt: Date | null;
      dispatchRound: number;
      searchTruncated: boolean;
    }
  | { outcome: 'STALE_OR_CLAIMED' };

export interface DispatchServiceOptions {
  repository?: DispatchRepository;
  riderSearchService?: RiderSearchService;
  policy?: Partial<DispatchPolicyConfig>;
  logger?: Logger;
}

export class DispatchService {
  private readonly repository: DispatchRepository;
  private readonly riderSearch: RiderSearchService;
  private readonly policy: DispatchPolicyConfig;
  private readonly logger: Logger;

  constructor(options: DispatchServiceOptions = {}) {
    this.repository = options.repository ?? defaultDispatchRepo;
    this.riderSearch = options.riderSearchService ?? defaultRiderSearchService;
    this.policy = {
      ...getDefaultDispatchPolicyConfig(),
      ...options.policy,
    };
    this.logger = options.logger ?? defaultLogger;
  }

  private async selectCandidatesWithRotation(input: {
    pickupLat: number;
    pickupLng: number;
    attemptedRiders: ReadonlyArray<{ riderId: string; lastOfferedAt: Date }>;
    attemptedRiderIds: ReadonlyArray<string>;
    lastAttemptedRiderId: string | null;
  }): Promise<{
    candidates: EligibleRiderCandidate[];
    searchTruncated: boolean;
  }> {
    // 1. Prefer nearest eligible riders who have never received an offer for this order
    const primary = await this.riderSearch.findNearestEligibleRidersWithMeta({
      pickupLat: input.pickupLat,
      pickupLng: input.pickupLng,
      limit: this.policy.candidateLimit,
      excludeRiderIds: input.attemptedRiderIds,
    });
    if (primary.candidates.length > 0 || input.attemptedRiders.length === 0) {
      return {
        candidates: primary.candidates,
        searchTruncated: primary.searchTruncated,
      };
    }

    // 2. All nearby eligible riders were attempted: bounded search including attempted riders
    //    outside the first page, then sort by oldest last_offered_at (fair round-robin rotation).
    const rotationLimit = Math.min(
      200,
      Math.max(
        this.policy.candidateLimit,
        input.attemptedRiders.length + this.policy.candidateLimit,
      ),
    );
    const pool = await this.riderSearch.findNearestEligibleRidersWithMeta({
      pickupLat: input.pickupLat,
      pickupLng: input.pickupLng,
      limit: rotationLimit,
    });
    if (pool.candidates.length === 0) {
      return {
        candidates: [],
        searchTruncated: pool.searchTruncated,
      };
    }

    const lastOfferedMsByRider = new Map<string, number>();
    for (const item of input.attemptedRiders) {
      lastOfferedMsByRider.set(item.riderId.toLowerCase(), item.lastOfferedAt.getTime());
    }
    const lastAttempted = input.lastAttemptedRiderId?.toLowerCase() ?? null;

    const sorted = [...pool.candidates].sort((a, b) => {
      const aId = a.riderId.toLowerCase();
      const bId = b.riderId.toLowerCase();
      const aMs = lastOfferedMsByRider.get(aId);
      const bMs = lastOfferedMsByRider.get(bId);

      // Unattempted riders first (if any appeared concurrently)
      if (aMs === undefined && bMs !== undefined) return -1;
      if (aMs !== undefined && bMs === undefined) return 1;

      if (aMs !== undefined && bMs !== undefined) {
        if (aMs !== bMs) {
          return aMs - bMs; // Longest-ago offered rider first
        }
        // Tie-breaker: avoid immediately repeating the most recent rider when another exists
        const aIsLast = lastAttempted !== null && aId === lastAttempted ? 1 : 0;
        const bIsLast = lastAttempted !== null && bId === lastAttempted ? 1 : 0;
        if (aIsLast !== bIsLast) {
          return aIsLast - bIsLast;
        }
      }

      return a.distanceMeters - b.distanceMeters || aId.localeCompare(bId);
    });

    return {
      candidates: sorted,
      searchTruncated: pool.searchTruncated,
    };
  }

  public async dispatchOrder(
    orderIdInput: string,
    meta?: { jobId?: string | undefined; attempt?: number },
  ): Promise<DispatchOrderOutcome> {
    const startMs = Date.now();
    const orderId = orderIdInput.toLowerCase();

    this.logger.debug(
      {
        order_id: orderId,
        job_id: meta?.jobId,
        attempt: meta?.attempt,
      },
      'Dispatch started for order',
    );

    // Transaction T1: Lock order, expire overdue offer if present, recover orphan, and load snapshot
    const prep = await this.repository.prepareOrderForDispatch(orderId);

    switch (prep.kind) {
      case 'NOT_FOUND':
        return { outcome: 'NOT_FOUND' };
      case 'NOT_DISPATCHABLE':
        return { outcome: 'NOT_DISPATCHABLE' };
      case 'ALREADY_ASSIGNED':
        return {
          outcome: 'ALREADY_ASSIGNED',
          offerId: prep.offerId,
          riderId: prep.riderId,
        };
      case 'ACTIVE_OFFER_EXISTS':
        return {
          outcome: 'ACTIVE_OFFER_EXISTS',
          offerId: prep.offerId,
          riderId: prep.riderId,
        };
      case 'SCHEDULED_IN_FUTURE':
        this.logger.debug(
          {
            order_id: orderId,
            dispatch_round: prep.dispatchRound,
            outcome: 'scheduled_in_future',
          },
          'Dispatch skipped because next_dispatch_at is in the future',
        );
        return {
          outcome: 'SCHEDULED_IN_FUTURE',
          nextDispatchAt: prep.nextDispatchAt,
        };
      case 'READY_FOR_SELECTION':
        break;
    }

    if (prep.expiredOfferId) {
      this.logger.info(
        {
          order_id: orderId,
          offer_id: prep.expiredOfferId,
          rider_id: prep.expiredRiderId,
          dispatch_round: prep.dispatchRound,
          outcome: 'offer_expired',
        },
        'Expired dispatch offer and released reservation',
      );
    }

    // Step 2: Candidate selection outside PostgreSQL transactions
    let candidates: EligibleRiderCandidate[];
    let searchTruncated: boolean;

    try {
      const searchResult = await this.selectCandidatesWithRotation({
        pickupLat: prep.pickupLat,
        pickupLng: prep.pickupLng,
        attemptedRiders: prep.attemptedRiders,
        attemptedRiderIds: prep.attemptedRiderIds,
        lastAttemptedRiderId: prep.lastAttemptedRiderId,
      });
      candidates = searchResult.candidates;
      searchTruncated = searchResult.searchTruncated;
    } catch (err) {
      if (err instanceof AppError && err.code === 'LOCATION_SERVICE_UNAVAILABLE') {
        const delayMs = computeRetryDelayMs('LOCATION_UNAVAILABLE', this.policy);
        const retryRes = await this.repository.scheduleDispatchRetry({
          orderId,
          expectedDispatchRound: prep.dispatchRound,
          expectedVersion: prep.version,
          delayMs,
          reason: 'LOCATION_UNAVAILABLE',
          searchTruncated: false,
        });
        if (retryRes.kind === 'STALE_OR_CLAIMED') {
          return { outcome: 'STALE_OR_CLAIMED' };
        }
        this.logger.warn(
          {
            order_id: orderId,
            dispatch_round: prep.dispatchRound,
            outcome: 'location_unavailable_retry_scheduled',
            processing_latency_ms: Date.now() - startMs,
          },
          'Redis location service unavailable during dispatch; retry scheduled',
        );
        return {
          outcome: 'RETRY_SCHEDULED',
          reason: 'LOCATION_UNAVAILABLE',
          nextDispatchAt: retryRes.nextDispatchAt,
          dispatchRound: prep.dispatchRound,
          searchTruncated: false,
        };
      }
      throw err;
    }

    if (candidates.length === 0) {
      const delayMs = computeRetryDelayMs('NO_ELIGIBLE_RIDER', this.policy);
      const retryRes = await this.repository.scheduleDispatchRetry({
        orderId,
        expectedDispatchRound: prep.dispatchRound,
        expectedVersion: prep.version,
        delayMs,
        reason: 'NO_ELIGIBLE_RIDER',
        searchTruncated,
      });
      if (retryRes.kind === 'STALE_OR_CLAIMED') {
        return { outcome: 'STALE_OR_CLAIMED' };
      }
      this.logger.debug(
        {
          order_id: orderId,
          dispatch_round: prep.dispatchRound,
          candidate_count: 0,
          outcome: 'no_eligible_rider_retry_scheduled',
          processing_latency_ms: Date.now() - startMs,
        },
        'No eligible rider available; retry scheduled',
      );
      return {
        outcome: 'RETRY_SCHEDULED',
        reason: 'NO_ELIGIBLE_RIDER',
        nextDispatchAt: retryRes.nextDispatchAt,
        dispatchRound: prep.dispatchRound,
        searchTruncated,
      };
    }

    let locationUnavailable = false;

    // Step 3: Attempt T2 reservation per candidate in nearest-first rank order
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (!candidate) continue;
      const candidateRank = idx + 1;

      // Revalidate freshness/radius before T2 if falling back after an earlier contention or always lightweight
      let distanceMeters = candidate.distanceMeters;
      if (idx > 0) {
        try {
          const reval = await this.riderSearch.revalidateCandidateForPickup({
            riderId: candidate.riderId,
            pickupLat: prep.pickupLat,
            pickupLng: prep.pickupLng,
          });
          if (!reval.eligible) {
            continue;
          }
          distanceMeters = reval.candidate.distanceMeters;
        } catch (err) {
          if (err instanceof AppError && err.code === 'LOCATION_SERVICE_UNAVAILABLE') {
            locationUnavailable = true;
            break;
          }
          throw err;
        }
      }

      this.logger.debug(
        {
          order_id: orderId,
          rider_id: candidate.riderId,
          dispatch_round: prep.dispatchRound,
          candidate_count: candidates.length,
          distance_m: Math.round(distanceMeters),
        },
        'Dispatch candidate selected',
      );

      const reserveRes = await this.repository.reserveOfferForCandidate({
        orderId,
        riderId: candidate.riderId,
        expectedDispatchRound: prep.dispatchRound,
        expectedVersion: prep.version,
        candidateRank,
        distanceMeters,
        ttlMs: this.policy.offerTtlMs,
      });

      switch (reserveRes.kind) {
        case 'OFFER_CREATED':
          this.logger.info(
            {
              order_id: orderId,
              offer_id: reserveRes.offerId,
              rider_id: reserveRes.riderId,
              dispatch_round: reserveRes.dispatchRound,
              distance_m: reserveRes.distanceM,
              processing_latency_ms: Date.now() - startMs,
              outcome: 'offer_created',
            },
            'Dispatch offer created',
          );
          return {
            outcome: 'OFFER_CREATED',
            offerId: reserveRes.offerId,
            riderId: reserveRes.riderId,
            dispatchRound: reserveRes.dispatchRound,
            candidateRank: reserveRes.candidateRank,
            distanceM: reserveRes.distanceM,
            expiresAt: reserveRes.expiresAt,
            expiredPreviousOfferId: prep.expiredOfferId,
          };

        case 'RIDER_FULL':
          this.logger.debug(
            {
              order_id: orderId,
              rider_id: candidate.riderId,
              dispatch_round: prep.dispatchRound,
              outcome: 'rider_full_skipped',
            },
            'Candidate rider reached capacity before reservation; trying next candidate',
          );
          continue;

        case 'ALREADY_CLAIMED':
        case 'STALE_WORK':
          this.logger.debug(
            {
              order_id: orderId,
              dispatch_round: prep.dispatchRound,
              outcome: reserveRes.kind.toLowerCase(),
            },
            'Dispatch reservation skipped due to existing claim or stale work',
          );
          return { outcome: 'STALE_OR_CLAIMED' };

        case 'NOT_DISPATCHABLE':
          return { outcome: 'NOT_DISPATCHABLE' };
      }
    }

    if (locationUnavailable) {
      const delayMs = computeRetryDelayMs('LOCATION_UNAVAILABLE', this.policy);
      const retryRes = await this.repository.scheduleDispatchRetry({
        orderId,
        expectedDispatchRound: prep.dispatchRound,
        expectedVersion: prep.version,
        delayMs,
        reason: 'LOCATION_UNAVAILABLE',
        searchTruncated,
      });
      if (retryRes.kind === 'STALE_OR_CLAIMED') {
        return { outcome: 'STALE_OR_CLAIMED' };
      }
      this.logger.warn(
        {
          order_id: orderId,
          dispatch_round: prep.dispatchRound,
          outcome: 'location_unavailable_retry_scheduled',
          processing_latency_ms: Date.now() - startMs,
        },
        'Redis location service unavailable during candidate revalidation; retry scheduled',
      );
      return {
        outcome: 'RETRY_SCHEDULED',
        reason: 'LOCATION_UNAVAILABLE',
        nextDispatchAt: retryRes.nextDispatchAt,
        dispatchRound: prep.dispatchRound,
        searchTruncated,
      };
    }

    // All selected candidates became full or ineligible before reservation -> short contention retry
    const delayMs = computeRetryDelayMs('RIDER_CONTENTION', this.policy);
    const retryRes = await this.repository.scheduleDispatchRetry({
      orderId,
      expectedDispatchRound: prep.dispatchRound,
      expectedVersion: prep.version,
      delayMs,
      reason: 'RIDER_CONTENTION',
      searchTruncated,
    });
    if (retryRes.kind === 'STALE_OR_CLAIMED') {
      return { outcome: 'STALE_OR_CLAIMED' };
    }

    this.logger.debug(
      {
        order_id: orderId,
        dispatch_round: prep.dispatchRound,
        candidate_count: candidates.length,
        outcome: 'contention_retry_scheduled',
        processing_latency_ms: Date.now() - startMs,
      },
      'All candidate riders became unavailable; contention retry scheduled',
    );

    return {
      outcome: 'RETRY_SCHEDULED',
      reason: 'RIDER_CONTENTION',
      nextDispatchAt: retryRes.nextDispatchAt,
      dispatchRound: prep.dispatchRound,
      searchTruncated,
    };
  }
}

export const dispatchService = new DispatchService();
