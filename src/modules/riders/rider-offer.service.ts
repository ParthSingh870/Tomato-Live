import {
  trackingPublisher as defaultTrackingPublisher,
  type TrackingPublisher,
} from '../tracking/tracking.publisher.js';
import {
  riderOfferRepository as defaultRiderOfferRepository,
  type RiderOfferRepository,
} from './rider-offer.repository.js';
import type { AcceptOfferResponse, RiderPendingOffersResponse } from './rider-offer.types.js';

export interface RiderOfferServiceOptions {
  repository?: RiderOfferRepository;
  trackingPublisher?: TrackingPublisher;
}

export class RiderOfferService {
  private readonly repository: RiderOfferRepository;
  private readonly trackingPublisher: TrackingPublisher;

  constructor(options: RiderOfferServiceOptions = {}) {
    this.repository = options.repository ?? defaultRiderOfferRepository;
    this.trackingPublisher = options.trackingPublisher ?? defaultTrackingPublisher;
  }

  public async listPendingOffers(riderId: string): Promise<RiderPendingOffersResponse> {
    const offers = await this.repository.listPendingOffersForRider(riderId);
    return { offers };
  }

  public async acceptOffer(riderId: string, offerId: string): Promise<AcceptOfferResponse> {
    const accepted = await this.repository.acceptOfferForRider({ riderId, offerId });
    void this.trackingPublisher.publishOrderEvent({
      kind: 'order_event',
      eventType: 'assigned',
      orderId: accepted.order_id,
      riderId: accepted.rider_id,
      emittedAtMs: Date.now(),
    });
    return accepted;
  }
}

export const riderOfferService = new RiderOfferService();
