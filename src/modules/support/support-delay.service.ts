import type {
  SupportDelayClassification,
  SupportEtaFacts,
  SupportOrderFacts,
  SupportRiderLocationFacts,
} from './support.types.js';

export const DELAY_THRESHOLDS_MS = {
  RESTAURANT_ACCEPTANCE_MAX_MS: 5 * 60_000,
  PREP_BUFFER_MS: 5 * 60_000,
  READY_DISPATCH_GRACE_MS: 2 * 60_000,
  STALLED_RETRY_GRACE_MS: 15_000,
  PENDING_OFFER_WAIT_MS: 3 * 60_000,
  RIDER_TO_RESTAURANT_MAX_MS: 10 * 60_000,
  IN_TRANSIT_POSSIBLE_ETA_MINUTES: 25,
  IN_TRANSIT_CONFIRMED_MS: 35 * 60_000,
} as const;

export function classifyOrderDelay(input: {
  order: SupportOrderFacts;
  riderLocation: SupportRiderLocationFacts;
  eta: SupportEtaFacts;
  nowMs?: number;
}): SupportDelayClassification {
  const nowMs = input.nowMs ?? Date.now();
  const { order, riderLocation, eta } = input;

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return {
      delayReason: 'NONE',
      confidence: 'CONFIRMED',
      evidence: `Order is in terminal status ${order.status}`,
    };
  }

  if (order.status === 'PLACED') {
    if (order.paymentStatus === 'PENDING') {
      return {
        delayReason: 'PAYMENT_PENDING',
        confidence: 'CONFIRMED',
        evidence: 'Order is awaiting payment confirmation',
      };
    }
    const paidMs = order.paidAt ? order.paidAt.getTime() : order.createdAt.getTime();
    if (nowMs - paidMs > DELAY_THRESHOLDS_MS.RESTAURANT_ACCEPTANCE_MAX_MS) {
      return {
        delayReason: 'RESTAURANT_ACCEPTANCE_DELAY',
        confidence: 'CONFIRMED',
        evidence: 'Payment succeeded more than 5 minutes ago and restaurant has not accepted yet',
      };
    }
    return {
      delayReason: 'NONE',
      confidence: 'CONFIRMED',
      evidence: 'Order paid and awaiting restaurant acceptance within normal window',
    };
  }

  if (order.status === 'ACCEPTED') {
    const acceptedMs = order.acceptedAt ? order.acceptedAt.getTime() : order.createdAt.getTime();
    const expectedPrepMs = order.avgPrepMinutes * 60_000 + DELAY_THRESHOLDS_MS.PREP_BUFFER_MS;
    if (nowMs - acceptedMs > expectedPrepMs) {
      return {
        delayReason: 'PREPARATION_DELAY',
        confidence: 'CONFIRMED',
        evidence: `Preparation exceeded ${String(order.avgPrepMinutes)} min + 5 min buffer`,
      };
    }
    return {
      delayReason: 'NONE',
      confidence: 'CONFIRMED',
      evidence: 'Order is within expected restaurant preparation time',
    };
  }

  if (order.status === 'READY') {
    if (!order.assignedRiderId) {
      const readyMs = order.readyAt ? order.readyAt.getTime() : order.createdAt.getTime();
      const readyAgeMs = nowMs - readyMs;

      // Case 1: Active pending offer exists — check deadline first, then measure CURRENT offer age
      if (order.latestPendingOffer) {
        if (order.latestPendingOffer.expiresAt.getTime() <= nowMs) {
          return {
            delayReason: 'OFFERS_TIMED_OUT',
            confidence: 'CONFIRMED',
            evidence: 'A rider offer deadline passed and reassignment is awaiting processing',
          };
        }
        const offerAgeMs = nowMs - order.latestPendingOffer.offeredAt.getTime();
        if (order.offerSummary.expiredOffers > 0) {
          return {
            delayReason: 'OFFERS_TIMED_OUT',
            confidence: 'POSSIBLE',
            evidence:
              'Earlier rider offers expired without acceptance; a new rider offer is currently pending acceptance',
          };
        }
        if (offerAgeMs > DELAY_THRESHOLDS_MS.PENDING_OFFER_WAIT_MS) {
          return {
            delayReason: 'OFFERS_TIMED_OUT',
            confidence: 'POSSIBLE',
            evidence: 'Current rider offer has been pending acceptance for over 3 minutes',
          };
        }
        return {
          delayReason: 'NONE',
          confidence: 'CONFIRMED',
          evidence: 'Order is ready and a rider offer is currently pending acceptance',
        };
      }

      // Case 2: No active pending offer and no accepted rider
      if (readyAgeMs > DELAY_THRESHOLDS_MS.READY_DISPATCH_GRACE_MS) {
        const retryFresh =
          order.nextDispatchAt !== null &&
          nowMs - order.nextDispatchAt.getTime() <= DELAY_THRESHOLDS_MS.STALLED_RETRY_GRACE_MS;

        if (order.latestDispatchWait && retryFresh) {
          switch (order.latestDispatchWait.reason) {
            case 'NO_ELIGIBLE_RIDER':
              if (!order.latestDispatchWait.searchTruncated) {
                return {
                  delayReason: 'NO_RIDER_AVAILABLE',
                  confidence: 'CONFIRMED',
                  evidence:
                    'The latest completed dispatch search found no eligible nearby rider with available capacity',
                };
              }
              return {
                delayReason: 'UNKNOWN',
                confidence: 'POSSIBLE',
                evidence:
                  'The latest nearby rider search was truncated before scanning all candidates; rider availability across the full radius is uncertain',
              };
            case 'LOCATION_UNAVAILABLE':
              return {
                delayReason: 'UNKNOWN',
                confidence: 'UNAVAILABLE',
                evidence:
                  'Rider location service was unavailable during the latest dispatch search',
              };
            case 'RIDER_CONTENTION':
              return {
                delayReason: 'UNKNOWN',
                confidence: 'POSSIBLE',
                evidence:
                  'Candidate riders became unavailable during offer reservation; dispatch retry is in progress',
              };
          }
        }

        if (order.offerSummary.expiredOffers > 0) {
          return {
            delayReason: 'OFFERS_TIMED_OUT',
            confidence: 'CONFIRMED',
            evidence: 'Previous rider offers expired without acceptance; reassignment is queued',
          };
        }

        if (order.latestDispatchWait && !retryFresh) {
          return {
            delayReason: 'UNKNOWN',
            confidence: 'UNAVAILABLE',
            evidence:
              'Order dispatch retry is overdue; worker availability or current rider availability is unknown',
          };
        }

        return {
          delayReason: 'UNKNOWN',
          confidence: 'UNAVAILABLE',
          evidence:
            order.nextDispatchAt !== null && order.nextDispatchAt.getTime() <= nowMs
              ? 'Order has been ready for over 2 minutes with an overdue initial dispatch schedule and no recorded offers'
              : 'Order has been ready for over 2 minutes without valid dispatch evidence; worker or rider availability is unknown',
        };
      }

      if (order.offerSummary.expiredOffers > 0) {
        return {
          delayReason: 'OFFERS_TIMED_OUT',
          confidence: 'CONFIRMED',
          evidence: 'Previous rider offers expired without acceptance; reassignment is in progress',
        };
      }

      return {
        delayReason: 'NONE',
        confidence: 'CONFIRMED',
        evidence: order.latestDispatchWait
          ? 'Order is ready and dispatch retries are in progress'
          : 'Order is ready and awaiting initial dispatch',
      };
    }

    // READY with accepted rider assignment
    if (riderLocation.locationStatus === 'LOCATION_UNAVAILABLE') {
      return {
        delayReason: 'UNKNOWN',
        confidence: 'UNAVAILABLE',
        evidence: 'Location service is temporarily unavailable to verify rider progress',
      };
    }

    // Use accepted offer timestamp (assignedAt), NOT readyAt
    const assignedMs = order.assignedAt
      ? order.assignedAt.getTime()
      : order.readyAt
        ? order.readyAt.getTime()
        : order.createdAt.getTime();
    const assignedAgeMs = nowMs - assignedMs;

    if (riderLocation.locationStatus === 'OFFLINE') {
      return {
        delayReason: 'RIDER_GPS_STALE',
        confidence: 'CONFIRMED',
        evidence: 'Assigned rider GPS signal is stale for over 60 seconds',
      };
    }
    if (riderLocation.locationStatus === 'NEVER_RECEIVED') {
      if (assignedAgeMs > 60_000) {
        return {
          delayReason: 'RIDER_GPS_STALE',
          confidence: 'CONFIRMED',
          evidence: 'Assigned rider has no fresh GPS signal within the 60-second online window',
        };
      }
      return {
        delayReason: 'UNKNOWN',
        confidence: 'UNAVAILABLE',
        evidence: 'Assigned rider live GPS location is not currently available in Redis',
      };
    }

    if (assignedAgeMs > DELAY_THRESHOLDS_MS.RIDER_TO_RESTAURANT_MAX_MS) {
      return {
        delayReason: 'RIDER_TO_RESTAURANT_DELAY',
        confidence: 'CONFIRMED',
        evidence: 'Rider was assigned over 10 minutes ago and has not yet picked up the order',
      };
    }

    return {
      delayReason: 'NONE',
      confidence: 'CONFIRMED',
      evidence: 'Rider is assigned and proceeding to restaurant for pickup',
    };
  }

  // PICKED_UP
  if (riderLocation.locationStatus === 'LOCATION_UNAVAILABLE') {
    return {
      delayReason: 'UNKNOWN',
      confidence: 'UNAVAILABLE',
      evidence: 'Location service is temporarily unavailable during transit',
    };
  }
  if (
    riderLocation.locationStatus === 'OFFLINE' ||
    riderLocation.locationStatus === 'NEVER_RECEIVED'
  ) {
    return {
      delayReason: 'RIDER_GPS_STALE',
      confidence: 'CONFIRMED',
      evidence: 'Assigned rider GPS is stale or unavailable for over 60 seconds during transit',
    };
  }
  const pickedUpMs = order.pickedUpAt ? order.pickedUpAt.getTime() : order.createdAt.getTime();
  const transitAgeMs = nowMs - pickedUpMs;
  if (transitAgeMs > DELAY_THRESHOLDS_MS.IN_TRANSIT_CONFIRMED_MS) {
    return {
      delayReason: 'IN_TRANSIT_DELAY',
      confidence: 'CONFIRMED',
      evidence: 'Order has been in transit for over 35 minutes',
    };
  }
  if (eta.minutes !== null && eta.minutes > DELAY_THRESHOLDS_MS.IN_TRANSIT_POSSIBLE_ETA_MINUTES) {
    return {
      delayReason: 'IN_TRANSIT_DELAY',
      confidence: 'POSSIBLE',
      evidence: `Estimated remaining transit time is ${String(eta.minutes)} minutes`,
    };
  }

  return {
    delayReason: 'NONE',
    confidence: 'CONFIRMED',
    evidence: 'Order is in transit within expected delivery window',
  };
}
