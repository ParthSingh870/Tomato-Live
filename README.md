# 🍅 Tomato Live

**Food Delivery Backend**

Competition-grade, concurrency-safe food delivery backend for **AccioJob India AI Open 2026 Round 2** (Track: Software Engineer — Backend).

[**Live Production API**](https://tomato-live-production-ba402b1d.up.railway.app) · [**Swagger UI**](https://tomato-live-production-ba402b1d.up.railway.app/docs) · [**OpenAPI 3.0.3 JSON**](https://tomato-live-production-ba402b1d.up.railway.app/openapi.json)

[Setup](#local-installation--setup-windows-cmd) · [Configuration](#environment-variables) · [Test logins](#dedicated-test-logins) · [Endpoints](#official-endpoints--test-hooks) · [Workflows](#core-workflows) · [Feature status](#feature-status-acciojob-requirements) · [Performance](#verified-performance-evidence)

## Architecture Overview

Tomato Live runs as two stateless Node.js processes backed by PostgreSQL 16 and Redis 7.4:

```mermaid
flowchart TD
    C["Customer · Rider · Restaurant"] <-->|REST and SSE| A["Express API"]
    A <-->|Orders and payments| P[("PostgreSQL")]
    A -->|READY jobs| Q["BullMQ"]
    A <-->|GPS and events| R[("Redis GEO · Pub/Sub")]
    Q --> W["Dispatch worker"]
    W <-->|Offers and capacity| P
    W -->|Nearby riders| R
    classDef api fill:#ffebe6,stroke:#e2664d,color:#772a1a
    classDef store fill:#e8f2ff,stroke:#6397cc,color:#143d68
    classDef job fill:#e2f6ef,stroke:#399d81,color:#125140
    class A api
    class P,R store
    class W,Q job
```

**API Process (`src/server.ts`)**

Serves REST & SSE endpoints, validates auth/RBAC, executes order/payment/offer-acceptance transactions, publishes `READY` dispatch jobs to BullMQ, and broadcasts tracking events over Redis Pub/Sub.

**Worker Process (`src/worker.ts`)**

Runs the BullMQ `tl-dispatch` consumer and the 1-second PostgreSQL `DispatchReconciler` for overdue offer expiration (`30s` TTL) and orphan/retry recovery.

See [Architecture Deep Dive](ARCHITECTURE.md) for Mermaid system, sequence, state-machine, and ER diagrams.

[Performance evidence](docs/performance-evidence.md) · [Benchmark data](evidence/README.md) · [AI Usage Log](docs/ai-usage-log.md)

## Problem Statement & Solution

Food delivery backends fail under concurrency when multiple workers or riders race for the same order, when GPS updates drop or lag, or when AI support chatbots hallucinate statuses and ETAs. **Tomato Live** solves this with:

**1. PostgreSQL-enforced invariants**

(`60` `CHECK` constraints, `4` PL/pgSQL triggers, nullable composite unique constraint `dispatch_offers_one_active_claim_per_order`, and strict `Order -> DispatchOffer -> Rider` lock ordering) guaranteeing **zero double assignments** and **zero rider capacity violations**.

**2. Redis GEO + 60s offline exclusion**

via atomic Lua ingestion (`POST /api/riders/:id/location`) and Haversine distance recomputation.

**3. BullMQ asynchronous dispatch + 1-second PostgreSQL reconciler**

(`src/worker.ts`) handling 30-second offer expiration, fair `last_offered_at` rider rotation, and crash recovery.

**4. Real-time SSE tracking & dynamic EWMA ETA**

(`GET /api/orders/:id/track`) with backpressure coalescing, `Last-Event-ID` snapshot recovery, and terminal rider-GPS privacy (`rider: null` after delivery/cancellation).

**5. Grounded single-turn Gemini AI support**

(`POST /api/support/ask`) using `@google/genai@3.12.0` (`gemini-3.1-flash-lite`) for read-only tool selection (`retryOptions: { attempts: 1 }`), deterministic delay classification, and server-rendered factual responses.

## Technology Stack

| Component                       | Technology                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Runtime & Language**          | Node.js `22.14.0` (NodeNext ESM, native `process.loadEnvFile()`), TypeScript `5.9.3` (strict mode)               |
| **HTTP & Docs**                 | Express.js `5.3.0`, Helmet, OpenAPI `3.0.3` (`/docs`, `/openapi.json`), Zod `4.6.7`                              |
| **Database**                    | PostgreSQL `16` (`postgres:16-alpine`), Prisma `7.10.1` + `@prisma/adapter-pg` + `pg`                            |
| **Cache, GEO, Queue & Pub/Sub** | Redis `7.4` (`redis:7.4-alpine`, local Docker uses AOF + `noeviction`), `ioredis` `6.2.0`, BullMQ `6.9.0`        |
| **AI Support**                  | `@google/genai` `3.12.0` (`gemini-3.1-flash-lite`)                                                               |
| **Auth & Crypto**               | HS256 JWT (`jose`), `scrypt` password hashing, HMAC-SHA256 `timingSafeEqual` webhook verification                |
| **Observability & Testing**     | Pino `10.4.0` (structured JSON + PII/secret redaction), Vitest `5.1.2`, Supertest `7.3.2`, ESLint `10`, Prettier |

## Local Installation & Setup (Windows CMD)

### 1. Install dependencies

The `postinstall` hook runs `prisma generate` automatically.

```cmd
npm install
```

### 2. Create `.env` from `.env.example` and configure local credentials

```cmd
copy .env.example .env
```

Default local host ports (chosen to avoid conflicts with default `5432` and `6379`):

- **API:** `3001`
- **PostgreSQL:** `127.0.0.1:5433` (container `5432`)
- **Redis:** `127.0.0.1:6380` (container `6379`)

### 3. Start PostgreSQL and Redis via Docker Compose

```cmd
docker compose config --quiet
docker compose up -d
docker compose ps
```

### 4. Apply migrations and validate Prisma Client

```cmd
npx prisma migrate deploy
npx prisma validate
npx prisma generate
```

### 5. Build and run API + Worker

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

## Environment Variables

Start with [`.env.example`](.env.example). At startup, `src/config/env.ts` validates the configuration with Zod.

[Core](#core--database) · [Redis](#redis) · [Auth](#auth--evaluation) · [Payments](#payments) · [Dispatch](#rider-geo--dispatch) · [ETA](#eta) · [AI](#ai-support)

### Core & Database

| Variable            | Purpose / setting                                         |
| ------------------- | --------------------------------------------------------- |
| `NODE_ENV`          | Runtime environment                                       |
| `PORT`              | API port                                                  |
| `LOG_LEVEL`         | Logging level                                             |
| `DATABASE_URL`      | PostgreSQL connection                                     |
| `DATABASE_POOL_MAX` | Maximum connections per pool                              |
| `TEST_DATABASE_URL` | Isolated test database, `tomato_live_test`. Fails closed. |
| `POSTGRES_*`        | Local PostgreSQL container settings                       |

### Redis

| Variable           | Purpose / setting        |
| ------------------ | ------------------------ |
| `REDIS_URL`        | Connection URL           |
| `REDIS_HOST`       | Server host              |
| `REDIS_PORT`       | Server port              |
| `REDIS_PASSWORD`   | Connection password      |
| `REDIS_KEY_PREFIX` | Namespace for Redis keys |

### Auth & Evaluation

| Variable                 | Purpose / setting                                        |
| ------------------------ | -------------------------------------------------------- |
| `JWT_SECRET`             | At least 32 characters. Production rejects placeholders. |
| `JWT_ISSUER`             | Token issuer                                             |
| `JWT_AUDIENCE`           | Intended audience                                        |
| `JWT_EXPIRES_IN_SECONDS` | Token lifetime · 43,200 seconds (12 hours)               |
| `ENABLE_EVAL_ACTORS`     | Enables the evaluation actor endpoint                    |

### Payments

| Variable                            | Purpose / setting                 |
| ----------------------------------- | --------------------------------- |
| `PAYMENT_WEBHOOK_SECRET`            | Webhook signing secret            |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Timestamp tolerance · 300 seconds |
| `PAYMENT_AMOUNT_UNIT`               | Amount unit · `RUPEES`            |

### Rider GEO & Dispatch

| Variable                         | Purpose / setting                  |
| -------------------------------- | ---------------------------------- |
| `RIDER_OFFLINE_AFTER_SECONDS`    | Offline threshold · 60 seconds     |
| `RIDER_SEARCH_RADIUS_KM`         | Search radius · 5 km               |
| `DISPATCH_WORKER_CONCURRENCY`    | Worker concurrency · 5             |
| `DISPATCH_RECONCILE_INTERVAL_MS` | Reconciliation interval · 1,000 ms |
| `DISPATCH_OFFER_TTL_MS`          | Offer lifetime · 30,000 ms         |
| `DISPATCH_CANDIDATE_LIMIT`       | Candidate limit · 5                |

### ETA

| Variable                | Purpose / setting              |
| ----------------------- | ------------------------------ |
| `ETA_ROAD_FACTOR`       | Road distance multiplier · 1.3 |
| `ETA_DEFAULT_SPEED_KMH` | Default speed · 18 km/h        |

### AI Support

| Variable                    | Purpose / setting                      |
| --------------------------- | -------------------------------------- |
| `LLM_PROVIDER`              | `gemini` or `disabled`                 |
| `GEMINI_API_KEY`            | Gemini API credential                  |
| `GEMINI_MODEL`              | `gemini-3.1-flash-lite`                |
| `AI_SUPPORT_TIMEOUT_MS`     | Support time budget · 12,000 ms        |
| `AI_SUPPORT_RATE_LIMIT_MAX` | Request limit · 20 per user per window |

## Dedicated Test Logins

These accounts are provisioned in the public competition sandbox (`https://tomato-live-production-ba402b1d.up.railway.app`) for interactive manual testing only.

Their demo password (`TomatoLiveDemo#2026`) is intentionally shared as a disposable test credential—not an operational secret—and the accounts contain zero private or real customer data.

| Role         | Email                               | Password              |
| ------------ | ----------------------------------- | --------------------- |
| `CUSTOMER`   | `demo.customer@tomato-live.local`   | `TomatoLiveDemo#2026` |
| `RESTAURANT` | `demo.restaurant@tomato-live.local` | `TomatoLiveDemo#2026` |
| `RIDER`      | `demo.rider@tomato-live.local`      | `TomatoLiveDemo#2026` |

### Seeded Resources

- **CUSTOMER** — Synthetic customer profile (`Demo Customer`)

- **RESTAURANT** — `Demo Spice Kitchen` + 3 menu items (`Paneer Tikka Bowl`, `Masala Dosa Combo`, `Mango Lassi`)

- **RIDER** — Synthetic rider (`Demo Rider`, `capacity: 2`)

- **Automated Evaluators:** Use `POST /api/eval/actors` to generate isolated evaluation batches with independent JWTs and coordinates.

- **Administrator Access:** Private `ADMIN` credentials are intentionally undisclosed. Local administrator provisioning is available via `npm run seed:admin` (`SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`).

## Official Endpoints & Test Hooks

[Swagger UI](https://tomato-live-production-ba402b1d.up.railway.app/docs) · [OpenAPI specification](https://tomato-live-production-ba402b1d.up.railway.app/openapi.json)

### System · 5 endpoints

#### GET `/`

Service metadata

- **Access** — Public

#### GET `/health`

Liveness check (`200`)

- **Access** — Public

#### GET `/ready`

Readiness check (`SELECT 1` + Redis `PING`, `200` or `503`)

- **Access** — Public

#### GET `/docs`

Swagger UI OpenAPI documentation

- **Access** — Public

#### GET `/openapi.json`

OpenAPI 3.0.3 specification

- **Access** — Public

### Authentication & evaluation · 3 endpoints

#### POST `/api/auth/login`

Email/password login -> HS256 JWT

- **Access** — Public

#### GET `/api/auth/me`

Current authenticated principal

- **Access** — `Bearer` JWT

#### POST `/api/eval/actors`

Bulk synthetic riders, restaurants, customers & menus

- **Access** — Hook (`ENABLE_EVAL_ACTORS=true`)

### Restaurants & orders · 4 endpoints

#### GET `/api/restaurants/:id/menu`

Active menu items & server-side prices

- **Access** — `CUSTOMER`, owner, `ADMIN`

#### POST `/api/orders`

Idempotent order creation with server-side pricing

- **Access** — `CUSTOMER` (`Idempotency-Key`)

#### GET `/api/orders/:id`

Authoritative order snapshot

- **Access** — Owner (`CUSTOMER`/`RESTAURANT`), assigned `RIDER`, `ADMIN`

#### POST `/api/orders/:id/status`

State transition (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`)

- **Access** — Role-guarded

### Payments · 1 endpoint

#### POST `/api/payments/webhook`

Raw-body payment webhook with `PaymentEvent` deduplication

- **Access** — `X-Signature` HMAC-SHA256

### Riders · 3 endpoints

#### POST `/api/riders/:id/location`

High-frequency GPS ingestion into Redis GEO

- **Access** — `RIDER` (self)

#### GET `/api/riders/:id/offers`

List unexpired `PENDING` dispatch offers

- **Access** — `RIDER` (self)

#### POST `/api/riders/:id/offers/:offerId/accept`

Atomic offer acceptance & capacity transfer

- **Access** — `RIDER` (self)

### Tracking, support & administration · 3 endpoints

#### GET `/api/orders/:id/track`

Real-time SSE tracking (`snapshot`, `status`, `assigned`, `location`, `eta`, `offline`)

- **Access** — `CUSTOMER` (owner), `ADMIN`

#### POST `/api/support/ask`

Grounded single-turn Gemini AI support + deterministic fallback

- **Access** — `CUSTOMER` (owner), `ADMIN`

#### GET `/api/admin/delays`

Paginated active-order delay classifications (no LLM calls)

- **Access** — `ADMIN`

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

```mermaid
flowchart TD
    P[PLACED] -->|Restaurant · paid order| A[ACCEPTED]
    A -->|Restaurant| R[READY]
    R -->|Assigned rider| U[PICKED_UP]
    U -->|Assigned rider| D[DELIVERED]
    P -.-> X[CANCELLED]
    A -.-> X
    R -.-> X
    classDef active fill:#e8f2ff,stroke:#6397cc,color:#143d68
    classDef done fill:#e2f6ef,stroke:#399d81,color:#125140
    classDef stop fill:#ffebe6,stroke:#e2664d,color:#772a1a
    class P,A,R,U active
    class D done
    class X stop
```

| Transition            | Role       |
| --------------------- | ---------- |
| PLACED → ACCEPTED     | RESTAURANT |
| ACCEPTED → READY      | RESTAURANT |
| READY → PICKED_UP     | RIDER      |
| PICKED_UP → DELIVERED | RIDER      |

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

| Stream stage       | Event                     |
| ------------------ | ------------------------- |
| Reconnect interval | `retry: 3000`             |
| On connection      | `snapshot`                |
| Order updates      | `status`, `assigned`      |
| Rider updates      | `location`, `offline`     |
| Arrival estimate   | `eta`                     |
| Heartbeat          | `: ping` every 15 seconds |

- Terminal `DELIVERED` and `CANCELLED` snapshots return `rider: null` (zero live GPS leaked).

### AI Customer Support (`POST /api/support/ask`)

Gemini selects read-only tools in a single `generateContent` call.

| Setting          | Value                           |
| ---------------- | ------------------------------- |
| Function calling | `FunctionCallingConfigMode.ANY` |
| Retry policy     | `retryOptions: { attempts: 1 }` |
| Time budget      | `AI_SUPPORT_TIMEOUT_MS=12000`   |

#### Read-only tools

| Tool                  | Data                            |
| --------------------- | ------------------------------- |
| `getOrderStatus`      | Current order state             |
| `getRiderLocation`    | Rider location and availability |
| `getEstimatedArrival` | Delivery estimate               |
| `getOrderTimeline`    | Order milestones                |
| `getDelayReason`      | Reason for a delay              |

#### Server checks

1. Verify the order fingerprint.
2. Classify delays such as `RIDER_GPS_STALE`.
3. Render the answer deterministically.
4. Log `source` as `llm` or `fallback` in `support_logs`.

## Feature Status (AccioJob Requirements)

### Mandatory features

**M1 Auth, RBAC & Eval Actors** · Verified

Production `POST /api/eval/actors`, `401`/`403`/`400` checks, `auth.test.ts`, `evaluation.test.ts`

**M2 Orders, Pricing & Idempotency** · Verified

Production & `orders.test.ts` (server pricing, `Idempotency-Key`, payment gate, legal/illegal transitions)

**M3 Rider Location & Offline Detection** · Verified

Production 65s offline rider exclusion (`0` offers to offline closer rider; `813 ms` to online rider)

**M4 Async Dispatch & Capacity** · Verified

Production 30s expiry + `409 OFFER_EXPIRED` + reassignment; `300/300` orders with `0` double assignments

**M5 Real-Time SSE & Dynamic ETA** · Verified

Production `605,809 ms` (10+ min) continuous SSE stream (`212` events, `40` heartbeats, `0` drops)

**M6 Signed Payment Webhooks** · Verified

Production `200` valid, `401` forged/stale, `409 DUPLICATE_PAYMENT_EVENT`, `test:payments`

**M7 Grounded AI Support & Delays** · Verified

Production `4/4` `source: "llm"` (`gemini-3.1-flash-lite`), `RIDER_GPS_STALE` in `/api/support/ask` & `/api/admin/delays`

### Concurrency & simulation

**G1 Zero Double Assignment & Capacity** · Verified

Production 300-order benchmark (`0` double assignments, `0` capacity violations) + `test:race` S1–S11

**G2 200 Orders / 100 Moving Riders** · Verified

Local simulator `npm run simulate -- --scenario A` (`200/200` delivered, `0` violations)

### Bonus & engineering

**Bonus — Rate Limiting** · Verified

- **Scope** — `/api/support/ask` only, using atomic Redis Lua.
- **Limit** — 20 requests per 60 seconds per user.
- **Settings** — `AI_SUPPORT_RATE_LIMIT_MAX` and `AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS`.
- **Production** — #20 returned 200. #21 returned `429 RATE_LIMIT_EXCEEDED` with zero Gemini calls.
- **Local** — Concurrent `test:support` checks verified the integer TTL in the `Retry-After` header.

**Engineering — OpenAPI, Reconciler, Docker** · Verified

Swagger `/docs`, 1s `DispatchReconciler`, multi-stage `Dockerfile`, `verify:prod-containers`

**Bonus — Route Batching & Surge** · **Not Implemented**

Intentionally skipped before submission to preserve M4/M5/G1/G2 stability (`capacity: 2` concurrent orders supported)

## Verified Performance Evidence

### Production · 300 orders / 100 riders

`100` synthetic moving riders (`capacity: 2`), `10` restaurants, `300` customers, ~`2.5 orders/sec`.

#### At the 120-second cutoff

| Created | Paid | Ready | Assigned | Delivered |
| ------- | ---- | ----- | -------- | --------- |
| 299     | 298  | 296   | 290      | **285**   |

The remaining 15 orders finished during a roughly 6-second drain.

#### Final result · 125.7 seconds

- **300/300 delivered**
- 0 duplicate assignments detected
- 0 capacity violations observed after drain
- 0 non-terminal orders or pending offers

#### Dispatch latency

| From READY  | p50      | p95      | p99      | Max      |
| ----------- | -------- | -------- | -------- | -------- |
| First offer | 48 ms    | 446 ms   | 880 ms   | 1,652 ms |
| Accepted    | 2,038 ms | 3,586 ms | 4,312 ms | 6,345 ms |

Acceptance includes simulated rider polling/reaction time. [Benchmark JSON](evidence/production-benchmark-300.json)

### Production checks

**Production M7 Gemini Support**

`4/4` `source: "llm"` (`9,573 ms`, `5,713 ms`, `1,329 ms`, `6,503 ms`).

**Production M5 SSE Stability**

`605,809 ms`, `212` events, `40` heartbeats, `0` premature disconnects.

**Production Rate Limiting**

The atomic Redis Lua counter allows 20 requests per user every 60 seconds on `POST /api/support/ask`.

| Check                   | Result                           |
| ----------------------- | -------------------------------- |
| Request #1              | HTTP 200                         |
| Controlled test fixture | Counter advanced from 1 to 19    |
| Request #20             | HTTP 200                         |
| Request #21             | HTTP 429 · `RATE_LIMIT_EXCEEDED` |

The rejected request made zero Gemini calls. The run recorded `support_logs_created_count: 2`.

[M1–M7 evidence](evidence/production-m1-to-m7-summary.json)

### Local verification

**Local Automated Suite (`npm test`, commit `98801e7`):** `39/39` files, **`385/385` tests PASSED**; `test:db` **`7/7` PASSED**; `test:race` **`10/10` PASSED**.

**Local G2 Simulator (`npm run simulate -- --scenario A`):** **`200/200` delivered**, `100` synthetic moving riders, `0` double assignments or capacity violations ([evidence/local-g2-simulator-200.json](evidence/local-g2-simulator-200.json)).

See [docs/performance-evidence.md](docs/performance-evidence.md) for full metrics and disclosed benchmark limitations.

## Available Commands (`package.json`)

### Run & build

| Command                | Purpose                                       |
| ---------------------- | --------------------------------------------- |
| `npm run dev`          | Start API in watch mode with tsx              |
| `npm run worker`       | Start worker in watch mode with tsx           |
| `npm run build`        | Generate Prisma Client and compile to `dist/` |
| `npm start`            | Run compiled API, `dist/server.js`            |
| `npm run worker:start` | Run compiled worker, `dist/worker.js`         |

### Quality checks

| Command                | Purpose                                              |
| ---------------------- | ---------------------------------------------------- |
| `npm run typecheck`    | Static types                                         |
| `npm run lint`         | ESLint                                               |
| `npm run format:check` | Prettier                                             |
| `npm test`             | All unit and integration tests on `tomato_live_test` |
| `npm run test:infra`   | Infrastructure                                       |
| `npm run test:db`      | Database constraints, recovery and simulator metrics |
| `npm run test:race`    | S1–S11 race tests                                    |

### Domain tests

| Command                  | Coverage        |
| ------------------------ | --------------- |
| `npm run test:payments`  | Payments        |
| `npm run test:locations` | Rider locations |
| `npm run test:dispatch`  | Dispatch        |
| `npm run test:offers`    | Rider offers    |
| `npm run test:tracking`  | Live tracking   |
| `npm run test:support`   | AI support      |

### Simulation & seed data

| Command                            | Purpose                                                |
| ---------------------------------- | ------------------------------------------------------ |
| `npm run simulate -- --scenario A` | Local compiled API and worker simulator, scenarios A–F |
| `npm run seed:admin`               | Idempotent admin seeding                               |
| `npm run seed:demo`                | Idempotent synthetic demo account seeding              |

## Known Limitations & Trade-Offs

**No Automatic Reassignment After Acceptance**

Once a rider accepts an offer (`ACCEPTED`), there is no automatic unassignment if that rider subsequently goes offline; `support-delay.service.ts` classifies stale GPS as `RIDER_GPS_STALE`.

**Auth DB Check on GPS Pings**

`authenticate` verifies the user on each `POST /api/riders/:id/location` call (adding a lightweight PostgreSQL read per ping).

**GPS Arrival-Order Handling**

`UPDATE_LOCATION_LUA` reads Redis `TIME` server-side for `last_seen_ms` and unconditionally overwrites coordinates in server processing order (no client timestamp ordering check); SSE streams separately apply monotonic `lastRiderLocationMs` guards.

**Individual Order ETA**

ETA is computed per order using Haversine (`ETA_ROAD_FACTOR = 1.3`) + EWMA speed rather than multi-stop route optimization.

**Capacity Two vs. Route Batching**

Riders support `capacity: 2` concurrent orders, but genuine route-aware order batching and surge-aware assignment are not implemented.

**Mock Payments & Synthetic Sandbox**

Production testing used synthetic evaluation actors (`POST /api/eval/actors`), synthetic moving rider coordinates, and mock webhooks (`whsec_aiopen_r2_test`), not real payment gateways or real customers.

**External Gemini Dependency & Fallback**

`retryOptions: { attempts: 1 }` prevents multi-turn backoff stalls; transient `429`/`5xx`/timeouts immediately serve deterministic grounded fallback (`source: "fallback"`).

**Scale Claim Boundary**

Throughput is validated up to the controlled 300-order / 2-minute production benchmark (`1` API + `1` worker replica), not sustained `50,000 orders/day` production traffic.

---

[Back to top](#-tomato-live) · [Architecture](ARCHITECTURE.md) · [AI Usage Log](docs/ai-usage-log.md)
