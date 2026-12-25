import { performance } from 'node:perf_hooks';
import { Type, type FunctionDeclaration } from '@google/genai';
import {
  riderLocationRepository as defaultRiderLocationRepo,
  type RiderLocationRepository,
} from '../riders/rider-location.repository.js';
import {
  calculateDynamicEta,
  EtaSpeedTracker,
  getDefaultEtaConfig,
  haversineDistanceKm,
  sharedEtaSpeedTracker,
} from '../tracking/eta.service.js';
import { classifyOrderDelay } from './support-delay.service.js';
import type {
  SupportDelayClassification,
  SupportEtaFacts,
  SupportOrderFacts,
  SupportRiderLocationFacts,
  SupportToolCallMetric,
  SupportToolName,
} from './support.types.js';

export const ALLOWED_SUPPORT_TOOLS = new Set<SupportToolName>([
  'getOrderStatus',
  'getRiderLocation',
  'getEstimatedArrival',
  'getOrderTimeline',
  'getDelayReason',
]);

export function getSupportToolDeclarations(): FunctionDeclaration[] {
  return [
    {
      name: 'getOrderStatus',
      description:
        'Get the authoritative order lifecycle status, payment status, refund status, and dispatch offer summary for the authenticated order.',
      parameters: { type: Type.OBJECT, properties: {}, required: [] },
    },
    {
      name: 'getRiderLocation',
      description:
        'Get customer-safe rider assignment status, online freshness, and approximate distance to destination (never exposes private GPS coordinates or terminal rider details).',
      parameters: { type: Type.OBJECT, properties: {}, required: [] },
    },
    {
      name: 'getEstimatedArrival',
      description: 'Get the dynamic delivery ETA in minutes and confidence level.',
      parameters: { type: Type.OBJECT, properties: {}, required: [] },
    },
    {
      name: 'getOrderTimeline',
      description: 'Get the chronological customer-safe timeline of order lifecycle events.',
      parameters: { type: Type.OBJECT, properties: {}, required: [] },
    },
    {
      name: 'getDelayReason',
      description: 'Get deterministic delay classification and supporting evidence for the order.',
      parameters: { type: Type.OBJECT, properties: {}, required: [] },
    },
  ];
}

export class SupportToolError extends Error {
  public readonly code:
    'UNSUPPORTED_FUNCTION_CALL' | 'INVALID_FUNCTION_ARGUMENTS' | 'EXCESSIVE_TOOL_CALLS';

  constructor(
    code: 'UNSUPPORTED_FUNCTION_CALL' | 'INVALID_FUNCTION_ARGUMENTS' | 'EXCESSIVE_TOOL_CALLS',
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

export function validateToolArgs(name: string, args: unknown): SupportToolName {
  if (!ALLOWED_SUPPORT_TOOLS.has(name as SupportToolName)) {
    throw new SupportToolError('UNSUPPORTED_FUNCTION_CALL', `Unsupported tool requested: ${name}`);
  }
  if (args !== undefined && args !== null) {
    if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length > 0) {
      throw new SupportToolError('INVALID_FUNCTION_ARGUMENTS', `Tool ${name} accepts no arguments`);
    }
  }
  return name as SupportToolName;
}

export class SupportRequestFactsContext {
  private readonly order: SupportOrderFacts;
  private readonly riderLocationRepo: RiderLocationRepository;
  private readonly speedTracker: EtaSpeedTracker;
  private riderLocationPromise: Promise<SupportRiderLocationFacts> | null = null;
  private etaPromise: Promise<SupportEtaFacts> | null = null;
  private delayPromise: Promise<SupportDelayClassification> | null = null;
  public readonly toolsCalled: SupportToolCallMetric[] = [];

  constructor(options: {
    order: SupportOrderFacts;
    riderLocationRepo?: RiderLocationRepository;
    speedTracker?: EtaSpeedTracker;
  }) {
    this.order = options.order;
    this.riderLocationRepo = options.riderLocationRepo ?? defaultRiderLocationRepo;
    this.speedTracker = options.speedTracker ?? sharedEtaSpeedTracker;
  }

  public getOrder(): SupportOrderFacts {
    return this.order;
  }

  public getExecutedToolNames(): Set<SupportToolName> {
    return new Set(this.toolsCalled.map((t) => t.name));
  }

  public getRiderLocationFacts(): Promise<SupportRiderLocationFacts> {
    if (!this.riderLocationPromise) {
      this.riderLocationPromise = this.computeRiderLocationFacts();
    }
    return this.riderLocationPromise;
  }

  private async computeRiderLocationFacts(): Promise<SupportRiderLocationFacts> {
    const isTerminal = this.order.status === 'DELIVERED' || this.order.status === 'CANCELLED';
    if (isTerminal) {
      return {
        assigned: false,
        online: false,
        locationStatus: 'TERMINAL_HIDDEN',
        lastSeenAt: null,
        approxDistanceKm: null,
        internalLat: null,
        internalLng: null,
      };
    }

    if (!this.order.assignedRiderId) {
      return {
        assigned: false,
        online: false,
        locationStatus: 'NOT_ASSIGNED',
        lastSeenAt: null,
        approxDistanceKm: null,
        internalLat: null,
        internalLng: null,
      };
    }

    try {
      const latest = await this.riderLocationRepo.getLatestLocation(
        this.order.assignedRiderId.toLowerCase(),
      );
      if (!latest.online) {
        return {
          assigned: true,
          online: false,
          locationStatus: latest.lastSeenAt ? 'OFFLINE' : 'NEVER_RECEIVED',
          lastSeenAt: latest.lastSeenAt,
          approxDistanceKm: null,
          internalLat: null,
          internalLng: null,
        };
      }

      const distKm =
        latest.lat !== null && latest.lng !== null
          ? Number(
              haversineDistanceKm(
                latest.lat,
                latest.lng,
                this.order.dropLat,
                this.order.dropLng,
              ).toFixed(1),
            )
          : null;
      return {
        assigned: true,
        online: true,
        locationStatus: 'LIVE',
        lastSeenAt: latest.lastSeenAt,
        approxDistanceKm: distKm,
        internalLat: latest.lat,
        internalLng: latest.lng,
      };
    } catch {
      return {
        assigned: true,
        online: false,
        locationStatus: 'LOCATION_UNAVAILABLE',
        lastSeenAt: null,
        approxDistanceKm: null,
        internalLat: null,
        internalLng: null,
      };
    }
  }

  public getEtaFacts(): Promise<SupportEtaFacts> {
    if (!this.etaPromise) {
      this.etaPromise = this.computeEtaFacts();
    }
    return this.etaPromise;
  }

  private async computeEtaFacts(): Promise<SupportEtaFacts> {
    const riderLoc = await this.getRiderLocationFacts();
    const nowMs = Date.now();
    const isTerminal = this.order.status === 'DELIVERED' || this.order.status === 'CANCELLED';

    const etaRiderLocation =
      !isTerminal &&
      riderLoc.assigned &&
      (riderLoc.locationStatus === 'LIVE' ||
        riderLoc.locationStatus === 'OFFLINE' ||
        riderLoc.locationStatus === 'NEVER_RECEIVED' ||
        riderLoc.locationStatus === 'LOCATION_UNAVAILABLE')
        ? {
            lat: riderLoc.internalLat,
            lng: riderLoc.internalLng,
            status: riderLoc.locationStatus,
          }
        : null;

    const smoothedSpeed =
      !isTerminal && this.order.assignedRiderId
        ? this.speedTracker.getSmoothedSpeedKmh(this.order.assignedRiderId, nowMs)
        : null;

    const eta = calculateDynamicEta(
      {
        status: this.order.status,
        paymentStatus: this.order.paymentStatus,
        pickupLat: this.order.pickupLat,
        pickupLng: this.order.pickupLng,
        dropLat: this.order.dropLat,
        dropLng: this.order.dropLng,
        avgPrepMinutes: this.order.avgPrepMinutes,
        acceptedAtMs: this.order.acceptedAt ? this.order.acceptedAt.getTime() : null,
        deliveredAtMs: this.order.deliveredAt ? this.order.deliveredAt.getTime() : null,
        hasAssignedRider: !isTerminal && this.order.assignedRiderId !== null,
        riderLocation: etaRiderLocation,
        smoothedSpeedKmh: smoothedSpeed,
        nowMs,
      },
      getDefaultEtaConfig(),
    );

    return {
      minutes: eta.minutes,
      estimatedAt: eta.estimated_at,
      confidence: eta.confidence,
      method: eta.method,
    };
  }

  public getDelayClassification(): Promise<SupportDelayClassification> {
    if (!this.delayPromise) {
      this.delayPromise = this.computeDelayClassification();
    }
    return this.delayPromise;
  }

  private async computeDelayClassification(): Promise<SupportDelayClassification> {
    const [riderLoc, eta] = await Promise.all([this.getRiderLocationFacts(), this.getEtaFacts()]);
    return classifyOrderDelay({
      order: this.order,
      riderLocation: riderLoc,
      eta,
    });
  }

  public async executeTool(name: string, args: unknown): Promise<Record<string, unknown>> {
    const toolName = validateToolArgs(name, args);
    const t0 = performance.now();
    let result: Record<string, unknown>;

    switch (toolName) {
      case 'getOrderStatus': {
        result = {
          status: this.order.status,
          payment_status: this.order.paymentStatus,
          refund_status: this.order.refundStatus,
          rider_assigned: this.order.assignedRiderId !== null,
          pending_offers: this.order.offerSummary.pendingOffers,
          expired_offers: this.order.offerSummary.expiredOffers,
        };
        break;
      }
      case 'getRiderLocation': {
        const loc = await this.getRiderLocationFacts();
        result = {
          assigned: loc.assigned,
          online: loc.online,
          location_status: loc.locationStatus,
          last_seen_at: loc.lastSeenAt,
          approx_distance_km: loc.approxDistanceKm,
        };
        break;
      }
      case 'getEstimatedArrival': {
        const eta = await this.getEtaFacts();
        result = {
          eta_minutes: eta.minutes,
          estimated_at: eta.estimatedAt,
          confidence: eta.confidence,
          method: eta.method,
        };
        break;
      }
      case 'getOrderTimeline': {
        result = {
          events: this.order.timeline,
        };
        break;
      }
      case 'getDelayReason': {
        const delay = await this.getDelayClassification();
        result = {
          delay_reason: delay.delayReason,
          confidence: delay.confidence,
          evidence: delay.evidence,
        };
        break;
      }
    }

    const ms = Math.max(0, Math.round(performance.now() - t0));
    this.toolsCalled.push({ name: toolName, ms });
    return result;
  }
}
