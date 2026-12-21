-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN');

-- CreateEnum
CREATE TYPE "order_status" AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('PENDING', 'SUCCEEDED');

-- CreateEnum
CREATE TYPE "refund_status" AS ENUM ('NONE', 'REQUIRED');

-- CreateEnum
CREATE TYPE "offer_status" AS ENUM ('PENDING', 'ACCEPTED', 'COMPLETED', 'EXPIRED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "offer_end_reason" AS ENUM ('ORDER_CANCELLED', 'RIDER_OFFLINE', 'ADMIN_UNASSIGN');

-- CreateEnum
CREATE TYPE "payment_event_outcome" AS ENUM ('PROCESSED', 'ALREADY_PAID', 'AMOUNT_MISMATCH', 'UNKNOWN_ORDER', 'ORDER_CANCELLED', 'UNSUPPORTED_TYPE');

-- CreateEnum
CREATE TYPE "delay_reason" AS ENUM ('NONE', 'PAYMENT_PENDING', 'RESTAURANT_ACCEPTANCE_DELAY', 'PREPARATION_DELAY', 'NO_RIDER_AVAILABLE', 'OFFERS_TIMED_OUT', 'RIDER_TO_RESTAURANT_DELAY', 'RIDER_GPS_STALE', 'IN_TRANSIT_DELAY', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "support_source" AS ENUM ('LLM', 'FALLBACK');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "role" "user_role" NOT NULL,
    "email" VARCHAR(254),
    "password_hash" TEXT,
    "display_name" VARCHAR(120) NOT NULL,
    "is_eval" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customers" (
    "id" UUID NOT NULL,
    "role" "user_role" NOT NULL DEFAULT 'CUSTOMER',
    "home_lat" DOUBLE PRECISION NOT NULL,
    "home_lng" DOUBLE PRECISION NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "restaurants" (
    "id" UUID NOT NULL,
    "role" "user_role" NOT NULL DEFAULT 'RESTAURANT',
    "name" VARCHAR(120) NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "avg_prep_minutes" INTEGER NOT NULL DEFAULT 15,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restaurants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "riders" (
    "id" UUID NOT NULL,
    "role" "user_role" NOT NULL DEFAULT 'RIDER',
    "capacity" INTEGER NOT NULL,
    "reserved" INTEGER NOT NULL DEFAULT 0,
    "active_load" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "riders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "menu_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "restaurant_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "price_paise" INTEGER NOT NULL,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "menu_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "restaurant_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "status" "order_status" NOT NULL DEFAULT 'PLACED',
    "payment_status" "payment_status" NOT NULL DEFAULT 'PENDING',
    "paid_at" TIMESTAMPTZ(3),
    "paid_amount_paise" INTEGER,
    "refund_status" "refund_status" NOT NULL DEFAULT 'NONE',
    "total_paise" INTEGER NOT NULL,
    "pickup_lat" DOUBLE PRECISION NOT NULL,
    "pickup_lng" DOUBLE PRECISION NOT NULL,
    "drop_lat" DOUBLE PRECISION NOT NULL,
    "drop_lng" DOUBLE PRECISION NOT NULL,
    "dispatch_round" INTEGER NOT NULL DEFAULT 0,
    "next_dispatch_at" TIMESTAMPTZ(3),
    "delay_reason" "delay_reason",
    "delay_classified_at" TIMESTAMPTZ(3),
    "cancel_reason" VARCHAR(200),
    "cancelled_by_role" "user_role",
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted_at" TIMESTAMPTZ(3),
    "ready_at" TIMESTAMPTZ(3),
    "picked_up_at" TIMESTAMPTZ(3),
    "delivered_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "order_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "menu_item_id" UUID,
    "name" VARCHAR(120) NOT NULL,
    "unit_price_paise" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("order_id","line_no")
);

-- CreateTable
CREATE TABLE "dispatch_offers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "status" "offer_status" NOT NULL DEFAULT 'PENDING',
    "holds_slot" BOOLEAN,
    "end_reason" "offer_end_reason",
    "dispatch_round" INTEGER NOT NULL,
    "candidate_rank" INTEGER NOT NULL,
    "distance_m" INTEGER NOT NULL,
    "score" JSONB,
    "ttl_ms" INTEGER NOT NULL DEFAULT 30000,
    "offered_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "expires_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "accepted_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "dispatch_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_events" (
    "id" VARCHAR(255) NOT NULL,
    "order_ref" VARCHAR(100) NOT NULL,
    "order_id" UUID,
    "type" VARCHAR(64) NOT NULL,
    "amount_paise" INTEGER,
    "signed_at" TIMESTAMPTZ(3) NOT NULL,
    "outcome" "payment_event_outcome" NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_events" (
    "id" SERIAL NOT NULL,
    "order_id" UUID NOT NULL,
    "type" VARCHAR(48) NOT NULL,
    "actor_role" "user_role",
    "actor_id" UUID,
    "from_status" "order_status",
    "to_status" "order_status",
    "data" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "order_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "intent" VARCHAR(32) NOT NULL,
    "question" VARCHAR(1000) NOT NULL,
    "answer" TEXT NOT NULL,
    "source" "support_source" NOT NULL,
    "model" VARCHAR(100),
    "tools_called" JSONB NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_id_role_key" ON "users"("id", "role");

-- CreateIndex
CREATE UNIQUE INDEX "menu_items_restaurant_name_key" ON "menu_items"("restaurant_id", "name");

-- CreateIndex
CREATE INDEX "orders_restaurant_status_idx" ON "orders"("restaurant_id", "status");

-- CreateIndex
CREATE INDEX "orders_status_ready_at_idx" ON "orders"("status", "ready_at");

-- CreateIndex
CREATE UNIQUE INDEX "orders_customer_idempotency_key" ON "orders"("customer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "dispatch_offers_rider_active_idx" ON "dispatch_offers"("rider_id", "holds_slot");

-- CreateIndex
CREATE INDEX "dispatch_offers_status_expiry_idx" ON "dispatch_offers"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "dispatch_offers_one_active_claim_per_order" ON "dispatch_offers"("order_id", "holds_slot");

-- CreateIndex
CREATE INDEX "payment_events_order_idx" ON "payment_events"("order_id");

-- CreateIndex
CREATE INDEX "order_events_order_timeline_idx" ON "order_events"("order_id", "id");

-- CreateIndex
CREATE INDEX "support_logs_order_idx" ON "support_logs"("order_id", "created_at");

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_user_fkey" FOREIGN KEY ("id", "role") REFERENCES "users"("id", "role") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_user_fkey" FOREIGN KEY ("id", "role") REFERENCES "users"("id", "role") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "riders" ADD CONSTRAINT "riders_user_fkey" FOREIGN KEY ("id", "role") REFERENCES "users"("id", "role") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_restaurant_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_menu_item_fkey" FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "dispatch_offers" ADD CONSTRAINT "dispatch_offers_order_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "dispatch_offers" ADD CONSTRAINT "dispatch_offers_rider_fkey" FOREIGN KEY ("rider_id") REFERENCES "riders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_order_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "support_logs" ADD CONSTRAINT "support_logs_order_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "support_logs" ADD CONSTRAINT "support_logs_user_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
