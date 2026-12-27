# Tomato Live — Food Delivery Backend

Competition-grade, concurrency-safe food delivery backend for **AccioJob India AI Open 2026 Round 2** (Track: Software Engineer — Backend).

- **Live Production API:** https://tomato-live-production-ba402b1d.up.railway.app
- **Live Swagger UI (`/docs`):** https://tomato-live-production-ba402b1d.up.railway.app/docs
- **OpenAPI 3.0.3 JSON:** https://tomato-live-production-ba402b1d.up.railway.app/openapi.json
- **Architecture Deep Dive:** [ARCHITECTURE.md](ARCHITECTURE.md)
- **Performance Evidence:** [docs/performance-evidence.md](docs/performance-evidence.md) and [evidence/README.md](evidence/README.md)
- **AI Usage Log:** [docs/ai-usage-log.md](docs/ai-usage-log.md)

---

## Problem Statement & Solution

Food delivery backends fail under concurrency when multiple workers or riders race for the same order, when GPS updates drop or lag, or when AI support chatbots hallucinate statuses and ETAs. **Tomato Live** solves this with:

1. **PostgreSQL-enforced invariants** (`60` `CHECK` constraints, `4` PL/pgSQL triggers, nullable composite unique constraint `dispatch_offers_one_active_claim_per_order`, and strict `Order -> DispatchOffer -> Rider` lock ordering) guaranteeing **zero double assignments** and **zero rider capacity violations**.
2. **Redis GEO + 60s offline exclusion** via atomic Lua ingestion (`POST /api/riders/:id/location`) and Haversine distance recomputation.
3. **BullMQ asynchronous dispatch + 1-second PostgreSQL reconciler** (`src/worker.ts`) handling 30-second offer expiration, fair `last_offered_at` rider rotation, and crash recovery.
4. **Real-time SSE tracking & dynamic EWMA ETA** (`GET /api/orders/:id/track`) with backpressure coalescing, `Last-Event-ID` snapshot recovery, and terminal rider-GPS privacy (`rider: null` after delivery/cancellation).
5. **Grounded single-turn Gemini AI support** (`POST /api/support/ask`) using `@google/genai@3.12.0` (`gemini-3.1-flash-lite`) for read-only tool selection (`retryOptions: { attempts: 1 }`), deterministic delay classification, and server-rendered factual responses.

---

## Technology Stack

- **Runtime & Language:** Node.js `22.14.0` (NodeNext ESM, native `process.loadEnvFile()`), TypeScript `5.9.3` (strict mode)
- **HTTP & Docs:** Express.js `5.3.0`, Helmet, OpenAPI `3.0.3` (`/docs`, `/openapi.json`), Zod `4.6.7`
- **Database:** PostgreSQL `16` (`postgres:16-alpine`), Prisma `7.10.1` + `@prisma/adapter-pg` + `pg`
- **Cache, GEO, Queue & Pub/Sub:** Redis `7.4` (`redis:7.4-alpine`, local Docker uses AOF + `noeviction`), `ioredis` `6.2.0`, BullMQ `6.9.0`
- **AI Support:** `@google/genai` `3.12.0` (`gemini-3.1-flash-lite`)
- **Auth & Crypto:** HS256 JWT (`jose`), `scrypt` password hashing, HMAC-SHA256 `timingSafeEqual` webhook verification
- **Observability & Testing:** Pino `10.4.0` (structured JSON + PII/secret redaction), Vitest `5.1.2`, Supertest `7.3.2`, ESLint `10`, Prettier

---

## Architecture Overview

Tomato Live runs as two stateless Node.js processes backed by PostgreSQL 16 and Redis 7.4:

- **API Process (`src/server.ts`)**: Serves REST & SSE endpoints, validates auth/RBAC, executes order/payment/offer-acceptance transactions, publishes `READY` dispatch jobs to BullMQ, and broadcasts tracking events over Redis Pub/Sub.
- **Worker Process (`src/worker.ts`)**: Runs the BullMQ `tl-dispatch` consumer and the 1-second PostgreSQL `DispatchReconciler` for overdue offer expiration (`30s` TTL) and orphan/retry recovery.

See [ARCHITECTURE.md](ARCHITECTURE.md) for Mermaid system, sequence, state-machine, and ER diagrams.

---

## Local Installation & Setup (Windows CMD)

1. **Install dependencies** (automatically runs `prisma generate` via `postinstall`):

```cmd
npm install
```

2. **Create `.env` from `.env.example`** and configure local credentials:

```cmd
copy .env.example .env
```

Default local host ports (chosen to avoid conflicts with default `5432` and `6379`):

- **API:** `3001`
- **PostgreSQL:** `127.0.0.1:5433` (container `5432`)
- **Redis:** `127.0.0.1:6380` (container `6379`)

3. **Start PostgreSQL and Redis via Docker Compose:**

```cmd
docker compose config --quiet
docker compose up -d
docker compose ps
```

4. **Apply migrations and validate Prisma Client:**

```cmd
npx prisma migrate deploy
npx prisma validate
npx prisma generate
```

5. **Build and run API + Worker:**

```cmd
npm run build
npm start
npm run worker:start
```

For hot-reload development:

```cmd
npm run dev
npm run worker
```

### Environment Variables (`.env.example`)

All configuration is validated at startup by `src/config/env.ts` (Zod). Key groups in [`.env.example`](.env.example):

- **Core & Database:** `NODE_ENV`, `PORT`, `LOG_LEVEL`, `DATABASE_URL`, `DATABASE_POOL_MAX`, `TEST_DATABASE_URL` (fail-closed isolated test DB `tomato_live_test`), `POSTGRES_*`
- **Redis:** `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_KEY_PREFIX`
- **Auth & Eval:** `JWT_SECRET` (>=32 chars, placeholder rejected in production), `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_EXPIRES_IN_SECONDS` (`43200`), `ENABLE_EVAL_ACTORS`
- **Payments:** `PAYMENT_WEBHOOK_SECRET`, `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (`300`), `PAYMENT_AMOUNT_UNIT` (`RUPEES`)
- **Rider GEO & Dispatch:** `RIDER_OFFLINE_AFTER_SECONDS` (`60`), `RIDER_SEARCH_RADIUS_KM` (`5`), `DISPATCH_WORKER_CONCURRENCY` (`5`), `DISPATCH_RECONCILE_INTERVAL_MS` (`1000`), `DISPATCH_OFFER_TTL_MS` (`30000`), `DISPATCH_CANDIDATE_LIMIT` (`5`)
- **ETA & AI Support:** `ETA_ROAD_FACTOR` (`1.3`), `ETA_DEFAULT_SPEED_KMH` (`18`), `LLM_PROVIDER` (`gemini` | `disabled`), `GEMINI_API_KEY`, `GEMINI_MODEL` (`gemini-3.1-flash-lite`), `AI_SUPPORT_TIMEOUT_MS` (`12000`), `AI_SUPPORT_RATE_LIMIT_MAX` (`20`)

---

## Official Endpoints & Test Hooks

| Method | Path                                     | Auth / Role                                                | Description                                                                             |
| ------ | ---------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `GET`  | `/`                                      | Public                                                     | Service metadata                                                                        |
| `GET`  | `/health`                                | Public                                                     | Liveness check (`200`)                                                                  |
| `GET`  | `/ready`                                 | Public                                                     | Readiness check (`SELECT 1` + Redis `PING`, `200` or `503`)                             |
| `GET`  | `/docs`                                  | Public                                                     | Swagger UI OpenAPI documentation                                                        |
| `GET`  | `/openapi.json`                          | Public                                                     | OpenAPI 3.0.3 specification                                                             |
| `POST` | `/api/auth/login`                        | Public                                                     | Email/password login -> HS256 JWT                                                       |
| `GET`  | `/api/auth/me`                           | `Bearer` JWT                                               | Current authenticated principal                                                         |
| `POST` | `/api/eval/actors`                       | Hook (`ENABLE_EVAL_ACTORS=true`)                           | Bulk synthetic riders, restaurants, customers & menus                                   |
| `GET`  | `/api/restaurants/:id/menu`              | `CUSTOMER`, owner, `ADMIN`                                 | Active menu items & server-side prices                                                  |
| `POST` | `/api/orders`                            | `CUSTOMER` (`Idempotency-Key`)                             | Idempotent order creation with server-side pricing                                      |
| `GET`  | `/api/orders/:id`                        | Owner (`CUSTOMER`/`RESTAURANT`), assigned `RIDER`, `ADMIN` | Authoritative order snapshot                                                            |
| `POST` | `/api/orders/:id/status`                 | Role-guarded                                               | State transition (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`)           |
| `POST` | `/api/payments/webhook`                  | `X-Signature` HMAC-SHA256                                  | Raw-body payment webhook with `PaymentEvent` deduplication                              |
| `POST` | `/api/riders/:id/location`               | `RIDER` (self)                                             | High-frequency GPS ingestion into Redis GEO                                             |
| `GET`  | `/api/riders/:id/offers`                 | `RIDER` (self)                                             | List unexpired `PENDING` dispatch offers                                                |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `RIDER` (self)                                             | Atomic offer acceptance & capacity transfer                                             |
| `GET`  | `/api/orders/:id/track`                  | `CUSTOMER` (owner), `ADMIN`                                | Real-time SSE tracking (`snapshot`, `status`, `assigned`, `location`, `eta`, `offline`) |
| `POST` | `/api/support/ask`                       | `CUSTOMER` (owner), `ADMIN`                                | Grounded single-turn Gemini AI support + deterministic fallback                         |
| `GET`  | `/api/admin/delays`                      | `ADMIN`                                                    | Paginated active-order delay classifications (no LLM calls)                             |

---

## Core Workflows

### Authentication & Role Behavior

- Passwords use `scrypt`; JWTs use HS256 (`jose`) with `sub`, `role`, `iss`, `aud`, `jti`, `exp`.
- Roles (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`) are enforced by `authenticate` and `requireRoles`.

### Order Creation & Menu Compatibility (`POST /api/orders`)

1. Discover valid `menu_item_id` and `name` values via `GET /api/restaurants/:id/menu` (evaluation restaurants from `POST /api/eval/actors` seed `"Veg Thali"`, `"Paneer Roll"`, and `"Masala Chai"`).
2. Send `POST /api/orders` with `Authorization: Bearer <customer_jwt>` and `Idempotency-Key: <unique-ascii-key>`:

```json
{
  "restaurant_id": "<restaurant-uuid>",
  "items": [{ "menu_item_id": "<menu-item-uuid>", "quantity": 2 }],
  "delivery_location": { "lat": 25.612, "lng": 85.123 }
}
```

Or by evaluation menu item name:

```json
{
  "restaurant_id": "<restaurant-uuid>",
  "items": [
    { "name": "Veg Thali", "quantity": 1 },
    { "name": "Masala Chai", "quantity": 2 }
  ]
}
```

3. The server computes `order.total` from authoritative menu prices (ignoring any client-supplied price). Pass the returned `order.total` as `data.amount` in `POST /api/payments/webhook`.

### Order State Machine & Cancellation Rules

- Legal transitions: `PLACED -> ACCEPTED` (`RESTAURANT`), `ACCEPTED -> READY` (`RESTAURANT`), `READY -> PICKED_UP` (`RIDER`), `PICKED_UP -> DELIVERED` (`RIDER`).
- `PLACED -> ACCEPTED` requires `payment_status === 'SUCCEEDED'` (`409` otherwise).
- Cancellation (`CANCELLED`): allowed by `CUSTOMER`, `RESTAURANT`, or `ADMIN` from `PLACED`, `ACCEPTED`, or `READY` only; cancellation after `PICKED_UP` is **not** permitted. Cancelling a paid order sets `refund_status = 'REQUIRED'` and releases any active rider capacity.

### Payment Webhook Signing (`POST /api/payments/webhook`)

- Uses `express.raw({ type: () => true, limit: '64kb', inflate: false })` registered on `/api/payments/webhook` before `express.json()`.
- Header format: `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`
- Signed payload: `${timestamp}.${rawBody}` using `PAYMENT_WEBHOOK_SECRET` (official mock test secret on evaluation deployment: `whsec_aiopen_r2_test`).
- Helper command: `npm run payment:simulate -- --order-id <uuid> --amount <number>`

### Dispatch & Rider Capacity

- When an order becomes `READY`, the worker searches Redis GEO within `5 km`, filters riders seen within `60s`, rotates candidates fairly by `last_offered_at`, and inserts a `PENDING` offer (`30s` TTL).
- PostgreSQL trigger `tl_apply_offer_capacity()` atomically manages `reserved` and `active_load` (`reserved + active_load <= capacity`).

### SSE Tracking (`GET /api/orders/:id/track`)

- Emits `retry: 3000`, initial `snapshot`, live `status`/`assigned`/`location`/`eta`/`offline` frames, and `15s` `: ping` heartbeats.
- Terminal `DELIVERED` and `CANCELLED` snapshots return `rider: null` (zero live GPS leaked).

### AI Customer Support (`POST /api/support/ask`)

- Single-turn Gemini `generateContent` (`FunctionCallingConfigMode.ANY`, `retryOptions: { attempts: 1 }`, `AI_SUPPORT_TIMEOUT_MS=12000`) selects read-only tools (`getOrderStatus`, `getRiderLocation`, `getEstimatedArrival`, `getOrderTimeline`, `getDelayReason`).
- Backend verifies order fingerprint, classifies delays (`RIDER_GPS_STALE`, etc.), renders the answer deterministically, and logs `source` (`llm` | `fallback`) in `support_logs`.

---

## Feature Status (AccioJob Requirements)

| Requirement                                   | Status              | Production / Local Verification                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1** Auth, RBAC & Eval Actors               | **Verified**        | Production `POST /api/eval/actors`, `401`/`403`/`400` checks, `auth.test.ts`, `evaluation.test.ts`                                                                                                                                                                                                                                              |
| **M2** Orders, Pricing & Idempotency          | **Verified**        | Production & `orders.test.ts` (server pricing, `Idempotency-Key`, payment gate, legal/illegal transitions)                                                                                                                                                                                                                                      |
| **M3** Rider Location & Offline Detection     | **Verified**        | Production 65s offline rider exclusion (`0` offers to offline closer rider; `813 ms` to online rider)                                                                                                                                                                                                                                           |
| **M4** Async Dispatch & Capacity              | **Verified**        | Production 30s expiry + `409 OFFER_EXPIRED` + reassignment; `300/300` orders with `0` double assignments                                                                                                                                                                                                                                        |
| **M5** Real-Time SSE & Dynamic ETA            | **Verified**        | Production `605,809 ms` (10+ min) continuous SSE stream (`212` events, `40` heartbeats, `0` drops)                                                                                                                                                                                                                                              |
| **M6** Signed Payment Webhooks                | **Verified**        | Production `200` valid, `401` forged/stale, `409 DUPLICATE_PAYMENT_EVENT`, `test:payments`                                                                                                                                                                                                                                                      |
| **M7** Grounded AI Support & Delays           | **Verified**        | Production `4/4` `source: "llm"` (`gemini-3.1-flash-lite`), `RIDER_GPS_STALE` in `/api/support/ask` & `/api/admin/delays`                                                                                                                                                                                                                       |
| **G1** Zero Double Assignment & Capacity      | **Verified**        | Production 300-order benchmark (`0` double assignments, `0` capacity violations) + `test:race` S1–S11                                                                                                                                                                                                                                           |
| **G2** 200 Orders / 100 Moving Riders         | **Verified**        | Local simulator `npm run simulate -- --scenario A` (`200/200` delivered, `0` violations)                                                                                                                                                                                                                                                        |
| **Bonus — Rate Limiting**                     | **Verified**        | Atomic Redis Lua (`20` req / `60s` per user on `/api/support/ask`, configurable via `AI_SUPPORT_RATE_LIMIT_MAX` / `AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS`); production `#20 -> 200`, `#21 -> 429 RATE_LIMIT_EXCEEDED` (`0` Gemini calls on reject) + local concurrent `test:support` (`Retry-After` integer TTL header added & verified locally) |
| **Engineering — OpenAPI, Reconciler, Docker** | **Verified**        | Swagger `/docs`, 1s `DispatchReconciler`, multi-stage `Dockerfile`, `verify:prod-containers`                                                                                                                                                                                                                                                    |
| **Bonus — Route Batching & Surge**            | **Not Implemented** | Intentionally skipped before submission to preserve M4/M5/G1/G2 stability (`capacity: 2` concurrent orders supported)                                                                                                                                                                                                                           |

---

## Verified Performance Evidence

- **Production 300-Order / 100-Rider Benchmark ([evidence/production-benchmark-300.json](evidence/production-benchmark-300.json)):**
  - `100` synthetic moving riders (`capacity: 2`), `10` restaurants, `300` customers, ~`2.5 orders/sec`.
  - **120s cutoff:** `299` created, `298` paid, `296` `READY`, `290` assigned, `285` delivered (`15` remaining).
  - **With ~6s drain (`125.7s` total):** **`300/300` delivered**, `0` duplicate assignments detected, `0` capacity violations observed post-drain, `0` non-terminal orders/pending offers.
  - **`READY` -> First Offer:** `p50: 48 ms`, `p95: 446 ms`, `p99: 880 ms`, `max: 1,652 ms`.
  - **`READY` -> Accepted:** `p50: 2,038 ms`, `p95: 3,586 ms`, `p99: 4,312 ms`, `max: 6,345 ms` (includes simulated rider polling/reaction time).
- **Production M7 Gemini Support ([evidence/production-m1-to-m7-summary.json](evidence/production-m1-to-m7-summary.json)):** `4/4` `source: "llm"` (`9,573 ms`, `5,713 ms`, `1,329 ms`, `6,503 ms`).
- **Production M5 SSE Stability ([evidence/production-m1-to-m7-summary.json](evidence/production-m1-to-m7-summary.json)):** `605,809 ms`, `212` events, `40` heartbeats, `0` premature disconnects.
- **Production Rate Limiting ([evidence/production-m1-to-m7-summary.json](evidence/production-m1-to-m7-summary.json)):** `POST /api/support/ask` atomic Redis Lua (`20` req / `60s` per user): `#1 -> 200`, controlled `1 -> 19` fixture advance, `#20 -> 200`, `#21 -> 429 RATE_LIMIT_EXCEEDED` with `0` Gemini invocations (`support_logs_created_count: 2`).
- **Local Automated Suite (`npm test`, commit `98801e7`):** `39/39` files, **`385/385` tests PASSED**; `test:db` **`7/7` PASSED**; `test:race` **`10/10` PASSED**.
- **Local G2 Simulator (`npm run simulate -- --scenario A`):** **`200/200` delivered**, `100` synthetic moving riders, `0` double assignments or capacity violations ([evidence/local-g2-simulator-200.json](evidence/local-g2-simulator-200.json)).

See [docs/performance-evidence.md](docs/performance-evidence.md) for full metrics and disclosed benchmark limitations.

---

## Available Commands (`package.json`)

| Command                                                                                                         | Purpose                                                         |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `npm run dev` / `npm run worker`                                                                                | Start API / worker in watch mode (`tsx`)                        |
| `npm run build`                                                                                                 | Generate Prisma Client and compile to `dist/`                   |
| `npm start` / `npm run worker:start`                                                                            | Run compiled API (`dist/server.js`) / worker (`dist/worker.js`) |
| `npm run typecheck` / `npm run lint` / `npm run format:check`                                                   | Static type, ESLint, and Prettier checks                        |
| `npm test`                                                                                                      | Run all unit and integration tests (`tomato_live_test`)         |
| `npm run test:infra` / `test:db` / `test:race`                                                                  | Infrastructure, DB constraint, and S1–S11 race tests            |
| `npm run test:payments` / `test:locations` / `test:dispatch` / `test:offers` / `test:tracking` / `test:support` | Domain-specific test suites                                     |
| `npm run simulate -- --scenario A`                                                                              | Run local compiled API+worker dispatch simulator (`A`–`F`)      |
| `npm run seed:admin` / `npm run seed:demo`                                                                      | Idempotent admin / synthetic demo account seeding               |

---

## Known Limitations & Trade-Offs

- **No Automatic Reassignment After Acceptance:** Once a rider accepts an offer (`ACCEPTED`), there is no automatic unassignment if that rider subsequently goes offline; `support-delay.service.ts` classifies stale GPS as `RIDER_GPS_STALE`.
- **Auth DB Check on GPS Pings:** `authenticate` verifies the user on each `POST /api/riders/:id/location` call (adding a lightweight PostgreSQL read per ping).
- **GPS Arrival-Order Handling:** `UPDATE_LOCATION_LUA` reads Redis `TIME` server-side for `last_seen_ms` and unconditionally overwrites coordinates in server processing order (no client timestamp ordering check); SSE streams separately apply monotonic `lastRiderLocationMs` guards.
- **Individual Order ETA:** ETA is computed per order using Haversine (`ETA_ROAD_FACTOR = 1.3`) + EWMA speed rather than multi-stop route optimization.
- **Capacity Two vs. Route Batching:** Riders support `capacity: 2` concurrent orders, but genuine route-aware order batching and surge-aware assignment are not implemented.
- **Mock Payments & Synthetic Sandbox:** Production testing used synthetic evaluation actors (`POST /api/eval/actors`), synthetic moving rider coordinates, and mock webhooks (`whsec_aiopen_r2_test`), not real payment gateways or real customers.
- **External Gemini Dependency & Fallback:** `retryOptions: { attempts: 1 }` prevents multi-turn backoff stalls; transient `429`/`5xx`/timeouts immediately serve deterministic grounded fallback (`source: "fallback"`).
- **Scale Claim Boundary:** Throughput is validated up to the controlled 300-order / 2-minute production benchmark (`1` API + `1` worker replica), not sustained `50,000 orders/day` production traffic.

---

## Dedicated Test Logins

These accounts are provisioned in the public competition sandbox (`https://tomato-live-production-ba402b1d.up.railway.app`) for interactive manual testing only. Their demo password (`TomatoLiveDemo#2026`) is intentionally shared as a disposable test credential—not an operational secret—and the accounts contain zero private or real customer data.

| Role         | Email                               | Password              | Seeded Resources                                                                              |
| ------------ | ----------------------------------- | --------------------- | --------------------------------------------------------------------------------------------- |
| `CUSTOMER`   | `demo.customer@tomato-live.local`   | `TomatoLiveDemo#2026` | Synthetic customer profile (`Demo Customer`)                                                  |
| `RESTAURANT` | `demo.restaurant@tomato-live.local` | `TomatoLiveDemo#2026` | `Demo Spice Kitchen` + 3 menu items (`Paneer Tikka Bowl`, `Masala Dosa Combo`, `Mango Lassi`) |
| `RIDER`      | `demo.rider@tomato-live.local`      | `TomatoLiveDemo#2026` | Synthetic rider (`Demo Rider`, `capacity: 2`)                                                 |

- **Automated Evaluators:** Use `POST /api/eval/actors` to generate isolated evaluation batches with independent JWTs and coordinates.
- **Administrator Access:** Private `ADMIN` credentials are intentionally undisclosed. Local administrator provisioning is available via `npm run seed:admin` (`SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`).
