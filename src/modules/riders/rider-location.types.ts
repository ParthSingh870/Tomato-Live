export interface Coordinates {
  lat: number;
  lng: number;
}

export interface RiderLocationUpdateResult {
  rider_id: string;
  online: boolean;
  location: Coordinates;
  last_seen_at: string;
}

export interface LatestRiderLocation {
  riderId: string;
  lat: number | null;
  lng: number | null;
  lastSeenAt: string | null;
  lastSeenMs: number | null;
  online: boolean;
}

export interface NearestEligibleRidersQuery {
  pickupLat: number;
  pickupLng: number;
  radiusKm?: number;
  limit?: number;
  excludeRiderIds?: ReadonlyArray<string>;
}

export interface EligibleRiderCandidate {
  riderId: string;
  distanceMeters: number;
  lastSeenAt: string;
  capacity: number;
  reserved: number;
  activeLoad: number;
  availableSlots: number;
}

export interface NearestEligibleRidersResult {
  candidates: EligibleRiderCandidate[];
  radiusExhausted: boolean;
  searchTruncated: boolean;
  candidatesExamined: number;
  expansions: number;
}

export type CandidateRevalidationResult =
  | {
      eligible: true;
      candidate: EligibleRiderCandidate;
    }
  | {
      eligible: false;
      reason: 'OFFLINE_OR_MISSING' | 'OUT_OF_RADIUS' | 'INSUFFICIENT_CAPACITY';
    };

export interface StaleRiderCleanupResult {
  removed: number;
  scanned: number;
  nowMs: number;
}
