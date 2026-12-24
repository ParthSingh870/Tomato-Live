import {
  riderOfferRepository as defaultRiderOfferRepository,
  type RiderOfferRepository,
} from './rider-offer.repository.js';
import type { AcceptOfferResponse, RiderPendingOffersResponse } from './rider-offer.types.js';

export interface RiderOfferServiceOptions {
  repository?: RiderOfferRepository;
}

export class RiderOfferService {
  private readonly repository: RiderOfferRepository;

  constructor(options: RiderOfferServiceOptions = {}) {
    this.repository = options.repository ?? defaultRiderOfferRepository;
  }

  public async listPendingOffers(riderId: string): Promise<RiderPendingOffersResponse> {
    const offers = await this.repository.listPendingOffersForRider(riderId);
    return { offers };
  }

  public async acceptOffer(riderId: string, offerId: string): Promise<AcceptOfferResponse> {
    return this.repository.acceptOfferForRider({ riderId, offerId });
  }
}

export const riderOfferService = new RiderOfferService();
