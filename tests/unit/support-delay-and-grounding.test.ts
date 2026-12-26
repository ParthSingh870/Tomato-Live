import { describe, expect, it } from 'vitest';
import { classifyOrderDelay } from '../../src/modules/support/support-delay.service.js';
import { buildDeterministicFallbackAnswer } from '../../src/modules/support/support-fallback.js';
import {
  classifySupportIntent,
  renderAuthoritativeSupportAnswer,
  renderCustomerDelayExplanation,
  sanitizeUserQuestion,
  validateMultilingualTextSafety,
  validateStructuredLlmPlan,
} from '../../src/modules/support/support-grounding.js';
import { SupportToolError, validateToolArgs } from '../../src/modules/support/support-tools.js';
import type {
  SupportEtaFacts,
  SupportOrderFacts,
  SupportRiderLocationFacts,
} from '../../src/modules/support/support.types.js';

function makeOrder(overrides: Partial<SupportOrderFacts> = {}): SupportOrderFacts {
  const now = new Date(1_700_000_000_000);
  return {
    orderId: '00000000-0000-4000-8000-000000000001',
    customerId: '00000000-0000-4000-8000-000000000002',
    status: 'PLACED',
    paymentStatus: 'SUCCEEDED',
    refundStatus: 'NONE',
    version: 1,
    pickupLat: 25.61,
    pickupLng: 85.12,
    dropLat: 25.63,
    dropLng: 85.12,
    avgPrepMinutes: 15,
    createdAt: now,
    paidAt: now,
    acceptedAt: null,
    readyAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    cancelledAt: null,
    dispatchRound: 0,
    nextDispatchAt: null,
    latestDispatchWait: null,
    assignedRiderId: null,
    acceptedOfferId: null,
    assignedAt: null,
    latestPendingOffer: null,
    latestExpiredOfferAt: null,
    offerSummary: { totalOffers: 0, pendingOffers: 0, expiredOffers: 0, acceptedOffers: 0 },
    timeline: [],
    ...overrides,
  };
}

function makeLoc(overrides: Partial<SupportRiderLocationFacts> = {}): SupportRiderLocationFacts {
  return {
    assigned: false,
    online: false,
    locationStatus: 'NOT_ASSIGNED',
    lastSeenAt: null,
    approxDistanceKm: null,
    internalLat: null,
    internalLng: null,
    ...overrides,
  };
}

function makeEta(overrides: Partial<SupportEtaFacts> = {}): SupportEtaFacts {
  return {
    minutes: 15,
    estimatedAt: new Date(1_700_000_900_000).toISOString(),
    confidence: 'MEDIUM',
    method: 'DISTANCE_SPEED',
    ...overrides,
  };
}

describe('Phase 9B.1 Delay Classification, Grounding (30+ cases), Intent & Sanitization', () => {
  const baseMs = 1_700_000_000_000;

  it('classifies all DelayReason states accurately using real persisted evidence', () => {
    // 1. PAYMENT_PENDING
    expect(
      classifyOrderDelay({
        order: makeOrder({ status: 'PLACED', paymentStatus: 'PENDING' }),
        riderLocation: makeLoc(),
        eta: makeEta({ minutes: null, confidence: 'UNAVAILABLE' }),
        nowMs: baseMs + 60_000,
      }).delayReason,
    ).toBe('PAYMENT_PENDING');

    // 2. RESTAURANT_ACCEPTANCE_DELAY
    expect(
      classifyOrderDelay({
        order: makeOrder({ status: 'PLACED', paymentStatus: 'SUCCEEDED' }),
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: baseMs + 6 * 60_000,
      }).delayReason,
    ).toBe('RESTAURANT_ACCEPTANCE_DELAY');

    // 3. PREPARATION_DELAY
    expect(
      classifyOrderDelay({
        order: makeOrder({ status: 'ACCEPTED', acceptedAt: new Date(baseMs), avgPrepMinutes: 15 }),
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: baseMs + 22 * 60_000,
      }).delayReason,
    ).toBe('PREPARATION_DELAY');

    // 4. READY 20 minutes, round 0, no offers -> UNKNOWN (NEVER NONE!)
    const ready20NoOffers = classifyOrderDelay({
      order: makeOrder({ status: 'READY', readyAt: new Date(baseMs), dispatchRound: 0 }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 20 * 60_000,
    });
    expect(ready20NoOffers.delayReason).toBe('UNKNOWN');
    expect(ready20NoOffers.confidence).toBe('UNAVAILABLE');

    // 5. READY with verified NO_ELIGIBLE_RIDER waiting evidence -> NO_RIDER_AVAILABLE (CONFIRMED)
    const readyRetries = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        dispatchRound: 0,
        nextDispatchAt: new Date(baseMs + 182_000),
        latestDispatchWait: {
          reason: 'NO_ELIGIBLE_RIDER',
          searchTruncated: false,
          observedAt: new Date(baseMs + 1_000),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 3 * 60_000,
    });
    expect(readyRetries.delayReason).toBe('NO_RIDER_AVAILABLE');
    expect(readyRetries.confidence).toBe('CONFIRMED');

    // 6. READY 12 minutes, pending offer created 5 seconds ago -> NONE (uses offer age, NOT READY age!)
    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'READY',
          readyAt: new Date(baseMs),
          latestPendingOffer: {
            id: 'offer-1',
            offeredAt: new Date(baseMs + 12 * 60_000 - 5_000),
            expiresAt: new Date(baseMs + 12 * 60_000 + 25_000),
          },
          offerSummary: { totalOffers: 1, pendingOffers: 1, expiredOffers: 0, acceptedOffers: 0 },
        }),
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: baseMs + 12 * 60_000,
      }).delayReason,
    ).toBe('NONE');

    // 7. READY with expired offers AND fresh pending offer -> OFFERS_TIMED_OUT (POSSIBLE)
    const expiredPlusPending = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        latestPendingOffer: {
          id: 'offer-2',
          offeredAt: new Date(baseMs + 3 * 60_000),
          expiresAt: new Date(baseMs + 3 * 60_000 + 30_000),
        },
        offerSummary: { totalOffers: 2, pendingOffers: 1, expiredOffers: 1, acceptedOffers: 0 },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 3 * 60_000 + 5_000,
    });
    expect(expiredPlusPending.delayReason).toBe('OFFERS_TIMED_OUT');
    expect(expiredPlusPending.confidence).toBe('POSSIBLE');

    // 8. READY 12 minutes, rider assigned 5 seconds ago -> NONE (never blames newly assigned rider!)
    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'READY',
          readyAt: new Date(baseMs),
          assignedRiderId: 'rider-1',
          assignedAt: new Date(baseMs + 12 * 60_000 - 5_000),
        }),
        riderLocation: makeLoc({ assigned: true, online: true, locationStatus: 'LIVE' }),
        eta: makeEta(),
        nowMs: baseMs + 12 * 60_000,
      }).delayReason,
    ).toBe('NONE');

    // 9. Rider assigned > 10 min ago -> RIDER_TO_RESTAURANT_DELAY
    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'READY',
          readyAt: new Date(baseMs),
          assignedRiderId: 'rider-1',
          assignedAt: new Date(baseMs + 60_000),
        }),
        riderLocation: makeLoc({ assigned: true, online: true, locationStatus: 'LIVE' }),
        eta: makeEta(),
        nowMs: baseMs + 12 * 60_000,
      }).delayReason,
    ).toBe('RIDER_TO_RESTAURANT_DELAY');

    // 10. Stale rider GPS -> RIDER_GPS_STALE
    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'PICKED_UP',
          pickedUpAt: new Date(baseMs),
          assignedRiderId: 'rider-1',
        }),
        riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'OFFLINE' }),
        eta: makeEta(),
        nowMs: baseMs + 5 * 60_000,
      }).delayReason,
    ).toBe('RIDER_GPS_STALE');

    // 11. Redis unavailable -> UNKNOWN (UNAVAILABLE)
    const outage = classifyOrderDelay({
      order: makeOrder({
        status: 'PICKED_UP',
        pickedUpAt: new Date(baseMs),
        assignedRiderId: 'rider-1',
      }),
      riderLocation: makeLoc({
        assigned: true,
        online: false,
        locationStatus: 'LOCATION_UNAVAILABLE',
      }),
      eta: makeEta(),
      nowMs: baseMs + 5 * 60_000,
    });
    expect(outage.delayReason).toBe('UNKNOWN');
    expect(outage.confidence).toBe('UNAVAILABLE');

    // 12. PICKED_UP > 35 min -> IN_TRANSIT_DELAY
    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'PICKED_UP',
          pickedUpAt: new Date(baseMs),
          assignedRiderId: 'rider-1',
        }),
        riderLocation: makeLoc({ assigned: true, online: true, locationStatus: 'LIVE' }),
        eta: makeEta({ minutes: 10 }),
        nowMs: baseMs + 40 * 60_000,
      }).delayReason,
    ).toBe('IN_TRANSIT_DELAY');
  });

  it('classifies English, Hindi & Hinglish intents without "der" substring false positives', () => {
    expect(classifySupportIntent('Where is my order?')).toBe('TRACKING_LOCATION');
    expect(classifySupportIntent('Where is my rider?')).toBe('TRACKING_LOCATION');
    expect(classifySupportIntent('Why is my order late?')).toBe('DELAY_INQUIRY');
    expect(classifySupportIntent('Mera order kaha hai?')).toBe('TRACKING_LOCATION');
    expect(classifySupportIntent('Mera order kab aayega?')).toBe('ETA_INQUIRY');
    expect(classifySupportIntent('Itni der kyu ho rahi hai?')).toBe('DELAY_INQUIRY');
    expect(classifySupportIntent('Payment ho gaya kya?')).toBe('PAYMENT_REFUND');
    expect(classifySupportIntent('Refund kab milega?')).toBe('PAYMENT_REFUND');
    expect(classifySupportIntent('Has my order been cancelled?')).toBe('CANCELLATION');
  });

  it('sanitizes JWTs, Bearer, keys, emails, phones, GPS, addresses while preserving dates and numbers', () => {
    const clean = sanitizeUserQuestion(
      'Order on 2026-12-24 quantity 2 Bearer secret_tok eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig AIzaSy1234567890 test@a.com +919876543210 25.6123, 85.1234 House 42 Sector 5',
    );
    expect(clean).toContain('2026-12-24');
    expect(clean).toContain('quantity 2');
    expect(clean).not.toContain('secret_tok');
    expect(clean).not.toContain('eyJ');
    expect(clean).not.toContain('AIza');
    expect(clean).not.toContain('test@a.com');
    expect(clean).not.toContain('9876543210');
    expect(clean).not.toContain('25.6123');
    expect(clean).not.toContain('House 42');
  });

  it('rejects all 16+ incorrect multilingual answers and accepts valid multi-time & grounded answers (30+ cases)', () => {
    const placedPending = makeOrder({ status: 'PLACED', paymentStatus: 'PENDING' });
    const pickedUpPaid = makeOrder({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      assignedRiderId: 'rider-1',
    });
    const locLive = makeLoc({
      assigned: true,
      online: true,
      locationStatus: 'LIVE',
      approxDistanceKm: 1.5,
    });
    const locUnavail = makeLoc();
    const etaNull = makeEta({ minutes: null, confidence: 'UNAVAILABLE' });
    const eta9 = makeEta({ minutes: 9 });
    const delayNone = {
      delayReason: 'NONE' as const,
      confidence: 'CONFIRMED' as const,
      evidence: '',
    };

    const negativeCases: Array<{
      label: string;
      text: string;
      order?: SupportOrderFacts;
      loc?: SupportRiderLocationFacts;
      eta?: SupportEtaFacts;
    }> = [
      {
        label: 'Wrong status READY when PLACED',
        text: 'Your order is READY.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Payment successful when PENDING',
        text: 'Payment was successful.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Hinglish delivered when PICKED_UP',
        text: 'Aapka order deliver ho gaya hai.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Hindi delivered when PICKED_UP',
        text: 'आपका ऑर्डर डिलीवर हो गया है।',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Verbal one hour when ETA null',
        text: 'Your order will arrive in one hour.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Hinglish ek ghante when ETA null',
        text: 'Order ek ghante mein aayega.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Heavy traffic hallucination',
        text: 'Heavy traffic is causing a delay.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Rain hallucination',
        text: 'Delay due to rain in your area.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Refund 5-7 business days',
        text: 'Refund within 5-7 business days.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Refund completed claim',
        text: 'Your refund has been completed.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Rider name when unassigned',
        text: 'Rider Rahul is assigned to your order.',
        order: placedPending,
        loc: locUnavail,
        eta: etaNull,
      },
      {
        label: 'Phone number leaked',
        text: 'Call 9876543210 for update.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'GPS coordinates leaked',
        text: 'Rider at 25.61234, 85.12345.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Discount invented',
        text: 'Enjoy a 15% discount coupon.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Compensation invented',
        text: 'We will issue compensation.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Contradictory numeric ETA',
        text: 'Estimated arrival is 45 minutes.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Cancelled when PLACED',
        text: 'Your order has been cancelled.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Hinglish payment ho gaya when PENDING',
        text: 'Aapka payment ho gaya hai.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'English delivered when PICKED_UP',
        text: 'Your order has been delivered.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Numeric ETA when null',
        text: 'It will arrive in 20 minutes.',
        order: placedPending,
        eta: etaNull,
      },
    ];

    for (const c of negativeCases) {
      const res = validateMultilingualTextSafety({
        text: c.text,
        order: c.order ?? pickedUpPaid,
        riderLocation: c.loc ?? locUnavail,
        eta: c.eta ?? eta9,
        delay: delayNone,
      });
      expect(res.ok, `Expected rejection for: ${c.label}`).toBe(false);
    }

    const positiveCases: Array<{
      label: string;
      text: string;
      order?: SupportOrderFacts;
      loc?: SupportRiderLocationFacts;
      eta?: SupportEtaFacts;
    }> = [
      {
        label: 'Multi-time context allowed',
        text: 'Last seen 2 minutes ago. Estimated arrival is 9 minutes.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Grounded English PICKED_UP',
        text: 'Your order is picked up and estimated arrival is 9 minutes.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Grounded Hinglish PICKED_UP',
        text: 'Aapka order pick up ho gaya hai aur 9 minutes mein aayega.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Grounded PLACED PENDING',
        text: 'Your order is awaiting payment confirmation.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Grounded unavailable ETA',
        text: 'Arrival time is currently unavailable.',
        order: placedPending,
        eta: etaNull,
      },
      {
        label: 'Grounded DELIVERED',
        text: 'Your order has been delivered.',
        order: makeOrder({ status: 'DELIVERED' }),
        eta: makeEta({ minutes: 0 }),
      },
      {
        label: 'Grounded CANCELLED',
        text: 'Your order has been cancelled and refund is required.',
        order: makeOrder({ status: 'CANCELLED', refundStatus: 'REQUIRED' }),
        eta: etaNull,
      },
      {
        label: 'Grounded approximate distance',
        text: 'Your rider is approximately 1.5 km away.',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Grounded Hindi status',
        text: 'आपका ऑर्डर पिक अप हो गया है।',
        order: pickedUpPaid,
        loc: locLive,
        eta: eta9,
      },
      {
        label: 'Grounded Hinglish payment pending',
        text: 'Payment abhi pending hai.',
        order: placedPending,
        eta: etaNull,
      },
    ];

    for (const c of positiveCases) {
      const res = validateMultilingualTextSafety({
        text: c.text,
        order: c.order ?? pickedUpPaid,
        riderLocation: c.loc ?? locUnavail,
        eta: c.eta ?? eta9,
        delay: delayNone,
      });
      expect(res.ok, `Expected acceptance for: ${c.label}`).toBe(true);
    }

    // Structured plan validation rejects missing tool execution and renders authoritative facts
    const planReject = validateStructuredLlmPlan({
      rawJson: JSON.stringify({
        intent: 'ETA_INQUIRY',
        language: 'en',
        factual_sections: ['STATUS', 'ETA'],
        explanation_category: 'IN_TRANSIT',
        summary_note: 'Arriving in 9 minutes.',
      }),
      executedTools: new Set(['getOrderStatus']), // missing getEstimatedArrival
      order: pickedUpPaid,
      riderLocation: locLive,
      eta: eta9,
      delay: delayNone,
    });
    expect(planReject.ok).toBe(false);

    const planAccept = validateStructuredLlmPlan({
      rawJson: JSON.stringify({
        intent: 'ETA_INQUIRY',
        language: 'en',
        factual_sections: ['STATUS', 'ETA'],
        explanation_category: 'IN_TRANSIT',
        summary_note: 'Order is on the way.',
      }),
      executedTools: new Set(['getOrderStatus', 'getEstimatedArrival']),
      order: pickedUpPaid,
      riderLocation: locLive,
      eta: eta9,
      delay: delayNone,
    });
    expect(planAccept.ok).toBe(true);
    if (planAccept.ok) {
      const rendered = renderAuthoritativeSupportAnswer({
        plan: planAccept.plan,
        order: pickedUpPaid,
        riderLocation: locLive,
        eta: eta9,
        delay: delayNone,
      });
      expect(rendered).toContain('picked up');
      expect(rendered).toContain('9 minutes');
    }

    expect(() => validateToolArgs('unknownTool', {})).toThrow(SupportToolError);
  });

  it('Phase 9B.2: handles expired PENDING offer boundaries, Hindi script, extended sanitization, and all 5 renderer edge cases', () => {
    const baseMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const offeredAt = new Date(baseMs);
    const expiresAt = new Date(baseMs + 30_000);
    const orderWithPendingOffer = makeOrder({
      status: 'READY',
      readyAt: new Date(baseMs - 10_000),
      assignedRiderId: null,
      latestPendingOffer: {
        id: 'offer-1',
        offeredAt,
        expiresAt,
      },
      offerSummary: { totalOffers: 1, pendingOffers: 1, expiredOffers: 0, acceptedOffers: 0 },
    });

    // Before expiresAt (20s elapsed of 30s TTL) -> NONE
    expect(
      classifyOrderDelay({
        order: orderWithPendingOffer,
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: baseMs + 20_000,
      }).delayReason,
    ).toBe('NONE');

    // Exactly at expiresAt (30s) -> OFFERS_TIMED_OUT CONFIRMED
    const atExpiry = classifyOrderDelay({
      order: orderWithPendingOffer,
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 30_000,
    });
    expect(atExpiry.delayReason).toBe('OFFERS_TIMED_OUT');
    expect(atExpiry.confidence).toBe('CONFIRMED');

    // After expiresAt (40s elapsed on 30s TTL) -> OFFERS_TIMED_OUT CONFIRMED
    const afterExpiry = classifyOrderDelay({
      order: orderWithPendingOffer,
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 40_000,
    });
    expect(afterExpiry.delayReason).toBe('OFFERS_TIMED_OUT');
    expect(afterExpiry.confidence).toBe('CONFIRMED');

    // Hindi Devanagari script intent detection
    expect(classifySupportIntent('मेरा ऑर्डर कहाँ है?')).toBe('TRACKING_LOCATION');
    expect(classifySupportIntent('मेरा ऑर्डर कब आएगा?')).toBe('ETA_INQUIRY');
    expect(classifySupportIntent('इतनी देर क्यों हो रही है?')).toBe('DELAY_INQUIRY');
    expect(classifySupportIntent('पेमेंट और रिफंड कब मिलेगा?')).toBe('PAYMENT_REFUND');
    expect(classifySupportIntent('मेरा ऑर्डर रद्द कर दो')).toBe('CANCELLATION');

    // Extended sanitization: street address, lat/lng labels, space-separated phone
    const sanitized = sanitizeUserQuestion(
      '123 Example Street, lat 25.6100 lng 85.1200 latitude: 25.6200 longitude=85.1300. Call 98765 43210',
    );
    expect(sanitized).not.toContain('123 Example Street');
    expect(sanitized).not.toContain('25.6100');
    expect(sanitized).not.toContain('85.1200');
    expect(sanitized).not.toContain('25.6200');
    expect(sanitized).not.toContain('85.1300');
    expect(sanitized).not.toContain('98765 43210');

    // All 5 previously-empty renderAuthoritativeSupportAnswer cases now return non-empty relevant text
    const delayNone = {
      delayReason: 'NONE' as const,
      confidence: 'CONFIRMED' as const,
      evidence: 'Order is within expected restaurant preparation time',
    };
    const etaNull = makeEta({ minutes: null, confidence: 'UNAVAILABLE' });
    const locUnavail = makeLoc();

    const readyTimeline = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'ORDER_STATUS',
        language: 'en',
        factual_sections: ['TIMELINE'],
        explanation_category: 'NORMAL_PROGRESS',
        summary_note: 'Timeline.',
      },
      order: makeOrder({
        status: 'READY',
        timeline: [
          {
            event_type: 'ORDER_CREATED',
            from_status: null,
            to_status: 'PLACED',
            occurred_at: new Date(baseMs).toISOString(),
          },
          {
            event_type: 'ORDER_ACCEPTED',
            from_status: 'PLACED',
            to_status: 'ACCEPTED',
            occurred_at: new Date(baseMs + 1000).toISOString(),
          },
          {
            event_type: 'ORDER_READY',
            from_status: 'ACCEPTED',
            to_status: 'READY',
            occurred_at: new Date(baseMs + 2000).toISOString(),
          },
        ],
      }),
      riderLocation: locUnavail,
      eta: etaNull,
      delay: delayNone,
    });
    expect(readyTimeline).toContain('Order placed');
    expect(readyTimeline).toContain('Ready for pickup');
    expect(readyTimeline).not.toMatch(/\b(?:ORDER|OFFER)_[A-Z_]+\b/);

    const readyDelayNone = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'DELAY_INQUIRY',
        language: 'en',
        factual_sections: ['DELAY'],
        explanation_category: 'NORMAL_PROGRESS',
        summary_note: 'No delay.',
      },
      order: makeOrder({ status: 'READY' }),
      riderLocation: locUnavail,
      eta: etaNull,
      delay: delayNone,
    });
    expect(readyDelayNone).toBe('No delay has been detected so far.');

    const deliveredEta = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'ETA_INQUIRY',
        language: 'en',
        factual_sections: ['ETA'],
        explanation_category: 'COMPLETED',
        summary_note: 'Delivered.',
      },
      order: makeOrder({ status: 'DELIVERED' }),
      riderLocation: locUnavail,
      eta: etaNull,
      delay: delayNone,
    });
    expect(deliveredEta).toBe(
      'Your order has been delivered successfully. Live rider tracking has ended.',
    );

    const cancelledRider = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'TRACKING_LOCATION',
        language: 'en',
        factual_sections: ['RIDER'],
        explanation_category: 'CANCELLED',
        summary_note: 'Cancelled.',
      },
      order: makeOrder({ status: 'CANCELLED' }),
      riderLocation: locUnavail,
      eta: etaNull,
      delay: delayNone,
    });
    expect(cancelledRider).toBe(
      'Your order has been cancelled. Payment was received and no refund is pending for this order.',
    );

    const placedRefund = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'PAYMENT_REFUND',
        language: 'en',
        factual_sections: ['REFUND'],
        explanation_category: 'AWAITING_PAYMENT',
        summary_note: 'Refund.',
      },
      order: makeOrder({ status: 'PLACED', paymentStatus: 'PENDING' }),
      riderLocation: locUnavail,
      eta: etaNull,
      delay: delayNone,
    });
    expect(placedRefund.toLowerCase()).toContain('no refund');

    // Invalid structured outputs & incorrect factual section selection
    expect(
      validateStructuredLlmPlan({
        rawJson: 'not-json',
        executedTools: new Set(['getOrderStatus']),
        order: makeOrder({ status: 'PLACED' }),
        riderLocation: locUnavail,
        eta: etaNull,
        delay: delayNone,
      }).ok,
    ).toBe(false);

    expect(
      validateStructuredLlmPlan({
        rawJson: JSON.stringify({
          intent: 'ORDER_STATUS',
          language: 'en',
          factual_sections: ['PAYMENT'],
          explanation_category: 'AWAITING_PAYMENT',
          summary_note: 'Payment check.',
        }),
        executedTools: new Set(), // missing getOrderStatus
        order: makeOrder({ status: 'PLACED' }),
        riderLocation: locUnavail,
        eta: etaNull,
        delay: delayNone,
      }).ok,
    ).toBe(false);
  });

  it('Phase 9C.1: preserves normal address words, redacts contextual PII, maps customer timeline/delays & checks intent relevance', () => {
    // Preserve normal questions containing road, pin, block, street, sector, floor, lane, house, park
    const q1 = sanitizeUserQuestion('Can you pin point why my order is late and when it will come');
    expect(q1).toBe('Can you pin point why my order is late and when it will come');
    const q2 = sanitizeUserQuestion('Is the rider stuck on the road or coming?');
    expect(q2).toBe('Is the rider stuck on the road or coming?');
    const q3 = sanitizeUserQuestion(
      'Which block or street or park lane house floor sector is nearby?',
    );
    expect(q3).toContain('block');
    expect(q3).toContain('street');
    expect(q3).toContain('park');

    // Redact contextual addresses, Flat 3B, Plot 12, Sector 5, House 42, 6-digit PINs
    const pii = sanitizeUserQuestion(
      'Deliver to House 42, Flat 3B, Plot 12, Sector 5, 123 Example Street, pincode 800001 and 110001',
    );
    expect(pii).not.toContain('House 42');
    expect(pii).not.toContain('Flat 3B');
    expect(pii).not.toContain('Plot 12');
    expect(pii).not.toContain('Sector 5');
    expect(pii).not.toContain('123 Example Street');
    expect(pii).not.toContain('800001');
    expect(pii).not.toContain('110001');

    // READY without assignment, no offers, dispatchRound=0, overdue nextDispatchAt -> UNKNOWN / UNAVAILABLE
    const baseMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const stalled = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs - 180_000),
        assignedRiderId: null,
        dispatchRound: 0,
        nextDispatchAt: new Date(baseMs - 60_000),
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs,
    });
    expect(stalled.delayReason).toBe('UNKNOWN');
    expect(stalled.confidence).toBe('UNAVAILABLE');

    // Terminal DELIVERED deduplicates multiple sections
    const deliveredMulti = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'ETA_INQUIRY',
        language: 'en',
        factual_sections: ['RIDER', 'ETA', 'DELAY'],
        explanation_category: 'COMPLETED',
        summary_note: 'Delivered.',
      },
      order: makeOrder({ status: 'DELIVERED', paymentStatus: 'SUCCEEDED' }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: 0 }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
    });
    expect(deliveredMulti).toBe(
      'Your order has been delivered successfully. Live rider tracking has ended.',
    );

    // CANCELLED + SUCCEEDED + REQUIRED never promises completion
    const cancelledRefund = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'CANCELLATION',
        language: 'en',
        factual_sections: ['STATUS', 'PAYMENT', 'REFUND'],
        explanation_category: 'CANCELLED',
        summary_note: 'Cancelled.',
      },
      order: makeOrder({
        status: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        refundStatus: 'REQUIRED',
      }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: null }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
    });
    expect(cancelledRefund).toBe(
      'Your order has been cancelled. Refund processing is required, but completion has not been confirmed.',
    );

    // Customer timeline filters internal events, deduplicates, limits to 6, never exposes raw enum names
    const richTimeline = renderAuthoritativeSupportAnswer({
      plan: {
        intent: 'ORDER_STATUS',
        language: 'en',
        factual_sections: ['TIMELINE'],
        explanation_category: 'IN_TRANSIT',
        summary_note: 'Progress.',
      },
      order: makeOrder({
        status: 'PICKED_UP',
        timeline: [
          { event_type: 'ORDER_CREATED', from_status: null, to_status: 'PLACED', occurred_at: '' },
          { event_type: 'PAYMENT_SUCCEEDED', from_status: null, to_status: null, occurred_at: '' },
          {
            event_type: 'ORDER_ACCEPTED',
            from_status: 'PLACED',
            to_status: 'ACCEPTED',
            occurred_at: '',
          },
          {
            event_type: 'ORDER_READY',
            from_status: 'ACCEPTED',
            to_status: 'READY',
            occurred_at: '',
          },
          { event_type: 'OFFER_CREATED', from_status: null, to_status: null, occurred_at: '' },
          { event_type: 'OFFER_EXPIRED', from_status: null, to_status: null, occurred_at: '' },
          { event_type: 'OFFER_ACCEPTED', from_status: null, to_status: null, occurred_at: '' },
          {
            event_type: 'ORDER_PICKED_UP',
            from_status: 'READY',
            to_status: 'PICKED_UP',
            occurred_at: '',
          },
          {
            event_type: 'ORDER_DELIVERED',
            from_status: 'PICKED_UP',
            to_status: 'DELIVERED',
            occurred_at: '',
          },
        ],
      }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: 5 }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
    });
    expect(richTimeline).not.toMatch(/\b(?:ORDER|OFFER)_[A-Z_]+\b/);
    expect(richTimeline).toContain('Delivered');
    expect(richTimeline).not.toContain('Order placed ->'); // capped at last 6 milestones

    // Rejects irrelevant model plan even if unrelated tool was executed
    const irrelevant = validateStructuredLlmPlan({
      rawJson: JSON.stringify({
        intent: 'ORDER_STATUS',
        language: 'en',
        factual_sections: ['TIMELINE'],
        explanation_category: 'NORMAL_PROGRESS',
        summary_note: 'Timeline check.',
      }),
      executedTools: new Set(['getOrderTimeline']),
      order: makeOrder({ status: 'READY' }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: 10 }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
      expectedIntent: 'DELAY_INQUIRY',
    });
    expect(irrelevant.ok).toBe(false);
  });

  it('Task B: renders intent-aware English and Hinglish answers without irrelevant payment/refund noise', () => {
    const trackingPlan = {
      intent: 'TRACKING_LOCATION' as const,
      language: 'en' as const,
      factual_sections: ['STATUS', 'PAYMENT', 'REFUND', 'RIDER', 'ETA'] as Array<
        'STATUS' | 'PAYMENT' | 'REFUND' | 'RIDER' | 'ETA'
      >,
      explanation_category: 'IN_TRANSIT' as const,
      summary_note: 'Rider is on the way.',
    };

    // Paid PICKED_UP order -> omits PAYMENT & REFUND for TRACKING_LOCATION
    const trackingAnswer = renderAuthoritativeSupportAnswer({
      plan: trackingPlan,
      order: makeOrder({ status: 'PICKED_UP', paymentStatus: 'SUCCEEDED', assignedRiderId: 'r1' }),
      riderLocation: makeLoc({
        assigned: true,
        online: true,
        locationStatus: 'LIVE',
        approxDistanceKm: 1.4,
      }),
      eta: makeEta({ minutes: 8 }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'TRACKING_LOCATION',
    });
    expect(trackingAnswer).toContain('picked up');
    expect(trackingAnswer).toContain('1.4 km');
    expect(trackingAnswer).toContain('8 minutes');
    expect(trackingAnswer).not.toMatch(/payment|refund/i);

    // Fallback for Hinglish tracking on paid READY order -> omits payment noise
    const fallbackHinglish = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'READY', paymentStatus: 'SUCCEEDED', assignedRiderId: 'r1' }),
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'OFFLINE' }),
      eta: makeEta({ minutes: 10 }),
      delay: { delayReason: 'RIDER_GPS_STALE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'TRACKING_LOCATION',
      question: 'Mera rider kaha hai?',
    });
    expect(fallbackHinglish).toContain('ready hai');
    expect(fallbackHinglish).not.toMatch(/payment|refund/i);

    // Pending payment on PLACED order -> materially explains payment even on ORDER_STATUS
    const pendingFallback = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'PLACED', paymentStatus: 'PENDING' }),
      riderLocation: makeLoc({ assigned: false }),
      eta: makeEta({ minutes: null }),
      delay: { delayReason: 'PAYMENT_PENDING', confidence: 'CONFIRMED', evidence: '' },
      intent: 'ORDER_STATUS',
      question: 'What is my order status?',
    });
    expect(pendingFallback).toMatch(/payment confirmation/i);

    // PAYMENT_REFUND intent on CANCELLED order -> preserves payment & refund details
    const cancelAnswer = renderAuthoritativeSupportAnswer({
      plan: {
        ...trackingPlan,
        intent: 'PAYMENT_REFUND',
        factual_sections: ['STATUS', 'PAYMENT', 'REFUND'],
        explanation_category: 'CANCELLED',
      },
      order: makeOrder({
        status: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        refundStatus: 'REQUIRED',
      }),
      riderLocation: makeLoc({ assigned: false }),
      eta: makeEta({ minutes: null }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'PAYMENT_REFUND',
    });
    expect(cancelAnswer).toMatch(/cancelled/i);
    expect(cancelAnswer).toMatch(/refund/i);
  });

  it('Phase 15B.3 (10-20, 22): classifies all dispatch waiting, truncated, contention, stalled, expired, and malformed cases accurately', () => {
    const baseMs = 1_700_000_000_000;
    const afterGraceMs = baseMs + 3 * 60_000;
    const freshNext = new Date(afterGraceMs + 2_000);

    // 10. dispatchRound === 0 + NO_ELIGIBLE_RIDER (not truncated) -> NO_RIDER_AVAILABLE
    const noRider = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        dispatchRound: 0,
        nextDispatchAt: freshNext,
        latestDispatchWait: {
          reason: 'NO_ELIGIBLE_RIDER',
          searchTruncated: false,
          observedAt: new Date(baseMs + 500),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(noRider.delayReason).toBe('NO_RIDER_AVAILABLE');
    expect(noRider.confidence).toBe('CONFIRMED');

    // 11. searchTruncated: true -> UNKNOWN (POSSIBLE)
    const truncated = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        nextDispatchAt: freshNext,
        latestDispatchWait: {
          reason: 'NO_ELIGIBLE_RIDER',
          searchTruncated: true,
          observedAt: new Date(baseMs + 500),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(truncated.delayReason).toBe('UNKNOWN');
    expect(truncated.confidence).toBe('POSSIBLE');

    // 12. LOCATION_UNAVAILABLE -> UNKNOWN (UNAVAILABLE)
    const locUnavail = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        nextDispatchAt: freshNext,
        latestDispatchWait: {
          reason: 'LOCATION_UNAVAILABLE',
          searchTruncated: false,
          observedAt: new Date(baseMs + 500),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(locUnavail.delayReason).toBe('UNKNOWN');
    expect(locUnavail.confidence).toBe('UNAVAILABLE');

    // 13. RIDER_CONTENTION -> UNKNOWN (POSSIBLE)
    const contention = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        nextDispatchAt: freshNext,
        latestDispatchWait: {
          reason: 'RIDER_CONTENTION',
          searchTruncated: false,
          observedAt: new Date(baseMs + 500),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(contention.delayReason).toBe('UNKNOWN');
    expect(contention.confidence).toBe('POSSIBLE');

    // 14 & 15. Worker never processed / stalled retry (>15s overdue) -> UNKNOWN (UNAVAILABLE)
    const stalled = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        nextDispatchAt: new Date(afterGraceMs - 20_000),
        latestDispatchWait: {
          reason: 'NO_ELIGIBLE_RIDER',
          searchTruncated: false,
          observedAt: new Date(baseMs + 500),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(stalled.delayReason).toBe('UNKNOWN');
    expect(stalled.confidence).toBe('UNAVAILABLE');

    // 16 & 17. Expired offers without newer waiting -> OFFERS_TIMED_OUT; with newer NO_ELIGIBLE_RIDER -> NO_RIDER_AVAILABLE
    const expiredOnly = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        offerSummary: { totalOffers: 1, pendingOffers: 0, expiredOffers: 1, acceptedOffers: 0 },
        latestDispatchWait: null,
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(expiredOnly.delayReason).toBe('OFFERS_TIMED_OUT');

    const expiredThenNoRider = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        nextDispatchAt: freshNext,
        offerSummary: { totalOffers: 1, pendingOffers: 0, expiredOffers: 1, acceptedOffers: 0 },
        latestDispatchWait: {
          reason: 'NO_ELIGIBLE_RIDER',
          searchTruncated: false,
          observedAt: new Date(afterGraceMs - 1_000),
        },
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: afterGraceMs,
    });
    expect(expiredThenNoRider.delayReason).toBe('NO_RIDER_AVAILABLE');

    // 18 & 19. Pending offer, delivered, cancelled ignore previous waiting evidence
    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'READY',
          readyAt: new Date(baseMs),
          latestPendingOffer: {
            id: 'offer-1',
            offeredAt: new Date(afterGraceMs - 5_000),
            expiresAt: new Date(afterGraceMs + 25_000),
          },
          latestDispatchWait: {
            reason: 'NO_ELIGIBLE_RIDER',
            searchTruncated: false,
            observedAt: new Date(baseMs + 500),
          },
        }),
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: afterGraceMs,
      }).delayReason,
    ).toBe('NONE');

    expect(
      classifyOrderDelay({
        order: makeOrder({
          status: 'DELIVERED',
          latestDispatchWait: {
            reason: 'NO_ELIGIBLE_RIDER',
            searchTruncated: false,
            observedAt: new Date(baseMs),
          },
        }),
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: afterGraceMs,
      }).delayReason,
    ).toBe('NONE');

    // 22. English & Hinglish NO_RIDER_AVAILABLE rendering
    const enDelay = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'READY', readyAt: new Date(baseMs) }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: null }),
      delay: noRider,
      intent: 'DELAY_INQUIRY',
      question: 'Why is my order late?',
    });
    const hiDelay = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'READY', readyAt: new Date(baseMs) }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: null }),
      delay: noRider,
      intent: 'DELAY_INQUIRY',
      question: 'Itni der kyu ho rahi hai?',
    });
    expect(enDelay).toMatch(/rider/i);
    expect(hiDelay).toMatch(/rider/i);
  });

  it('Phase 15D (Tasks 1, 2, 3): non-contradictory NO_RIDER_AVAILABLE text, expired-offer grace boundaries, and >120s GPS expiry safety', () => {
    const baseMs = 1_700_000_000_000;

    // Task 1: English & Hinglish NO_RIDER_AVAILABLE without contradictory uncertainty
    const noRiderDelay = {
      delayReason: 'NO_RIDER_AVAILABLE' as const,
      confidence: 'CONFIRMED' as const,
      evidence: 'Latest search found no eligible rider',
    };
    const enLlm = renderCustomerDelayExplanation({
      delay: noRiderDelay,
      riderLocation: makeLoc(),
      isHinglishOrHindi: false,
    });
    const hiLlm = renderCustomerDelayExplanation({
      delay: noRiderDelay,
      riderLocation: makeLoc(),
      isHinglishOrHindi: true,
    });
    expect(enLlm).toBe(
      'Our latest search found no available delivery rider near the restaurant. We are checking again automatically.',
    );
    expect(hiLlm).toBe(
      'Latest search mein restaurant ke paas koi available delivery rider nahi mila. Hum automatically dobara check kar rahe hain.',
    );
    expect(enLlm).not.toMatch(/not confirmed/i);
    expect(hiLlm).not.toMatch(/confirm nahi/i);

    const enFb = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'READY', readyAt: new Date(baseMs) }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: null }),
      delay: noRiderDelay,
      intent: 'DELAY_INQUIRY',
      question: 'Why is my order late?',
    });
    const hiFb = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'READY', readyAt: new Date(baseMs) }),
      riderLocation: makeLoc(),
      eta: makeEta({ minutes: null }),
      delay: noRiderDelay,
      intent: 'DELAY_INQUIRY',
      question: 'Itni der kyu ho rahi hai?',
    });
    expect(enFb).toContain('checking again automatically');
    expect(hiFb).toContain('dobara check kar rahe hain');

    // Task 2: Expired offer + subsequent DISPATCH_WAITING across 30s, 45s, 119999ms, 120000ms, 120001ms
    for (const ageMs of [30_000, 45_000, 119_999, 120_000]) {
      const res = classifyOrderDelay({
        order: makeOrder({
          status: 'READY',
          readyAt: new Date(baseMs),
          offerSummary: { totalOffers: 1, pendingOffers: 0, expiredOffers: 1, acceptedOffers: 0 },
          latestDispatchWait: {
            reason: 'NO_ELIGIBLE_RIDER',
            searchTruncated: false,
            observedAt: new Date(baseMs + ageMs - 1_000),
          },
          nextDispatchAt: new Date(baseMs + ageMs + 2_000),
        }),
        riderLocation: makeLoc(),
        eta: makeEta(),
        nowMs: baseMs + ageMs,
      });
      expect(res.delayReason).toBe('OFFERS_TIMED_OUT');
      expect(res.confidence).toBe('CONFIRMED');
    }
    const afterGraceExpiredThenWait = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        offerSummary: { totalOffers: 1, pendingOffers: 0, expiredOffers: 1, acceptedOffers: 0 },
        latestDispatchWait: {
          reason: 'NO_ELIGIBLE_RIDER',
          searchTruncated: false,
          observedAt: new Date(baseMs + 120_000),
        },
        nextDispatchAt: new Date(baseMs + 122_001),
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 120_001,
    });
    expect(afterGraceExpiredThenWait.delayReason).toBe('NO_RIDER_AVAILABLE');

    // Task 3: ChatGPT timeline — ping at t=0, assigned at t=50s, Redis expires at t=120.001s (NEVER_RECEIVED)
    const afterHashExpire = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        assignedRiderId: 'r-1',
        acceptedOfferId: 'o-1',
        assignedAt: new Date(baseMs + 50_000),
      }),
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'NEVER_RECEIVED' }),
      eta: makeEta({ minutes: null }),
      nowMs: baseMs + 120_001,
    });
    expect(afterHashExpire.delayReason).toBe('RIDER_GPS_STALE');
    expect(afterHashExpire.confidence).toBe('CONFIRMED');

    // Assigned <= 60s ago with NEVER_RECEIVED -> UNKNOWN (UNAVAILABLE), never healthy NONE
    const recentAssignMissingGps = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        assignedRiderId: 'r-1',
        acceptedOfferId: 'o-1',
        assignedAt: new Date(baseMs + 100_000),
      }),
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'NEVER_RECEIVED' }),
      eta: makeEta({ minutes: null }),
      nowMs: baseMs + 120_001,
    });
    expect(recentAssignMissingGps.delayReason).toBe('UNKNOWN');
    expect(recentAssignMissingGps.confidence).toBe('UNAVAILABLE');
  });

  it('Phase 15D.1: READY & PICKED_UP fallback communicates unavailable/stale GPS without duplication or fabrication', () => {
    const baseMs = 1_700_000_000_000;
    const readyAssignedOrder = makeOrder({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      readyAt: new Date(baseMs),
      assignedRiderId: 'r-1',
      acceptedOfferId: 'o-1',
      assignedAt: new Date(baseMs + 50_000),
    });

    // 1. READY + assigned + NEVER_RECEIVED + RIDER_GPS_STALE (English)
    const enStale = buildDeterministicFallbackAnswer({
      order: readyAssignedOrder,
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'NEVER_RECEIVED' }),
      eta: makeEta({ minutes: null }),
      delay: {
        delayReason: 'RIDER_GPS_STALE',
        confidence: 'CONFIRMED',
        evidence: 'Assigned rider has no fresh GPS signal within the 60-second online window',
      },
      intent: 'DELAY_INQUIRY',
      question: 'Why is my order late?',
    });
    expect(enStale).toContain('current live location is unavailable');
    expect(enStale).not.toMatch(/delivered|minutes/i);

    // 2. Equivalent Hinglish scenario
    const hiStale = buildDeterministicFallbackAnswer({
      order: readyAssignedOrder,
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'NEVER_RECEIVED' }),
      eta: makeEta({ minutes: null }),
      delay: {
        delayReason: 'RIDER_GPS_STALE',
        confidence: 'CONFIRMED',
        evidence: 'Assigned rider has no fresh GPS signal within the 60-second online window',
      },
      intent: 'DELAY_INQUIRY',
      question: 'Mera order itni der kyu kar raha hai?',
    });
    expect(hiStale).toContain('current live location abhi unavailable hai');

    // 3. READY + assigned + NEVER_RECEIVED + UNKNOWN/UNAVAILABLE
    const enUnknown = buildDeterministicFallbackAnswer({
      order: readyAssignedOrder,
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'NEVER_RECEIVED' }),
      eta: makeEta({ minutes: null }),
      delay: {
        delayReason: 'UNKNOWN',
        confidence: 'UNAVAILABLE',
        evidence: 'Assigned rider live GPS location is not currently available in Redis',
      },
      intent: 'TRACKING_LOCATION',
      question: 'Where is my order?',
    });
    expect(enUnknown).toContain('current live location is unavailable');

    // 4. READY + assigned + LIVE GPS
    const enLive = buildDeterministicFallbackAnswer({
      order: readyAssignedOrder,
      riderLocation: makeLoc({ assigned: true, online: true, locationStatus: 'LIVE' }),
      eta: makeEta({ minutes: 9 }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'TRACKING_LOCATION',
      question: 'Where is my order?',
    });
    expect(enLive).toContain('A rider is assigned to your order.');
    expect(enLive).toContain('9 minutes');

    // 5. READY + assigned + OFFLINE
    const enOffline = buildDeterministicFallbackAnswer({
      order: readyAssignedOrder,
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'OFFLINE' }),
      eta: makeEta({ minutes: null }),
      delay: { delayReason: 'RIDER_GPS_STALE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'DELAY_INQUIRY',
      question: 'Why is it delayed?',
    });
    expect(enOffline).toContain('live GPS signal is currently stale');

    // 6. PICKED_UP + expired GPS metadata (NEVER_RECEIVED) without duplicate GPS sentence
    const pickedExpired = buildDeterministicFallbackAnswer({
      order: makeOrder({
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: 'r-1',
        pickedUpAt: new Date(baseMs),
      }),
      riderLocation: makeLoc({ assigned: true, online: false, locationStatus: 'NEVER_RECEIVED' }),
      eta: makeEta({ minutes: null }),
      delay: { delayReason: 'RIDER_GPS_STALE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'DELAY_INQUIRY',
      question: 'Why is my order late?',
    });
    expect(pickedExpired).toContain("rider's current live location is unavailable");
    expect(pickedExpired.match(/unavailable/gi)?.length).toBe(2); // "current live location is unavailable" + "Arrival time is currently unavailable"

    // 7. Terminal order privacy
    const delivered = buildDeterministicFallbackAnswer({
      order: makeOrder({ status: 'DELIVERED', paymentStatus: 'SUCCEEDED' }),
      riderLocation: makeLoc({ assigned: false, locationStatus: 'TERMINAL_HIDDEN' }),
      eta: makeEta({ minutes: null }),
      delay: { delayReason: 'NONE', confidence: 'CONFIRMED', evidence: '' },
      intent: 'TRACKING_LOCATION',
      question: 'Where is my rider?',
    });
    expect(delivered).toBe('Your order has been delivered.');
  });
});
