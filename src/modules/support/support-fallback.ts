import {
  detectQuestionLanguage,
  renderCustomerDelayExplanation,
  shouldIncludePaymentSection,
} from './support-grounding.js';
import type {
  SupportDelayClassification,
  SupportEtaFacts,
  SupportIntent,
  SupportOrderFacts,
  SupportRiderLocationFacts,
} from './support.types.js';

export function buildDeterministicFallbackAnswer(input: {
  order: SupportOrderFacts;
  riderLocation: SupportRiderLocationFacts;
  eta: SupportEtaFacts;
  delay: SupportDelayClassification;
  intent?: SupportIntent;
  question?: string;
}): string {
  const { order, riderLocation, eta, delay, intent, question } = input;
  const lang = question ? detectQuestionLanguage(question) : 'en';
  const isHinglish = lang === 'hinglish' || lang === 'hi';

  const effectiveIntent = intent ?? 'ORDER_STATUS';
  const includePayment = shouldIncludePaymentSection(effectiveIntent, order);
  const paymentNote =
    order.paymentStatus === 'SUCCEEDED'
      ? isHinglish
        ? 'Payment successful hai.'
        : 'Payment has succeeded.'
      : isHinglish
        ? 'Abhi koi successful payment record nahi hua hai.'
        : 'No successful payment has been recorded yet.';
  const paymentPhrase = includePayment ? ` ${paymentNote}` : '';

  if (order.status === 'DELIVERED') {
    return isHinglish
      ? `Aapka order deliver ho chuka hai.${paymentPhrase}`
      : `Your order has been delivered.${paymentPhrase}`;
  }

  if (order.status === 'CANCELLED') {
    if (order.paymentStatus === 'PENDING') {
      return isHinglish
        ? 'Aapka order cancel ho gaya hai. Abhi koi successful payment record nahi hua hai.'
        : 'Your order has been cancelled. No successful payment has been recorded yet.';
    }
    const refundNote =
      order.refundStatus === 'REQUIRED'
        ? isHinglish
          ? 'Refund processing zaroori hai, lekin completion abhi confirm nahi hua hai.'
          : 'Refund processing is required, but completion has not been confirmed.'
        : isHinglish
          ? 'Koi refund pending nahi hai.'
          : 'No refund is pending.';
    return isHinglish
      ? `Aapka order cancel ho gaya hai. ${paymentNote} ${refundNote}`
      : `Your order has been cancelled. ${paymentNote} ${refundNote}`;
  }

  if (order.status === 'PLACED') {
    if (order.paymentStatus === 'PENDING') {
      return isHinglish
        ? 'Aapka order payment confirmation ka wait kar raha hai.'
        : 'Your order is waiting for payment confirmation.';
    }
    const delayNote =
      delay.delayReason === 'RESTAURANT_ACCEPTANCE_DELAY'
        ? isHinglish
          ? ' Restaurant confirmation mein usual se zyada samay lag raha hai.'
          : ' Restaurant acceptance is taking longer than usual.'
        : '';
    return isHinglish
      ? `Aapka order place ho gaya hai aur restaurant confirmation ka wait kar raha hai.${paymentPhrase}${delayNote}`
      : `Your order has been placed and is awaiting restaurant confirmation.${paymentPhrase}${delayNote}`;
  }

  if (order.status === 'ACCEPTED') {
    const etaNote =
      eta.minutes !== null
        ? isHinglish
          ? ` Estimated arrival ${String(eta.minutes)} minutes hai.`
          : ` Estimated arrival is ${String(eta.minutes)} minutes.`
        : isHinglish
          ? ' Arrival time abhi available nahi hai.'
          : ' Arrival time is currently unavailable.';
    const delayNote =
      delay.delayReason === 'PREPARATION_DELAY'
        ? isHinglish
          ? ' Preparation mein usual estimate se zyada time lag raha hai.'
          : ' Preparation is taking longer than the usual estimate.'
        : '';
    return isHinglish
      ? `Restaurant ne order accept kar liya hai aur taiyaar ho raha hai.${paymentPhrase}${etaNote}${delayNote}`
      : `Your order has been accepted by the restaurant and is being prepared.${paymentPhrase}${etaNote}${delayNote}`;
  }

  if (order.status === 'READY') {
    const etaNote =
      eta.minutes !== null
        ? isHinglish
          ? ` Estimated arrival ${String(eta.minutes)} minutes hai.`
          : ` Estimated arrival is ${String(eta.minutes)} minutes.`
        : isHinglish
          ? ' Arrival time abhi available nahi hai.'
          : ' Arrival time is currently unavailable.';

    if (!riderLocation.assigned) {
      let dispatchNote = isHinglish
        ? 'Abhi tak rider assign nahi hua hai; dispatch jaari hai.'
        : 'A rider has not yet been assigned; dispatch is in progress.';
      if (delay.delayReason === 'OFFERS_TIMED_OUT') {
        dispatchNote =
          delay.confidence === 'POSSIBLE'
            ? isHinglish
              ? 'Pehle ke rider offers expire ho gaye the; naya offer abhi pending hai.'
              : 'Earlier rider offers expired without acceptance and a new offer is pending.'
            : isHinglish
              ? 'Pehle ke rider offers expire ho gaye the; reassignment queued hai.'
              : 'Earlier rider offers expired without acceptance and reassignment is queued.';
      } else if (delay.delayReason === 'NO_RIDER_AVAILABLE') {
        dispatchNote = isHinglish
          ? 'Latest search mein restaurant ke paas koi available delivery rider nahi mila. Hum automatically dobara check kar rahe hain.'
          : 'Our latest search found no available delivery rider near the restaurant. We are checking again automatically.';
      } else if (delay.delayReason === 'UNKNOWN') {
        dispatchNote = isHinglish
          ? 'Rider abhi assign nahi hua hai; dispatch availability confirm nahi ho saki.'
          : 'A rider has not yet been assigned; dispatch or rider availability could not be confirmed.';
      }
      return isHinglish
        ? `Aapka order restaurant par ready hai.${paymentPhrase} ${dispatchNote}${etaNote}`
        : `Your order is ready at the restaurant.${paymentPhrase} ${dispatchNote}${etaNote}`;
    }

    let locNote = isHinglish
      ? 'Ek rider assign ho gaya hai.'
      : 'A rider is assigned to your order.';
    if (riderLocation.locationStatus === 'LOCATION_UNAVAILABLE') {
      locNote = isHinglish
        ? 'Ek rider assign hai, lekin live location service abhi unavailable hai.'
        : 'A rider is assigned; live location tracking is temporarily unavailable.';
    } else if (riderLocation.locationStatus === 'OFFLINE') {
      locNote = isHinglish
        ? 'Ek rider assign hai, lekin unka live GPS signal stale hai.'
        : 'A rider is assigned, though their live GPS signal is currently stale.';
    } else if (riderLocation.locationStatus === 'NEVER_RECEIVED') {
      locNote = isHinglish
        ? 'Ek rider assign hai, lekin unki current live location abhi unavailable hai.'
        : 'A rider is assigned, though their current live location is unavailable.';
    } else if (delay.delayReason === 'RIDER_TO_RESTAURANT_DELAY') {
      locNote = isHinglish
        ? 'Rider 10 minutes se zyada pehle assign hua tha aur pickup pending hai.'
        : 'A rider was assigned over 10 minutes ago and pickup is still pending.';
    }
    return isHinglish
      ? `Aapka order restaurant par ready hai.${paymentPhrase} ${locNote}${etaNote}`
      : `Your order is ready at the restaurant.${paymentPhrase} ${locNote}${etaNote}`;
  }

  // PICKED_UP
  const etaNote =
    eta.minutes !== null
      ? isHinglish
        ? ` Estimated arrival ${String(eta.minutes)} minutes hai.`
        : ` Estimated arrival is ${String(eta.minutes)} minutes.`
      : isHinglish
        ? ' Arrival time abhi available nahi hai.'
        : ' Arrival time is currently unavailable.';

  let transitNote = isHinglish
    ? 'Aapka order pick up ho gaya hai aur raaste mein hai.'
    : 'Your order has been picked up and is on the way.';
  if (riderLocation.locationStatus === 'LOCATION_UNAVAILABLE') {
    transitNote = isHinglish
      ? 'Aapka order pick up ho gaya hai; live location tracking abhi unavailable hai.'
      : 'Your order has been picked up; live location tracking is temporarily unavailable.';
  } else if (riderLocation.locationStatus === 'OFFLINE') {
    transitNote = isHinglish
      ? 'Aapka order pick up ho gaya hai, lekin rider GPS signal abhi stale hai.'
      : 'Your order has been picked up, though the rider GPS signal is currently stale.';
  } else if (riderLocation.locationStatus === 'NEVER_RECEIVED') {
    transitNote = isHinglish
      ? 'Aapka order pick up ho gaya hai, lekin rider ki current live location abhi unavailable hai.'
      : "Your order has been picked up, though the rider's current live location is unavailable.";
  } else if (riderLocation.approxDistanceKm !== null) {
    transitNote = isHinglish
      ? `Aapka order pick up ho gaya hai aur lagbhag ${String(riderLocation.approxDistanceKm)} km door hai.`
      : `Your order has been picked up and is approximately ${String(riderLocation.approxDistanceKm)} km away.`;
  }

  const alreadyExplainedGps =
    delay.delayReason === 'RIDER_GPS_STALE' &&
    (riderLocation.locationStatus === 'OFFLINE' ||
      riderLocation.locationStatus === 'NEVER_RECEIVED');

  const delayDetail =
    intent === 'DELAY_INQUIRY' && !alreadyExplainedGps
      ? ` ${renderCustomerDelayExplanation({ delay, riderLocation, isHinglishOrHindi: isHinglish })}`
      : '';

  return `${transitNote}${paymentPhrase}${etaNote}${delayDetail}`;
}
