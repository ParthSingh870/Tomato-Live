import { describe, expect, it } from 'vitest';
import { classifyOrderDelay } from '../../src/modules/support/support-delay.service.js';
import {
  classifySupportIntent,
  renderAuthoritativeSupportAnswer,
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

    // 5. READY with dispatch retries -> NO_RIDER_AVAILABLE (POSSIBLE)
    const readyRetries = classifyOrderDelay({
      order: makeOrder({
        status: 'READY',
        readyAt: new Date(baseMs),
        dispatchRound: 2,
        nextDispatchAt: new Date(baseMs + 200_000),
      }),
      riderLocation: makeLoc(),
      eta: makeEta(),
      nowMs: baseMs + 3 * 60_000,
    });
    expect(readyRetries.delayReason).toBe('NO_RIDER_AVAILABLE');
    expect(readyRetries.confidence).toBe('POSSIBLE');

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
});
