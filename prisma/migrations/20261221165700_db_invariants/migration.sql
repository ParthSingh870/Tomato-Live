-- prisma/migrations/20261221165700_db_invariants/migration.sql
-- Tomato Live: PostgreSQL CHECK constraints and PL/pgSQL state-guard / capacity triggers.
-- Do NOT edit after it has been applied; add a new migration instead.

-- ============ 1. CHECK constraints ============

ALTER TABLE users
  ADD CONSTRAINT users_credentials_pair     CHECK ((email IS NULL) = (password_hash IS NULL)),
  ADD CONSTRAINT users_display_name_len     CHECK (char_length(display_name) BETWEEN 1 AND 120);

ALTER TABLE customers
  ADD CONSTRAINT customers_role_is_customer CHECK (role = 'CUSTOMER'),
  ADD CONSTRAINT customers_home_lat_range   CHECK (home_lat BETWEEN -90 AND 90),
  ADD CONSTRAINT customers_home_lng_range   CHECK (home_lng BETWEEN -180 AND 180);

ALTER TABLE restaurants
  ADD CONSTRAINT restaurants_role_is_restaurant CHECK (role = 'RESTAURANT'),
  ADD CONSTRAINT restaurants_lat_range          CHECK (lat BETWEEN -90 AND 90),
  ADD CONSTRAINT restaurants_lng_range          CHECK (lng BETWEEN -180 AND 180),
  ADD CONSTRAINT restaurants_prep_range         CHECK (avg_prep_minutes BETWEEN 1 AND 180),
  ADD CONSTRAINT restaurants_name_len           CHECK (char_length(name) BETWEEN 1 AND 120);

ALTER TABLE riders
  ADD CONSTRAINT riders_role_is_rider           CHECK (role = 'RIDER'),
  ADD CONSTRAINT riders_capacity_range          CHECK (capacity BETWEEN 1 AND 10),
  ADD CONSTRAINT riders_reserved_non_negative   CHECK (reserved >= 0),
  ADD CONSTRAINT riders_active_non_negative     CHECK (active_load >= 0),
  ADD CONSTRAINT riders_capacity_not_exceeded   CHECK (active_load + reserved <= capacity);

ALTER TABLE menu_items
  ADD CONSTRAINT menu_items_price_range CHECK (price_paise BETWEEN 1 AND 10000000),
  ADD CONSTRAINT menu_items_name_len    CHECK (char_length(name) BETWEEN 1 AND 120);

ALTER TABLE orders
  ADD CONSTRAINT orders_total_range              CHECK (total_paise BETWEEN 1 AND 10000000),
  ADD CONSTRAINT orders_idempotency_key_format   CHECK (idempotency_key ~ '^[\x21-\x7E]{1,255}$'),
  ADD CONSTRAINT orders_request_hash_format      CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT orders_pickup_lat_range         CHECK (pickup_lat BETWEEN -90 AND 90),
  ADD CONSTRAINT orders_pickup_lng_range         CHECK (pickup_lng BETWEEN -180 AND 180),
  ADD CONSTRAINT orders_drop_lat_range           CHECK (drop_lat BETWEEN -90 AND 90),
  ADD CONSTRAINT orders_drop_lng_range           CHECK (drop_lng BETWEEN -180 AND 180),
  ADD CONSTRAINT orders_paid_before_progress     CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status = 'SUCCEEDED'),
  ADD CONSTRAINT orders_payment_consistency      CHECK (
    (
      payment_status = 'PENDING'
      AND paid_at IS NULL
      AND paid_amount_paise IS NULL
    )
    OR
    (
      payment_status = 'SUCCEEDED'
      AND paid_at IS NOT NULL
      AND paid_amount_paise IS NOT NULL
      AND paid_amount_paise = total_paise
    )
  ),
  ADD CONSTRAINT orders_refund_only_if_cancelled CHECK (refund_status = 'NONE' OR (payment_status = 'SUCCEEDED' AND status = 'CANCELLED')),
  ADD CONSTRAINT orders_queue_only_when_ready    CHECK (status = 'READY' OR next_dispatch_at IS NULL),
  ADD CONSTRAINT orders_dispatch_round_range     CHECK (dispatch_round >= 0),
  ADD CONSTRAINT orders_version_range            CHECK (version >= 0),
  ADD CONSTRAINT orders_delay_pair               CHECK ((delay_reason IS NULL) = (delay_classified_at IS NULL)),
  ADD CONSTRAINT orders_accepted_at_set          CHECK (status NOT IN ('ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED') OR accepted_at IS NOT NULL),
  ADD CONSTRAINT orders_ready_at_set             CHECK (status NOT IN ('READY', 'PICKED_UP', 'DELIVERED') OR ready_at IS NOT NULL),
  ADD CONSTRAINT orders_picked_up_at_set         CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR picked_up_at IS NOT NULL),
  ADD CONSTRAINT orders_delivered_at_iff         CHECK ((status = 'DELIVERED') = (delivered_at IS NOT NULL)),
  ADD CONSTRAINT orders_cancelled_at_iff         CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)),
  ADD CONSTRAINT orders_cancel_meta_only_if_cancelled CHECK (status = 'CANCELLED' OR (cancel_reason IS NULL AND cancelled_by_role IS NULL)),
  ADD CONSTRAINT orders_cancel_reason_len        CHECK (cancel_reason IS NULL OR char_length(cancel_reason) BETWEEN 1 AND 200);

ALTER TABLE order_items
  ADD CONSTRAINT order_items_line_no_range   CHECK (line_no >= 1),
  ADD CONSTRAINT order_items_quantity_range  CHECK (quantity BETWEEN 1 AND 50),
  ADD CONSTRAINT order_items_price_range     CHECK (unit_price_paise BETWEEN 1 AND 10000000),
  ADD CONSTRAINT order_items_name_len        CHECK (char_length(name) BETWEEN 1 AND 120);

ALTER TABLE dispatch_offers
  ADD CONSTRAINT dispatch_offers_ttl_range         CHECK (ttl_ms BETWEEN 1000 AND 300000),
  ADD CONSTRAINT dispatch_offers_expiry_after      CHECK (expires_at > offered_at),
  ADD CONSTRAINT dispatch_offers_holds_slot_iff    CHECK (
        (status IN ('PENDING', 'ACCEPTED') AND holds_slot IS TRUE)
     OR (status NOT IN ('PENDING', 'ACCEPTED') AND holds_slot IS NULL)
  ),
  ADD CONSTRAINT dispatch_offers_accepted_at_set   CHECK (status NOT IN ('ACCEPTED', 'COMPLETED') OR accepted_at IS NOT NULL),
  ADD CONSTRAINT dispatch_offers_ended_at_iff      CHECK ((status IN ('PENDING', 'ACCEPTED')) = (ended_at IS NULL)),
  ADD CONSTRAINT dispatch_offers_end_reason_iff    CHECK ((status = 'CANCELLED') = (end_reason IS NOT NULL)),
  ADD CONSTRAINT dispatch_offers_distance_range    CHECK (distance_m >= 0),
  ADD CONSTRAINT dispatch_offers_rank_range        CHECK (candidate_rank >= 1),
  ADD CONSTRAINT dispatch_offers_round_range       CHECK (dispatch_round >= 0),
  ADD CONSTRAINT dispatch_offers_score_size        CHECK (score IS NULL OR pg_column_size(score) <= 4096);

ALTER TABLE payment_events
  ADD CONSTRAINT payment_events_id_format     CHECK (id ~ '^[\x21-\x7E]{1,255}$'),
  ADD CONSTRAINT payment_events_ref_len       CHECK (char_length(order_ref) BETWEEN 1 AND 100),
  ADD CONSTRAINT payment_events_type_len      CHECK (char_length(type) BETWEEN 1 AND 64),
  ADD CONSTRAINT payment_events_amount_range  CHECK (amount_paise IS NULL OR amount_paise >= 0);

ALTER TABLE order_events
  ADD CONSTRAINT order_events_type_format CHECK (type ~ '^[A-Z][A-Z_]{2,47}$'),
  ADD CONSTRAINT order_events_data_size   CHECK (data IS NULL OR pg_column_size(data) <= 4096);

ALTER TABLE support_logs
  ADD CONSTRAINT support_logs_latency_range CHECK (latency_ms >= 0),
  ADD CONSTRAINT support_logs_tools_size    CHECK (pg_column_size(tools_called) <= 16384);

-- ============ 2. Generic updated_at trigger (riders) ============

CREATE OR REPLACE FUNCTION tl_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER riders_touch_updated_at
  BEFORE UPDATE ON riders
  FOR EACH ROW EXECUTE FUNCTION tl_touch_updated_at();

-- ============ 3. Order guard: initial INSERT guard, legal transitions, timestamps, version ============

CREATE OR REPLACE FUNCTION tl_guard_order() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  t      text;
  now_ts timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ORDER_DELETE_FORBIDDEN' USING ERRCODE = 'TL006';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PLACED'
       OR NEW.payment_status <> 'PENDING'
       OR NEW.refund_status <> 'NONE'
       OR NEW.dispatch_round <> 0
       OR NEW.version <> 0
       OR NEW.next_dispatch_at IS NOT NULL
       OR NEW.paid_at IS NOT NULL
       OR NEW.paid_amount_paise IS NOT NULL
       OR NEW.accepted_at IS NOT NULL
       OR NEW.ready_at IS NOT NULL
       OR NEW.picked_up_at IS NOT NULL
       OR NEW.delivered_at IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancel_reason IS NOT NULL
       OR NEW.cancelled_by_role IS NOT NULL
       OR NEW.delay_reason IS NOT NULL
       OR NEW.delay_classified_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_INITIAL_ORDER_STATE' USING ERRCODE = 'TL004';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: immutable columns
  IF NEW.id <> OLD.id OR NEW.customer_id <> OLD.customer_id OR NEW.restaurant_id <> OLD.restaurant_id
     OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.request_hash <> OLD.request_hash
     OR NEW.total_paise <> OLD.total_paise OR NEW.created_at <> OLD.created_at
     OR NEW.pickup_lat <> OLD.pickup_lat OR NEW.pickup_lng <> OLD.pickup_lng
     OR NEW.drop_lat <> OLD.drop_lat OR NEW.drop_lng <> OLD.drop_lng THEN
    RAISE EXCEPTION 'ORDER_IMMUTABLE_COLUMN' USING ERRCODE = 'TL006';
  END IF;

  -- payment and refund may only move forward, and recorded payment details are immutable
  IF OLD.payment_status = 'SUCCEEDED' AND NEW.payment_status <> 'SUCCEEDED' THEN
    RAISE EXCEPTION 'PAYMENT_STATE_REGRESSION' USING ERRCODE = 'TL007';
  END IF;
  IF OLD.payment_status = 'SUCCEEDED' AND (
       NEW.paid_at IS DISTINCT FROM OLD.paid_at
       OR NEW.paid_amount_paise IS DISTINCT FROM OLD.paid_amount_paise
     ) THEN
    RAISE EXCEPTION 'PAYMENT_DETAILS_IMMUTABLE' USING ERRCODE = 'TL007';
  END IF;
  IF OLD.refund_status = 'REQUIRED' AND NEW.refund_status <> 'REQUIRED' THEN
    RAISE EXCEPTION 'REFUND_STATE_REGRESSION' USING ERRCODE = 'TL007';
  END IF;

  -- prevent rewriting historical lifecycle timestamps directly
  IF NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
     OR NEW.ready_at IS DISTINCT FROM OLD.ready_at
     OR NEW.picked_up_at IS DISTINCT FROM OLD.picked_up_at
     OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at
     OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
    RAISE EXCEPTION 'ORDER_IMMUTABLE_LIFECYCLE_TIMESTAMP' USING ERRCODE = 'TL006';
  END IF;

  NEW.version    := OLD.version + 1;
  NEW.updated_at := now_ts;

  IF NEW.status <> OLD.status THEN
    t := OLD.status::text || '>' || NEW.status::text;
    IF t NOT IN (
      'PLACED>ACCEPTED',
      'ACCEPTED>READY',
      'READY>PICKED_UP',
      'PICKED_UP>DELIVERED',
      'PLACED>CANCELLED',
      'ACCEPTED>CANCELLED',
      'READY>CANCELLED'
    ) THEN
      RAISE EXCEPTION 'ILLEGAL_ORDER_TRANSITION %', t USING ERRCODE = 'TL004';
    END IF;

    CASE NEW.status
      WHEN 'ACCEPTED' THEN
        NEW.accepted_at := now_ts;
      WHEN 'READY' THEN
        NEW.ready_at         := now_ts;
        NEW.next_dispatch_at := now_ts;
        NEW.dispatch_round   := 0;
      WHEN 'PICKED_UP' THEN
        IF NOT EXISTS (
          SELECT 1 FROM dispatch_offers WHERE order_id = NEW.id AND status = 'ACCEPTED'
        ) THEN
          RAISE EXCEPTION 'PICKUP_REQUIRES_ASSIGNMENT' USING ERRCODE = 'TL005';
        END IF;
        NEW.picked_up_at := now_ts;
      WHEN 'DELIVERED' THEN
        IF NOT EXISTS (
          SELECT 1 FROM dispatch_offers WHERE order_id = NEW.id AND status = 'COMPLETED'
        ) OR EXISTS (
          SELECT 1 FROM dispatch_offers WHERE order_id = NEW.id AND holds_slot
        ) THEN
          RAISE EXCEPTION 'DELIVERY_REQUIRES_COMPLETED_ASSIGNMENT' USING ERRCODE = 'TL005';
        END IF;
        NEW.delivered_at := now_ts;
      WHEN 'CANCELLED' THEN
        IF EXISTS (
          SELECT 1 FROM dispatch_offers WHERE order_id = NEW.id AND holds_slot
        ) THEN
          RAISE EXCEPTION 'CANCEL_REQUIRES_RELEASED_CLAIMS' USING ERRCODE = 'TL005';
        END IF;
        IF NEW.payment_status = 'SUCCEEDED' THEN
          NEW.refund_status := 'REQUIRED';
        END IF;
        NEW.cancelled_at := now_ts;
      ELSE
        NULL;
    END CASE;
  END IF;

  IF NEW.status <> 'READY' THEN
    NEW.next_dispatch_at := NULL;
  END IF;

  IF NEW.status = 'CANCELLED' AND NEW.payment_status = 'SUCCEEDED' THEN
    NEW.refund_status := 'REQUIRED';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER orders_guard
  BEFORE INSERT OR UPDATE OR DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION tl_guard_order();

-- ============ 4. Claim guard: legal offer/assignment transitions + strict expiry ============

CREATE OR REPLACE FUNCTION tl_guard_dispatch_offer() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o_status order_status;
  now_ts   timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'OFFER_DELETE_FORBIDDEN' USING ERRCODE = 'TL006';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'OFFER_MUST_START_PENDING' USING ERRCODE = 'TL002';
    END IF;
    SELECT status INTO o_status FROM orders WHERE id = NEW.order_id;
    IF o_status IS DISTINCT FROM 'READY' THEN
      RAISE EXCEPTION 'ORDER_NOT_DISPATCHABLE' USING ERRCODE = 'TL003';
    END IF;
    NEW.offered_at  := now_ts;
    NEW.expires_at  := now_ts + make_interval(secs => NEW.ttl_ms / 1000.0);
    NEW.holds_slot  := TRUE;
    NEW.accepted_at := NULL;
    NEW.ended_at    := NULL;
    NEW.end_reason  := NULL;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.id <> OLD.id OR NEW.order_id <> OLD.order_id OR NEW.rider_id <> OLD.rider_id
     OR NEW.offered_at <> OLD.offered_at OR NEW.expires_at <> OLD.expires_at OR NEW.ttl_ms <> OLD.ttl_ms THEN
    RAISE EXCEPTION 'OFFER_IMMUTABLE_COLUMN' USING ERRCODE = 'TL006';
  END IF;

  IF NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
     OR NEW.ended_at IS DISTINCT FROM OLD.ended_at THEN
    RAISE EXCEPTION 'OFFER_IMMUTABLE_LIFECYCLE_TIMESTAMP' USING ERRCODE = 'TL006';
  END IF;

  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  SELECT status INTO o_status FROM orders WHERE id = NEW.order_id;

  IF OLD.status = 'PENDING' AND NEW.status = 'ACCEPTED' THEN
    IF now_ts >= OLD.expires_at THEN
      RAISE EXCEPTION 'OFFER_EXPIRED' USING ERRCODE = 'TL001';
    END IF;
    IF o_status <> 'READY' THEN
      RAISE EXCEPTION 'ORDER_NOT_DISPATCHABLE' USING ERRCODE = 'TL003';
    END IF;
    NEW.accepted_at := now_ts;
  ELSIF OLD.status = 'PENDING' AND NEW.status = 'EXPIRED' THEN
    IF now_ts < OLD.expires_at THEN
      RAISE EXCEPTION 'OFFER_NOT_YET_EXPIRED' USING ERRCODE = 'TL002';
    END IF;
    NEW.ended_at := now_ts;
  ELSIF OLD.status = 'PENDING' AND NEW.status = 'REJECTED' THEN
    NEW.ended_at := now_ts;
  ELSIF OLD.status = 'PENDING' AND NEW.status = 'CANCELLED' THEN
    IF NEW.end_reason IS NULL THEN
      RAISE EXCEPTION 'END_REASON_REQUIRED' USING ERRCODE = 'TL002';
    END IF;
    NEW.ended_at := now_ts;
  ELSIF OLD.status = 'ACCEPTED' AND NEW.status = 'COMPLETED' THEN
    IF o_status <> 'PICKED_UP' THEN
      RAISE EXCEPTION 'COMPLETE_REQUIRES_PICKED_UP_ORDER' USING ERRCODE = 'TL005';
    END IF;
    NEW.ended_at := now_ts;
  ELSIF OLD.status = 'ACCEPTED' AND NEW.status = 'CANCELLED' THEN
    IF o_status <> 'READY' THEN
      RAISE EXCEPTION 'ASSIGNMENT_LOCKED_AFTER_PICKUP' USING ERRCODE = 'TL005';
    END IF;
    IF NEW.end_reason IS NULL THEN
      RAISE EXCEPTION 'END_REASON_REQUIRED' USING ERRCODE = 'TL002';
    END IF;
    NEW.ended_at := now_ts;
  ELSE
    RAISE EXCEPTION 'ILLEGAL_OFFER_TRANSITION %>%', OLD.status, NEW.status USING ERRCODE = 'TL002';
  END IF;

  NEW.holds_slot := CASE WHEN NEW.status IN ('PENDING', 'ACCEPTED') THEN TRUE ELSE NULL END;
  RETURN NEW;
END $$;

CREATE TRIGGER dispatch_offers_guard
  BEFORE INSERT OR UPDATE OR DELETE ON dispatch_offers
  FOR EACH ROW EXECUTE FUNCTION tl_guard_dispatch_offer();

-- ============ 5. Capacity: counters follow claim state, CHECK enforces the limit ============

CREATE OR REPLACE FUNCTION tl_apply_offer_capacity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  d_reserved int := 0;
  d_active   int := 0;
  n          int;
BEGIN
  IF TG_OP = 'INSERT' THEN
    d_reserved := 1;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'PENDING'  THEN d_reserved := d_reserved - 1; END IF;
    IF OLD.status = 'ACCEPTED' THEN d_active   := d_active   - 1; END IF;
    IF NEW.status = 'PENDING'  THEN d_reserved := d_reserved + 1; END IF;
    IF NEW.status = 'ACCEPTED' THEN d_active   := d_active   + 1; END IF;
  END IF;

  IF d_reserved = 0 AND d_active = 0 THEN
    RETURN NULL;
  END IF;

  UPDATE riders
     SET reserved    = reserved    + d_reserved,
         active_load = active_load + d_active
   WHERE id = NEW.rider_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'CAPACITY_COUNTER_ROW_MISSING' USING ERRCODE = 'TL900';
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER dispatch_offers_capacity
  AFTER INSERT OR UPDATE OF status ON dispatch_offers
  FOR EACH ROW EXECUTE FUNCTION tl_apply_offer_capacity();
