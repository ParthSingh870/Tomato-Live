# Tomato Live — System Architecture

This document describes the implemented architecture of **Tomato Live**, derived directly from the repository source code (`src/` and `prisma/`).

## 1. High-Level System Overview

```mermaid
flowchart LR
    Client["Clients / Evaluators<br/>(Customer, Restaurant, Rider, Admin)"]
    API["Tomato-Live API<br/>(Express 5, Node.js 22)"]
    Worker["Dispatch Worker<br/>(hospitable-charm, src/worker.ts)"]
    PG[("PostgreSQL 16<br/>Prisma 7 + pg + Triggers")]
    Redis[("Redis 7.4<br/>GEO, Pub/Sub, BullMQ, Rate Limit")]
    Gemini["Google Gemini API<br/>(@google/genai, gemini-3.1-flash-lite)"]

    Client -->|"HTTPS / REST + SSE"| API
    API -->|"Transactions & Row Locks"| PG
    API -->|"GEO, Pub/Sub, Enqueue, Lua"| Redis
    API -->|"Single-turn Tool Selection (attempts: 1)"| Gemini
    Worker -->|"BullMQ tl-dispatch + 1s Reconciler"| Redis
    Worker -->|"T1/T2/T3 Dispatch Locks & Expiry"| PG
    Worker -->|"GEO Nearest Search + Pub/Sub"| Redis
```

### Process & Responsibility Split

- **API Service (`src/server.ts`, `src/app.ts`)**: Handles HTTP authentication/RBAC, order creation & idempotency, state transitions, signed payment webhook ingestion, rider GPS ingestion, rider offer discovery/acceptance, SSE tracking streams, and grounded AI support. Publishes `READY` dispatch jobs to BullMQ and emits tracking events via Redis Pub/Sub after transaction commit.
- **Worker Service (`src/worker.ts`, `src/modules/dispatch/dispatch.lifecycle.ts`)**: Runs the BullMQ `tl-dispatch` worker (`DispatchWorkerRunner`) and the 1-second PostgreSQL-backed `DispatchReconciler`. Performs asynchronous rider selection, offer creation, and overdue offer expiration/reassignment.
- **PostgreSQL 16 (`prisma/schema.prisma`, `prisma/migrations/`)**: Authoritative source of truth for users, restaurants, menus, orders, order items, order events, payment events, dispatch offers, rider capacity counters, and support logs. Enforces invariants via `CHECK` constraints, nullable composite `UNIQUE(order_id, holds_slot)` constraints (relying on PostgreSQL `NULL` distinctness for expired offers), and PL/pgSQL triggers.
- **Redis 7.4 (`noeviction`; local Docker uses AOF, recorded Railway deployment used RDB with AOF disabled)**: Stores ephemeral high-frequency rider GPS coordinates (`GEOSEARCH` + hash metadata), BullMQ dispatch queues, SSE Pub/Sub channels, and atomic Lua rate-limit counters.

---

## 2. Order Creation, Payment & Asynchronous Dispatch Sequence

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    actor Rst as Restaurant
    actor Rdr as Rider
    participant API as Express API
    participant PG as PostgreSQL 16
    participant Redis as Redis / BullMQ
    participant W as Dispatch Worker

    C->>API: POST /api/orders (Idempotency-Key)
    API->>PG: INSERT orders + order_items + order_events (ON CONFLICT idempotent)
    API-->>C: 201 Created (PLACED, payment_status=PENDING)

    Note over API,PG: Signed Payment Webhook (raw body HMAC-SHA256)
    API->>PG: INSERT payment_events + UPDATE orders.payment_status=SUCCEEDED
    API-->>API: 200 OK (409 DUPLICATE_PAYMENT_EVENT on replay)

    Rst->>API: POST /api/orders/:id/status (ACCEPTED)
    API->>PG: Transition PLACED -> ACCEPTED
    Rst->>API: POST /api/orders/:id/status (READY)
    API->>PG: Transition ACCEPTED -> READY (sets next_dispatch_at=NOW())
    API->>Redis: Post-commit BullMQ enqueue (tl-dispatch, deduplication.id)

    W->>Redis: Dequeue dispatch job
    W->>PG: T1: Lock Order, expire overdue PENDING offers, check claim
    W->>Redis: GEOSEARCH 5km + batch HGETALL freshness (age under 60s)
    W->>PG: T2/T3: Lock Order->Rider, INSERT dispatch_offers (30s TTL)
    Note over PG: Trigger tl_apply_offer_capacity() increments riders.reserved

    Rdr->>API: GET /api/riders/:id/offers
    Rdr->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: Lock Order->Offer->Rider, verify expires_at > clock_timestamp()
    Note over PG: Trigger transfers riders.reserved -> riders.active_load
    API->>Redis: Publish SSE assigned event
    Rdr->>API: POST /api/orders/:id/status (PICKED_UP -> DELIVERED)
    Note over PG: Trigger decrements riders.active_load on DELIVERED
```

---

## 3. Order State Machine & Cancellation Rules

Implemented in `src/modules/orders/order-state-machine.ts` and mirrored by database triggers:

```mermaid
stateDiagram-v2
    [*] --> PLACED: POST /api/orders
    PLACED --> ACCEPTED: RESTAURANT only (requires payment_status=SUCCEEDED)
    PLACED --> CANCELLED: CUSTOMER / RESTAURANT / ADMIN
    ACCEPTED --> READY: RESTAURANT only
    ACCEPTED --> CANCELLED: CUSTOMER / RESTAURANT / ADMIN
    READY --> PICKED_UP: Assigned RIDER only
    READY --> CANCELLED: CUSTOMER / RESTAURANT / ADMIN
    PICKED_UP --> DELIVERED: Assigned RIDER only
    DELIVERED --> [*]
    CANCELLED --> [*]
```

- **Payment Gate**: `PLACED -> ACCEPTED` fails with `409` unless `payment_status === 'SUCCEEDED'`.
- **Cancellation Boundary**: Cancellation is permitted from `PLACED`, `ACCEPTED`, and `READY` (`CUSTOMER`, `RESTAURANT`, `ADMIN`); cancellation from `PICKED_UP` is **not** permitted.
- **Refund Rule**: Cancelling a paid order (`payment_status === 'SUCCEEDED'`) automatically sets `refund_status = 'REQUIRED'`.
- **Active Offer Cleanup**: Cancelling an order expires/cancels active `PENDING`/`ACCEPTED` dispatch offers and releases `reserved` or `active_load` via database triggers.

---

## 4. Database Data Model (11 Models)

```mermaid
erDiagram
    User ||--o| Restaurant : "owns (RESTAURANT)"
    User ||--o| Rider : "operates (RIDER)"
    User ||--o{ Order : "places (CUSTOMER)"
    User ||--o{ SupportLog : "asks"
    Restaurant ||--o{ MenuItem : "serves"
    Restaurant ||--o{ Order : "receives"
    Order ||--|{ OrderItem : "contains"
    MenuItem ||--o{ OrderItem : "referenced_by"
    Order ||--o{ OrderEvent : "logs"
    Order ||--o{ PaymentEvent : "records"
    Order ||--o{ DispatchOffer : "dispatched_via"
    Rider ||--o{ DispatchOffer : "receives"
    Order ||--o{ SupportLog : "subject_of"
```

---

## 5. Concurrency, Invariants & Reliability Guarantees

### Double-Assignment Prevention

- **Nullable Composite Unique Constraint (`dispatch_offers_one_active_claim_per_order`)**: `UNIQUE(order_id, holds_slot)` where `holds_slot` is `TRUE` for `PENDING`/`ACCEPTED` claims and `NULL` for released states (`COMPLETED`, `EXPIRED`, `REJECTED`, `CANCELLED`). Because PostgreSQL treats `NULL` values as distinct in unique constraints, at most **one** active claim can exist per `order_id` at any instant.
- **Deterministic Lock Ordering**: All dispatch and acceptance transactions acquire row locks in strict `Order -> DispatchOffer -> Rider` order to eliminate AB-BA deadlocks.
- **Bounded Lock Wait**: Offer acceptance sets `SET LOCAL lock_timeout = '2000ms'` and maps lock/pool contention (`55P03`, `57014`, `P2024`, `P2028`) to HTTP `503 DATABASE_CONTENTION`.

### Rider Capacity Enforcement

- Maintained exclusively by PostgreSQL trigger `tl_apply_offer_capacity()` (and `CHECK` constraints `reserved >= 0`, `active_load >= 0`, `reserved + active_load <= capacity`):
  - `PENDING` offer created -> `reserved += 1`.
  - Offer `ACCEPTED` -> `reserved -= 1`, `active_load += 1`.
  - Offer `EXPIRED` or `CANCELLED` -> `reserved -= 1`.
  - Order `DELIVERED` or `CANCELLED` after acceptance -> `active_load -= 1`.

### Offer Timeout, Reassignment & BullMQ Reconciliation (Option D)

- **PostgreSQL Owns Schedules**: Offers expire when `expires_at <= clock_timestamp()` (`DISPATCH_OFFER_TTL_MS = 30,000 ms`); valid offers require `expires_at > clock_timestamp()`. `orders.next_dispatch_at` controls retry backoff (`DISPATCH_NO_RIDER_RETRY_MS`, `DISPATCH_CONTENTION_RETRY_MS`, `DISPATCH_LOCATION_FAILURE_RETRY_MS`).
- **BullMQ Deduplication**: `DispatchPublisher` enqueues jobs with `deduplication: { id: buildDispatchDeduplicationId(orderId) }`.
- **1-Second Reconciler (`DispatchReconciler`)**: Discovers expired `PENDING` offers, due `READY` orders, and orphan `READY` orders without active claims, and re-enqueues them into `tl-dispatch`. If Redis/BullMQ is temporarily unavailable during `READY` commit, the reconciler automatically recovers the order once Redis returns.

### Redis GEO Location & 60-Second Offline Detection

- `POST /api/riders/:id/location` executes an atomic Lua script (`rider-location.lua.ts`) using Redis `TIME`, writing both the `GEO` index and rider metadata hash (`last_seen_ms`, `lat`, `lng`).
- `RiderSearchService` queries `GEOSEARCH` within `RIDER_SEARCH_RADIUS_KM` (`5 km`), batches metadata fetches, recomputes exact Haversine distance, filters out riders whose `last_seen_ms` is older than `RIDER_OFFLINE_AFTER_SECONDS` (`60 s`), and rotates candidates fairly by `last_offered_at`.

### Payment Idempotency & Raw-Body Security

- `POST /api/payments/webhook` registers `express.raw()` **before** the global JSON parser so exact raw request bytes are preserved for HMAC-SHA256 `timingSafeEqual` verification against `X-Signature: t=<ts>,v1=<sig>`.
- `PaymentEvent` enforces durable `event_id` uniqueness; replays return `409 DUPLICATE_PAYMENT_EVENT`, amount mismatches return `409 AMOUNT_MISMATCH` (without modifying `refund_status`), and payments arriving after cancellation mark `refund_status = 'REQUIRED'`.

---

## 6. Real-Time SSE Tracking & Dynamic ETA

- **Endpoint**: `GET /api/orders/:id/track` (`CUSTOMER` owner or `ADMIN`).
- **Snapshot & Pub/Sub**: Retains the order Pub/Sub channel before fetching the authoritative PostgreSQL + Redis snapshot, sends `event: snapshot` (`retry: 3000`), and emits 15-second `: ping` heartbeats.
- **Backpressure Coalescing**: Slow sockets queue critical frames (`status`, `assigned`, `offline`) and coalesce intermediate GPS `location`/`eta` frames, flushing critical frames across consecutive `drain` events before closing.
- **Terminal Privacy**: For `DELIVERED` and `CANCELLED` orders, `TrackingService.buildSnapshot` sets `rider: null` and skips Redis GPS lookups so rider coordinates are never exposed post-delivery.
- **Dynamic ETA**: Uses Haversine distance (`ETA_ROAD_FACTOR = 1.3`) and per-rider EWMA smoothed speed (`eta.service.ts`) with 5-sample GPS jitter filtering.

---

## 7. Grounded Single-Turn AI Support (`POST /api/support/ask`)

Implemented in `src/modules/support/` using `@google/genai@3.12.0` (`gemini-3.1-flash-lite`):

1. **Auth, Sanitization & Rate Limit**: Enforces JWT authentication, order ownership, PII redaction (`sanitizeUserQuestion`), and atomic Redis Lua rate limiting (`AI_SUPPORT_RATE_LIMIT_MAX = 20 / 60s`) before any LLM call.
2. **Single-Turn Gemini Tool Selection**: Executes **1** `generateContent` call (`FunctionCallingConfigMode.ANY`, `retryOptions: { attempts: 1 }`, bounded by `AI_SUPPORT_TIMEOUT_MS = 12000`). Unknown tools, invalid arguments, and >5 tool calls are rejected immediately (`SupportToolError`), and duplicate tool calls are deduplicated.
3. **Authoritative Grounding & Deterministic Rendering**: Executes validated read-only tools (`getOrderStatus`, `getRiderLocation`, `getEstimatedArrival`, `getOrderTimeline`, `getDelayReason`), checks the order state fingerprint (`buildSupportOrderFingerprint`) for mid-flight mutations, classifies delays deterministically using `DelayReason` (`NONE`, `PAYMENT_PENDING`, `RESTAURANT_ACCEPTANCE_DELAY`, `PREPARATION_DELAY`, `NO_RIDER_AVAILABLE`, `OFFERS_TIMED_OUT`, `RIDER_TO_RESTAURANT_DELAY`, `RIDER_GPS_STALE`, `IN_TRANSIT_DELAY`, `UNKNOWN`), validates the plan (`validateStructuredLlmPlan`), and renders the customer response from authoritative facts (`renderAuthoritativeSupportAnswer`).
4. **Fallback & Audit**: Any provider timeout, `429`, `5xx`, or validation failure serves a deterministic grounded fallback (`source: 'fallback'`, `model: null`) and records every inquiry in `support_logs`.
