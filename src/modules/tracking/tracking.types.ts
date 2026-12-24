import type { OrderStatus, PaymentStatus } from '../../generated/prisma/client.js';

export type TrackingEventType = 'snapshot' | 'status' | 'assigned' | 'location' | 'eta' | 'offline';

export type TrackingDispatchState =
  'UNASSIGNED' | 'WAITING_FOR_RIDER' | 'ASSIGNED' | 'COMPLETED' | 'CANCELLED';

export type TrackingRiderLocationStatus =
  'LIVE' | 'OFFLINE' | 'LOCATION_UNAVAILABLE' | 'NEVER_RECEIVED';

export type TrackingEtaConfidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNAVAILABLE';

export type TrackingEtaMethod =
  'DISTANCE_SPEED' | 'PREP_PLUS_DISTANCE' | 'DELIVERED' | 'UNAVAILABLE';

export interface TrackingRiderPayload {
  id: string;
  lat: number | null;
  lng: number | null;
  last_seen_at: string | null;
  online: boolean;
  location_status: TrackingRiderLocationStatus;
}

export interface TrackingEtaPayload {
  minutes: number | null;
  estimated_at: string | null;
  confidence: TrackingEtaConfidence;
  method: TrackingEtaMethod;
}

export interface TrackingSnapshotPayload {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_state: TrackingDispatchState;
  rider: TrackingRiderPayload | null;
  eta: TrackingEtaPayload;
  version: number;
  timestamp: string;
}

export type TrackingPubSubMessage =
  | {
      kind: 'order_event';
      eventType: 'status' | 'assigned';
      orderId: string;
      status?: OrderStatus;
      paymentStatus?: PaymentStatus;
      riderId?: string;
      version?: number;
      emittedAtMs: number;
    }
  | {
      kind: 'rider_location';
      riderId: string;
      lat: number;
      lng: number;
      lastSeenAt: string;
      lastSeenMs: number;
    };
