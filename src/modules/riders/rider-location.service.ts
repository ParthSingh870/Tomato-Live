import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import {
  trackingPublisher as defaultTrackingPublisher,
  type TrackingPublisher,
} from '../tracking/tracking.publisher.js';
import {
  riderLocationRepository as defaultRepository,
  type RiderLocationRepository,
} from './rider-location.repository.js';
import type { LatestRiderLocation, RiderLocationUpdateResult } from './rider-location.types.js';

export interface RiderLocationServiceOptions {
  repository?: RiderLocationRepository;
  logger?: Logger;
  trackingPublisher?: TrackingPublisher;
}

export class RiderLocationService {
  private readonly repository: RiderLocationRepository;
  private readonly logger?: Logger | undefined;
  private readonly trackingPublisher: TrackingPublisher;

  constructor(options: RiderLocationServiceOptions = {}) {
    this.repository = options.repository ?? defaultRepository;
    this.logger = options.logger;
    this.trackingPublisher = options.trackingPublisher ?? defaultTrackingPublisher;
  }

  private getLogger(): Logger {
    return this.logger ?? defaultLogger;
  }

  public async updateRiderLocation(input: {
    riderId: string;
    actor: AuthenticatedPrincipal;
    lat: number;
    lng: number;
  }): Promise<RiderLocationUpdateResult> {
    const normalizedRiderId = input.riderId.toLowerCase();

    if (input.actor.role !== 'RIDER' || input.actor.id.toLowerCase() !== normalizedRiderId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Riders may only update their own location',
      });
    }

    const startMs = Date.now();
    const stored = await this.repository.updateLocation(normalizedRiderId, input.lat, input.lng);

    const parsedMs = Date.parse(stored.lastSeenAt);
    void this.trackingPublisher.publishRiderLocation({
      kind: 'rider_location',
      riderId: normalizedRiderId,
      lat: input.lat,
      lng: input.lng,
      lastSeenAt: stored.lastSeenAt,
      lastSeenMs: Number.isFinite(parsedMs) ? parsedMs : Date.now(),
    });

    this.getLogger().debug(
      {
        rider_id: normalizedRiderId,
        location_update_latency_ms: Date.now() - startMs,
      },
      'Rider location updated',
    );

    return {
      rider_id: normalizedRiderId,
      online: true,
      location: {
        lat: input.lat,
        lng: input.lng,
      },
      last_seen_at: stored.lastSeenAt,
    };
  }

  public async getLatestRiderLocation(riderId: string): Promise<LatestRiderLocation> {
    return this.repository.getLatestLocation(riderId);
  }
}

export const riderLocationService = new RiderLocationService();
