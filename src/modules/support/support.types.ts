import type {
  DelayReason,
  OrderStatus,
  PaymentStatus,
  RefundStatus,
  SupportSource,
} from '../../generated/prisma/client.js';
import type {
  TrackingEtaConfidence,
  TrackingRiderLocationStatus,
} from '../tracking/tracking.types.js';

export type SupportToolName =
  | 'getOrderStatus'
  | 'getRiderLocation'
  | 'getEstimatedArrival'
  | 'getOrderTimeline'
  | 'getDelayReason';

export type SupportIntent =
  | 'ORDER_STATUS'
  | 'DELAY_INQUIRY'
  | 'PAYMENT_REFUND'
  | 'TRACKING_LOCATION'
  | 'ETA_INQUIRY'
  | 'CANCELLATION';

export type SupportLanguage = 'en' | 'hi' | 'hinglish';

export type SupportFactualSection =
  'STATUS' | 'PAYMENT' | 'REFUND' | 'RIDER' | 'ETA' | 'DELAY' | 'TIMELINE';

export interface SupportToolCallMetric {
  name: SupportToolName;
  ms: number;
}

export interface SupportTimelineItem {
  event_type: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus | null;
  occurred_at: string;
}

export type DispatchWaitReason = 'NO_ELIGIBLE_RIDER' | 'LOCATION_UNAVAILABLE' | 'RIDER_CONTENTION';

export interface DispatchWaitEvidence {
  reason: DispatchWaitReason;
  searchTruncated: boolean;
  observedAt: Date;
}

export interface SupportOrderFacts {
  orderId: string;
  customerId: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  refundStatus: RefundStatus;
  version: number;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  avgPrepMinutes: number;
  createdAt: Date;
  paidAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  dispatchRound: number;
  nextDispatchAt: Date | null;
  latestDispatchWait: DispatchWaitEvidence | null;
  assignedRiderId: string | null;
  acceptedOfferId: string | null;
  assignedAt: Date | null;
  latestPendingOffer: {
    id: string;
    offeredAt: Date;
    expiresAt: Date;
  } | null;
  latestExpiredOfferAt: Date | null;
  offerSummary: {
    totalOffers: number;
    pendingOffers: number;
    expiredOffers: number;
    acceptedOffers: number;
  };
  timeline: SupportTimelineItem[];
}

export interface SupportRiderLocationFacts {
  assigned: boolean;
  online: boolean;
  locationStatus: TrackingRiderLocationStatus | 'NOT_ASSIGNED' | 'TERMINAL_HIDDEN';
  lastSeenAt: string | null;
  approxDistanceKm: number | null;
  /** Internal-only coordinates used solely for server-side ETA computation; never serialized to LLM or response. */
  internalLat: number | null;
  internalLng: number | null;
}

export interface SupportEtaFacts {
  minutes: number | null;
  estimatedAt: string | null;
  confidence: TrackingEtaConfidence;
  method: string;
}

export interface SupportDelayClassification {
  delayReason: DelayReason;
  confidence: 'CONFIRMED' | 'POSSIBLE' | 'UNAVAILABLE';
  evidence: string;
}

export interface SupportAskResponse {
  order_id: string;
  answer: string;
  facts: {
    status: OrderStatus;
    payment_status: PaymentStatus;
    refund_status: RefundStatus;
    eta_minutes: number | null;
    delay_reason: DelayReason;
  };
  tools_called: SupportToolCallMetric[];
  source: 'llm' | 'fallback';
  model: string | null;
  request_id: string;
}

export interface SupportLogCreateInput {
  orderId: string;
  userId: string;
  intent: string;
  question: string;
  answer: string;
  source: SupportSource;
  model: string | null;
  toolsCalled: SupportToolCallMetric[];
  latencyMs: number;
}

export interface AdminDelayOrderItem {
  order_id: string;
  status: OrderStatus;
  delay_reason: DelayReason;
  confidence: 'CONFIRMED' | 'POSSIBLE' | 'UNAVAILABLE';
  evidence: string;
}

export interface AdminDelaysResponse {
  page: number;
  page_size: number;
  total_on_page: number;
  has_more: boolean;
  counts_scope: 'page';
  counts_by_reason: Partial<Record<DelayReason, number>>;
  orders: AdminDelayOrderItem[];
}
