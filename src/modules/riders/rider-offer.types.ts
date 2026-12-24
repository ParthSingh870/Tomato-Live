export interface RiderPendingOfferItem {
  offer_id: string;
  order_id: string;
}

export interface RiderPendingOffersResponse {
  offers: RiderPendingOfferItem[];
}

export interface AcceptOfferResponse {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: 'ACCEPTED' | 'COMPLETED';
  accepted_at: string;
}

export interface RiderOfferFaultHooks {
  onBeforeOfferAcceptEvent?: () => Promise<void> | void;
}
