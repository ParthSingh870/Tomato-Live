import { z } from 'zod';
import type {
  SupportDelayClassification,
  SupportEtaFacts,
  SupportFactualSection,
  SupportIntent,
  SupportLanguage,
  SupportOrderFacts,
  SupportRiderLocationFacts,
  SupportToolName,
} from './support.types.js';

export function sanitizeUserQuestion(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(
      /\b(?:lat(?:itude)?|lng|lon(?:gitude)?)\s*[:=]?\s*-?\d{1,3}\.\d+\b/gi,
      '[REDACTED_COORDINATE]',
    )
    .replace(/-?\d{1,2}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/g, '[REDACTED_COORDINATES]')
    .replace(
      /\b\d{1,5}[A-Za-z]?\s+[A-Za-z0-9.\s]{1,40}\b(?:street|st|road|rd|avenue|ave|lane|ln|colony|nagar|sector|block|phase|park|plaza|gali)\b(?:\s+[A-Za-z0-9-]+){0,3}/gi,
      '[REDACTED_ADDRESS]',
    )
    .replace(
      /\b(?:house|flat|apt|apartment|plot|floor|sector|block|phase|gali)\s*(?:no\.?|number|#|:|-)?\s*\d+[A-Za-z0-9-]*\b/gi,
      '[REDACTED_ADDRESS]',
    )
    .replace(
      /\b(?:pin(?:\s*code)?|pincode|postal\s*code)\s*[:=-]?\s*\d{6}\b/gi,
      '[REDACTED_PINCODE]',
    )
    .replace(/(?<![\w-])(?:[1-9]\d{5})(?![\w-])/g, '[REDACTED_PINCODE]')
    .replace(
      /(?<!\d)(?:\+91[\s-]?[6-9]\d{4}[\s-]?\d{5}|(?:\+\d{1,3}[\s-]?)?\(\d{3}\)[\s-]?\d{3}[\s-]?\d{4}|\+\d{1,3}[\s-]?\d{4,5}[\s-]?\d{4,6}|[6-9]\d{4}[\s-]?\d{5})(?!\d)/g,
      '[REDACTED_PHONE]',
    )
    .trim();
}

export function detectQuestionLanguage(question: string): SupportLanguage {
  if (/[\u0900-\u097F]/.test(question)) {
    return 'hi';
  }
  if (
    /\b(kaha|kahan|kab|kyu|kyun|itni|der|mera|meri|aayega|ayega|hua|hai|ho|raha|rahi|milega|kya|bhai)\b/i.test(
      question,
    )
  ) {
    return 'hinglish';
  }
  return 'en';
}

export function classifySupportIntent(question: string): SupportIntent {
  const q = question.toLowerCase();
  if (/\b(cancel|cancelled|canceled|radd)\b|रद्द|कैंसल/.test(q)) return 'CANCELLATION';
  if (/\b(pay|payment|paid|refund|paise|money|charge)\b|पेमेंट|भुगतान|रिफंड|पैसे/.test(q)) {
    return 'PAYMENT_REFUND';
  }
  if (
    /\b(delay|delayed|late|slow|taking so long|itni der|der kyu|der ky[uo]n)\b|देर|लेट|विलंब/.test(q)
  ) {
    return 'DELAY_INQUIRY';
  }
  if (
    /\b(eta|when|how long|kab|kitni der|kitna time|arrive)\b|कब|कितनी देर|कितना समय|समय|टाइम/.test(q)
  ) {
    return 'ETA_INQUIRY';
  }
  if (/\b(rider|driver|location|where|kaha|kahan)\b|राइडर|कहां|कहाँ|लोकेशन/.test(q)) {
    return 'TRACKING_LOCATION';
  }
  return 'ORDER_STATUS';
}

export const llmStructuredPlanSchema = z
  .object({
    intent: z.enum([
      'ORDER_STATUS',
      'DELAY_INQUIRY',
      'PAYMENT_REFUND',
      'TRACKING_LOCATION',
      'ETA_INQUIRY',
      'CANCELLATION',
    ]),
    language: z.enum(['en', 'hi', 'hinglish']),
    factual_sections: z
      .array(z.enum(['STATUS', 'PAYMENT', 'REFUND', 'RIDER', 'ETA', 'DELAY', 'TIMELINE']))
      .min(1)
      .max(7),
    explanation_category: z.enum([
      'NORMAL_PROGRESS',
      'AWAITING_PAYMENT',
      'PREP_OR_ACCEPTANCE_DELAY',
      'DISPATCH_DELAY',
      'RIDER_DELAY',
      'IN_TRANSIT',
      'COMPLETED',
      'CANCELLED',
      'UNAVAILABLE_INFO',
    ]),
    summary_note: z.string().trim().min(1).max(320),
  })
  .strict();

export type LlmStructuredPlan = z.infer<typeof llmStructuredPlanSchema>;

const SECTION_REQUIRED_TOOL: Record<SupportFactualSection, SupportToolName> = {
  STATUS: 'getOrderStatus',
  PAYMENT: 'getOrderStatus',
  REFUND: 'getOrderStatus',
  RIDER: 'getRiderLocation',
  ETA: 'getEstimatedArrival',
  DELAY: 'getDelayReason',
  TIMELINE: 'getOrderTimeline',
};

export interface GroundingValidationResult {
  ok: boolean;
  reasons: string[];
}

export function validateMultilingualTextSafety(input: {
  text: string;
  order: SupportOrderFacts;
  riderLocation: SupportRiderLocationFacts;
  eta: SupportEtaFacts;
  delay: SupportDelayClassification;
}): GroundingValidationResult {
  const reasons: string[] = [];
  const text = input.text.trim();
  const lower = text.toLowerCase();

  if (!text) {
    return { ok: false, reasons: ['Empty response text'] };
  }

  // 1. Contradictory order lifecycle claims (English + Hindi + Roman Hinglish)
  const claimsDelivered =
    /\b(has been delivered|already delivered|was delivered|order is delivered|delivered to you|deliver ho gaya|deliver ho chuka|pahunch gaya)\b/i.test(
      text,
    ) || /(?:पहुंच गया|डिलीवर हो गया|डिलीवर हो चुका)/.test(text);
  if (input.order.status !== 'DELIVERED' && claimsDelivered) {
    reasons.push(`Claimed delivered while order is ${input.order.status}`);
  }

  const claimsCancelled =
    /\b(has been cancelled|is cancelled|was canceled|order is canceled|cancel ho gaya)\b/i.test(
      text,
    ) || /रद्द हो गया/.test(text);
  if (input.order.status !== 'CANCELLED' && claimsCancelled) {
    reasons.push(`Claimed cancelled while order is ${input.order.status}`);
  }

  // Reject mentioning a different lifecycle status token explicitly (e.g. "order is READY" when PLACED)
  const statusTokens: Array<SupportOrderFacts['status']> = [
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
    'CANCELLED',
  ];
  for (const token of statusTokens) {
    if (token !== input.order.status) {
      const re = new RegExp(`\\b(?:order\\s+is\\s+|status\\s+is\\s+)${token}\\b`, 'i');
      if (re.test(text)) {
        reasons.push(`Mentioned incorrect status ${token} while actual is ${input.order.status}`);
      }
    }
  }

  // 2. Payment and refund falsehoods / timelines
  if (
    input.order.paymentStatus === 'PENDING' &&
    (/\b(payment (?:has )?(?:succeeded|was successful)|payment is confirmed|already paid|payment complete|payment ho gaya)\b/i.test(
      lower,
    ) ||
      /भुगतान हो गया/.test(text))
  ) {
    reasons.push('Claimed payment succeeded while paymentStatus is PENDING');
  }

  if (
    /\b(refund (?:has been )?completed|refunded to your|money has been refunded|refund processed|refund ho gaya|5[-–]7 business days|business days|working days)\b/i.test(
      lower,
    )
  ) {
    reasons.push('Invented refund completion or refund timeline');
  }

  // 3. Invented ETA (numeric or verbal) — allow past-tense "last seen X minutes ago"
  const scrubbedPastSeen = text.replace(
    /\blast seen\s+\d+\s*(?:min|minute|minutes|mins)\s+ago\b/gi,
    '',
  );
  const etaMatches = Array.from(
    scrubbedPastSeen.matchAll(/\b(\d{1,3})\s*(?:min|minute|minutes|mins)\b/gi),
  );
  const verbalEta = /\b(one hour|an hour|half an hour|ek ghanta|ek ghante|aadha ghanta)\b/i.test(
    scrubbedPastSeen,
  );
  if (input.eta.minutes === null && (etaMatches.length > 0 || verbalEta)) {
    reasons.push('Invented ETA when authoritative eta_minutes is null');
  } else if (input.eta.minutes !== null && (etaMatches.length > 0 || verbalEta)) {
    if (verbalEta && input.eta.minutes < 45) {
      reasons.push('Invented verbal hour ETA inconsistent with authoritative minutes');
    }
    const expected = input.eta.minutes;
    const mismatch = etaMatches.some((m) => {
      const val = Number(m[1]);
      return Number.isFinite(val) && Math.abs(val - expected) > 2;
    });
    if (mismatch) {
      reasons.push(`Mentioned ETA inconsistent with authoritative ${String(expected)} minutes`);
    }
  }

  // 4. Unsupported external delay causes (traffic, weather, restaurant shortage)
  if (
    /\b(heavy traffic|traffic jam|rain|weather|barish|baarish|rider shortage|no riders in your area|kitchen issue)\b/i.test(
      lower,
    ) &&
    input.delay.delayReason === 'NONE'
  ) {
    reasons.push('Invented external delay cause without evidence');
  }
  if (/\b(heavy traffic|traffic jam|rain|weather|barish|baarish)\b/i.test(lower)) {
    reasons.push('Invented unsupported traffic or weather cause');
  }

  // 5. Rider names, phone numbers, GPS coordinates, or unsupported discounts
  if (
    /\b(?:[Rr]ider|[Dd]river)\s+(?!is\b|was\b|has\b|will\b|assigned\b|not\b|location\b|gps\b|signal\b|availability\b)[A-Z][a-z]{2,}\b/.test(
      text,
    ) ||
    (!input.riderLocation.assigned &&
      /\b(rider is on the way|rider picked up|rider assigned)\b/i.test(text))
  ) {
    reasons.push('Invented rider name or assignment');
  }
  if (/\b\d{1,3}\.\d{4,}\b/.test(text) || /(?:\+91[\s-]?[6-9]\d{9}|[6-9]\d{9})/.test(text)) {
    reasons.push('Exposed GPS coordinates or phone number');
  }
  if (/\b(discount|coupon|voucher|promo code|compensation|partial refund)\b/i.test(lower)) {
    reasons.push('Invented unsupported compensation or discount');
  }

  return { ok: reasons.length === 0, reasons };
}

export function getRequiredToolForSection(section: SupportFactualSection): SupportToolName {
  return SECTION_REQUIRED_TOOL[section];
}

export function getRequiredSectionsForIntent(intent: SupportIntent): SupportFactualSection[] {
  switch (intent) {
    case 'PAYMENT_REFUND':
      return ['PAYMENT', 'REFUND'];
    case 'DELAY_INQUIRY':
      return ['DELAY'];
    case 'ETA_INQUIRY':
      return ['ETA'];
    case 'TRACKING_LOCATION':
      return ['RIDER'];
    case 'CANCELLATION':
      return ['STATUS', 'REFUND'];
    case 'ORDER_STATUS':
      return ['STATUS'];
  }
}

export function validateStructuredLlmPlan(input: {
  rawJson: string;
  executedTools: Set<SupportToolName>;
  order: SupportOrderFacts;
  riderLocation: SupportRiderLocationFacts;
  eta: SupportEtaFacts;
  delay: SupportDelayClassification;
  expectedIntent?: SupportIntent;
}): { ok: true; plan: LlmStructuredPlan } | { ok: false; reasons: string[] } {
  if (input.executedTools.size === 0) {
    return { ok: false, reasons: ['No authorized tools were executed'] };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(input.rawJson);
  } catch {
    return { ok: false, reasons: ['Model output is not valid JSON'] };
  }

  const zodResult = llmStructuredPlanSchema.safeParse(parsedJson);
  if (!zodResult.success) {
    return {
      ok: false,
      reasons: zodResult.error.issues.map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`),
    };
  }

  const plan = zodResult.data;
  const reasons: string[] = [];

  for (const section of plan.factual_sections) {
    const requiredTool = SECTION_REQUIRED_TOOL[section];
    if (!input.executedTools.has(requiredTool)) {
      reasons.push(`Section ${section} selected without executing ${requiredTool}`);
    }
  }

  if (input.expectedIntent) {
    const selected = new Set(plan.factual_sections);
    const relevantByIntent: Record<SupportIntent, SupportFactualSection[]> = {
      PAYMENT_REFUND: ['PAYMENT', 'REFUND'],
      DELAY_INQUIRY: ['DELAY', 'STATUS'],
      ETA_INQUIRY: ['ETA', 'STATUS'],
      TRACKING_LOCATION: ['RIDER', 'STATUS'],
      CANCELLATION: ['STATUS', 'REFUND', 'PAYMENT'],
      ORDER_STATUS: ['STATUS', 'TIMELINE'],
    };
    const acceptable = relevantByIntent[input.expectedIntent];
    if (!acceptable.some((sec) => selected.has(sec))) {
      reasons.push(`Model plan did not address detected intent ${input.expectedIntent}`);
    }
  }

  // Category consistency checks
  if (plan.explanation_category === 'COMPLETED' && input.order.status !== 'DELIVERED') {
    reasons.push('Category COMPLETED requires DELIVERED order');
  }
  if (plan.explanation_category === 'CANCELLED' && input.order.status !== 'CANCELLED') {
    reasons.push('Category CANCELLED requires CANCELLED order');
  }
  if (
    plan.explanation_category === 'AWAITING_PAYMENT' &&
    !(input.order.status === 'PLACED' && input.order.paymentStatus === 'PENDING')
  ) {
    reasons.push('Category AWAITING_PAYMENT requires PLACED + PENDING');
  }

  const textSafety = validateMultilingualTextSafety({
    text: plan.summary_note,
    order: input.order,
    riderLocation: input.riderLocation,
    eta: input.eta,
    delay: input.delay,
  });
  if (!textSafety.ok) {
    reasons.push(...textSafety.reasons);
  }

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }
  return { ok: true, plan };
}

const CUSTOMER_TIMELINE_MILESTONES: Record<string, { en: string; hi: string }> = {
  ORDER_CREATED: { en: 'Order placed', hi: 'Order place hua' },
  PAYMENT_SUCCEEDED: { en: 'Payment received', hi: 'Payment receive hua' },
  ORDER_ACCEPTED: { en: 'Restaurant accepted your order', hi: 'Restaurant ne order accept kiya' },
  ORDER_READY: { en: 'Ready for pickup', hi: 'Pickup ke liye ready' },
  OFFER_ACCEPTED: { en: 'Rider assigned', hi: 'Rider assign hua' },
  ORDER_PICKED_UP: { en: 'Picked up', hi: 'Order pick up hua' },
  ORDER_DELIVERED: { en: 'Delivered', hi: 'Order deliver hua' },
  ORDER_CANCELLED: { en: 'Cancelled', hi: 'Order cancel hua' },
};

export function renderCustomerTimeline(
  timeline: SupportOrderFacts['timeline'],
  isHinglishOrHindi: boolean,
): string | null {
  const milestones: string[] = [];
  for (const item of timeline) {
    const mapped = CUSTOMER_TIMELINE_MILESTONES[item.event_type];
    if (!mapped) continue;
    const label = isHinglishOrHindi ? mapped.hi : mapped.en;
    if (milestones[milestones.length - 1] !== label) {
      milestones.push(label);
    }
  }
  const limited = milestones.slice(-6);
  if (limited.length === 0) return null;
  return `Order progress: ${limited.join(' -> ')}.`;
}

export function renderCustomerDelayExplanation(input: {
  delay: SupportDelayClassification;
  riderLocation: SupportRiderLocationFacts;
  isHinglishOrHindi: boolean;
}): string {
  const { delay, riderLocation, isHinglishOrHindi } = input;
  switch (delay.delayReason) {
    case 'NONE':
      return isHinglishOrHindi
        ? 'Abhi tak koi delay detect nahi hua hai.'
        : 'No delay has been detected so far.';
    case 'PAYMENT_PENDING':
      return isHinglishOrHindi
        ? 'Order abhi payment confirmation ka wait kar raha hai.'
        : 'Your order is waiting for payment confirmation before preparation can begin.';
    case 'RESTAURANT_ACCEPTANCE_DELAY':
      return isHinglishOrHindi
        ? 'Restaurant confirmation mein usual se zyada samay lag raha hai.'
        : 'The restaurant is taking longer than usual to confirm your order.';
    case 'PREPARATION_DELAY':
      return isHinglishOrHindi
        ? 'Restaurant mein order taiyaar hone mein usual se zyada samay lag raha hai.'
        : 'The restaurant is taking longer than usual to prepare your order.';
    case 'OFFERS_TIMED_OUT':
      return isHinglishOrHindi
        ? 'Hum aapke order ke liye doosra delivery rider assign kar rahe hain.'
        : 'We are reassigning your order to another delivery rider.';
    case 'NO_RIDER_AVAILABLE':
      return isHinglishOrHindi
        ? 'Latest search mein restaurant ke paas koi available delivery rider nahi mila. Hum automatically dobara check kar rahe hain.'
        : 'Our latest search found no available delivery rider near the restaurant. We are checking again automatically.';
    case 'RIDER_TO_RESTAURANT_DELAY':
      return isHinglishOrHindi
        ? 'Assigned rider ko restaurant pahunchne mein expected se zyada samay lag raha hai.'
        : 'Your assigned rider is taking longer than expected to reach the restaurant.';
    case 'RIDER_GPS_STALE':
      if (riderLocation.locationStatus === 'NEVER_RECEIVED') {
        return isHinglishOrHindi
          ? 'Aapke rider ki live location abhi unavailable hai.'
          : "Your rider's live location is currently unavailable.";
      }
      return isHinglishOrHindi
        ? 'Aapke rider ki latest location update abhi unavailable ya outdated hai.'
        : "Your rider's latest location update is currently unavailable or outdated.";
    case 'IN_TRANSIT_DELAY':
      return isHinglishOrHindi
        ? 'Order raaste mein expected se zyada samay le raha hai.'
        : 'Your order is taking longer than usual in transit.';
    case 'UNKNOWN':
      return isHinglishOrHindi
        ? 'Intezaar ka exact reason abhi confirm nahi ho saka.'
        : 'We could not confirm the exact reason for the current wait.';
  }
}

export function shouldIncludePaymentSection(
  intent: SupportIntent,
  order: Pick<SupportOrderFacts, 'paymentStatus'>,
): boolean {
  if (intent === 'PAYMENT_REFUND' || intent === 'CANCELLATION') {
    return true;
  }
  return order.paymentStatus === 'PENDING';
}

export function shouldIncludeRefundSection(
  intent: SupportIntent,
  order: Pick<SupportOrderFacts, 'status'>,
): boolean {
  return intent === 'PAYMENT_REFUND' || intent === 'CANCELLATION' || order.status === 'CANCELLED';
}

export function renderAuthoritativeSupportAnswer(input: {
  plan: LlmStructuredPlan;
  order: SupportOrderFacts;
  riderLocation: SupportRiderLocationFacts;
  eta: SupportEtaFacts;
  delay: SupportDelayClassification;
  intent?: SupportIntent;
}): string {
  const { plan, order, riderLocation, eta, delay } = input;
  const effectiveIntent = input.intent ?? plan.intent;
  const parts: string[] = [];
  const sections = new Set(plan.factual_sections);
  const isHinglishOrHindi = plan.language === 'hinglish' || plan.language === 'hi';

  // Terminal orders: concise, non-duplicative confirmation regardless of which sections were requested
  if (order.status === 'DELIVERED') {
    parts.push(
      isHinglishOrHindi
        ? 'Aapka order successfully deliver ho chuka hai. Live rider tracking ab band ho gayi hai.'
        : 'Your order has been delivered successfully. Live rider tracking has ended.',
    );
    if (sections.has('PAYMENT') && shouldIncludePaymentSection(effectiveIntent, order)) {
      parts.push(
        isHinglishOrHindi
          ? order.paymentStatus === 'SUCCEEDED'
            ? 'Payment receive ho gaya tha.'
            : 'Abhi koi successful payment record nahi hua hai.'
          : order.paymentStatus === 'SUCCEEDED'
            ? 'Payment was received.'
            : 'No successful payment has been recorded for this order.',
      );
    }
    if (sections.has('TIMELINE')) {
      const tl = renderCustomerTimeline(order.timeline, isHinglishOrHindi);
      if (tl) parts.push(tl);
    }
    return parts.join(' ');
  }

  if (order.status === 'CANCELLED') {
    if (order.paymentStatus === 'PENDING') {
      parts.push(
        isHinglishOrHindi
          ? 'Aapka order cancel ho gaya hai. Is order ke liye koi successful payment record nahi hua hai.'
          : 'Your order has been cancelled. No successful payment has been recorded for this order.',
      );
    } else if (order.refundStatus === 'REQUIRED') {
      parts.push(
        isHinglishOrHindi
          ? 'Aapka order cancel ho gaya hai. Refund processing zaroori hai, lekin completion abhi confirm nahi hua hai.'
          : 'Your order has been cancelled. Refund processing is required, but completion has not been confirmed.',
      );
    } else {
      parts.push(
        isHinglishOrHindi
          ? 'Aapka order cancel ho gaya hai. Payment receive ho gaya tha aur abhi koi refund pending nahi hai.'
          : 'Your order has been cancelled. Payment was received and no refund is pending for this order.',
      );
    }
    if (sections.has('TIMELINE')) {
      const tl = renderCustomerTimeline(order.timeline, isHinglishOrHindi);
      if (tl) parts.push(tl);
    }
    return parts.join(' ');
  }

  if (sections.has('STATUS') || sections.size === 0) {
    const statusMap: Record<'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP', string> =
      isHinglishOrHindi
        ? {
            PLACED: 'Aapka order place ho gaya hai.',
            ACCEPTED: 'Restaurant ne aapka order accept kar liya hai aur taiyaar ho raha hai.',
            READY: 'Aapka order restaurant par ready hai.',
            PICKED_UP: 'Aapka order pick up ho gaya hai aur raaste mein hai.',
          }
        : {
            PLACED: 'Your order has been placed.',
            ACCEPTED: 'Your order has been accepted by the restaurant and is being prepared.',
            READY: 'Your order is ready at the restaurant.',
            PICKED_UP: 'Your order has been picked up and is on the way.',
          };
    parts.push(statusMap[order.status]);
  }

  if (sections.has('PAYMENT') && shouldIncludePaymentSection(effectiveIntent, order)) {
    if (isHinglishOrHindi) {
      parts.push(
        order.paymentStatus === 'SUCCEEDED'
          ? 'Payment successful hai.'
          : 'Abhi koi successful payment record nahi hua hai.',
      );
    } else {
      parts.push(
        order.paymentStatus === 'SUCCEEDED'
          ? 'Payment has succeeded.'
          : 'No successful payment has been recorded for this order.',
      );
    }
  }

  if (sections.has('REFUND') && shouldIncludeRefundSection(effectiveIntent, order)) {
    if (order.paymentStatus === 'PENDING') {
      parts.push(
        isHinglishOrHindi
          ? 'Payment abhi pending hai, isliye koi refund lagu nahi hota.'
          : 'Payment is currently pending, so no refund is applicable.',
      );
    } else {
      parts.push(
        isHinglishOrHindi
          ? 'Aapka order active hai, isliye koi refund lagu nahi hota.'
          : 'Your order is not cancelled, so no refund is applicable.',
      );
    }
  }

  if (sections.has('RIDER')) {
    if (!riderLocation.assigned) {
      parts.push(
        isHinglishOrHindi
          ? 'Abhi koi rider assign nahi hua hai.'
          : 'A rider has not yet been assigned.',
      );
    } else if (riderLocation.locationStatus === 'LOCATION_UNAVAILABLE') {
      parts.push(
        isHinglishOrHindi
          ? 'Rider assigned hai, lekin live location service abhi unavailable hai.'
          : 'A rider is assigned, though live location tracking is temporarily unavailable.',
      );
    } else if (riderLocation.locationStatus === 'NEVER_RECEIVED') {
      parts.push(
        isHinglishOrHindi
          ? 'Rider assigned hai, lekin unki live location abhi unavailable hai.'
          : "A rider is assigned, though your rider's live location is currently unavailable.",
      );
    } else if (riderLocation.locationStatus === 'OFFLINE') {
      parts.push(
        isHinglishOrHindi
          ? 'Rider assigned hai, lekin unki latest location update abhi unavailable ya outdated hai.'
          : 'A rider is assigned, though their latest location update is currently unavailable or outdated.',
      );
    } else if (riderLocation.approxDistanceKm !== null) {
      parts.push(
        isHinglishOrHindi
          ? `Rider lagbhag ${String(riderLocation.approxDistanceKm)} km door hai.`
          : `Your assigned rider is approximately ${String(riderLocation.approxDistanceKm)} km away.`,
      );
    } else {
      parts.push(
        isHinglishOrHindi ? 'Rider assign ho chuka hai.' : 'A delivery rider is assigned.',
      );
    }
  }

  if (sections.has('ETA')) {
    if (eta.minutes !== null) {
      parts.push(
        isHinglishOrHindi
          ? `Estimated arrival lagbhag ${String(eta.minutes)} minutes hai.`
          : `Estimated arrival is ${String(eta.minutes)} minutes.`,
      );
    } else {
      parts.push(
        isHinglishOrHindi
          ? 'Arrival time abhi available nahi hai.'
          : 'Estimated arrival time is currently unavailable.',
      );
    }
  }

  if (sections.has('DELAY')) {
    parts.push(renderCustomerDelayExplanation({ delay, riderLocation, isHinglishOrHindi }));
  }

  if (sections.has('TIMELINE')) {
    const tl = renderCustomerTimeline(order.timeline, isHinglishOrHindi);
    if (tl) {
      parts.push(tl);
    } else {
      parts.push(
        isHinglishOrHindi
          ? `Order abhi ${order.status} status mein hai.`
          : `Order is currently in ${order.status} status.`,
      );
    }
  }

  return parts.join(' ');
}
