# Tomato Live — Food Delivery Backend

Competition-grade food delivery backend for **AccioJob India AI Open 2026 Round 2** (Track: Software Engineer — Backend).

## Problem Statement Summary

Build a reliable, concurrency-safe food delivery backend capable of handling high-throughput order creation, real-time rider tracking, queue-driven dispatch with zero double assignments or capacity violations, live SSE updates, signed payment webhooks, and AI-assisted support.

## Technology Stack

### Implemented (Phases 1–8.1)

- **Runtime**: Node.js `22.14.0` (NodeNext ESM, native `process.loadEnvFile()`)
- **Language**: TypeScript `5.9.3` (strict mode)
- **HTTP Framework**: Express.js `5.3.0` + OpenAPI 3.0.3 (`/docs`, `/openapi.json`)
- **Security**: Helmet, JSON body limits, route-scoped raw webhook parser (`POST /api/payments/webhook`), Pino log redaction, HS256 JWT (`jose`) + RBAC
- **Validation**: Zod `4.6.7`
- **Database**: PostgreSQL 16 (`postgres:16-alpine`) via Prisma `7.10.1` + `@prisma/adapter-pg` + `pg`
- **Cache / GEO / Queue / Pub/Sub**: Redis 7.4 (`redis:7.4-alpine`, AOF + `noeviction`) via `ioredis` `6.2.0` + BullMQ `6.9.0`
- **Real-Time Tracking**: Server-Sent Events (`GET /api/orders/:id/track`) with Redis Pub/Sub & Haversine/EWMA ETA
- **Logging**: Pino `10.4.0` structured JSON logging
- **Testing**: Vitest `5.1.2` + Supertest `7.3.2`
- **Code Quality**: ESLint 10 (`typescript-eslint`), Prettier

### Planned for Subsequent Phases

- **CI**: GitHub Actions

## Local Infrastructure Setup (Windows CMD)

1. Install dependencies (automatically runs `prisma generate` via `postinstall`):

```cmd
npm install
```

2. Create `.env` from `.env.example` and configure local credentials:

```cmd
copy .env.example .env
```

Default local host ports (chosen to avoid conflicts with `5432` and `6379`):

- **API**: `3001`
- **PostgreSQL**: `127.0.0.1:5433` (container `5432`)
- **Redis**: `127.0.0.1:6380` (container `6379`)

3. Start PostgreSQL and Redis via Docker Compose:

```cmd
docker compose config --quiet
docker compose up -d
docker compose ps
```

4. Validate and generate Prisma Client:

```cmd
npx prisma validate
npx prisma generate
```

## Available Commands (Windows CMD)

| Command                   | Description                                                        |
| ------------------------- | ------------------------------------------------------------------ |
| `npm run dev`             | Start API server in watch mode using `tsx`                         |
| `npm run build`           | Generate Prisma Client and compile `src/` to `dist/`               |
| `npm start`               | Run compiled API server (`node dist/server.js`)                    |
| `npm run worker`          | Run background worker entry point via `tsx`                        |
| `npm run prisma:validate` | Validate `prisma/schema.prisma`                                    |
| `npm run prisma:generate` | Generate Prisma Client into `src/generated/prisma`                 |
| `npm run typecheck`       | Type-check `src/`, `tests/`, and `prisma.config.ts`                |
| `npm run lint`            | Run ESLint across the repository                                   |
| `npm run format`          | Format files with Prettier                                         |
| `npm run format:check`    | Check formatting without modifying files                           |
| `npm test`                | Run unit and integration tests                                     |
| `npm run test:infra`      | Run PostgreSQL, Redis, and readiness integration tests             |
| `npm run test:db`         | Run database constraint and S6 recovery tests (`tomato_live_test`) |
| `npm run test:race`       | Run S1–S11 PostgreSQL concurrency race suite (`tomato_live_test`)  |
| `npm run benchmark:eval`  | Run 20-iteration evaluation actors benchmark (`tomato_live_test`)  |
| `npm run test:coverage`   | Run unit and integration tests with V8 coverage report             |

## Current Endpoints

| Method | Path                                     | Description                                                                                                 |
| ------ | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET`  | `/`                                      | Basic service metadata                                                                                      |
| `GET`  | `/health`                                | Liveness check (always `200` when the API process is alive)                                                 |
| `GET`  | `/ready`                                 | Readiness check (`200` when PostgreSQL and Redis are `up`, `503` when either is `down`)                     |
| `GET`  | `/docs`                                  | Swagger UI OpenAPI documentation                                                                            |
| `GET`  | `/openapi.json`                          | OpenAPI 3.0.3 specification JSON                                                                            |
| `POST` | `/api/auth/login`                        | Credentialed login (returns JWT + safe user info)                                                           |
| `GET`  | `/api/auth/me`                           | Authenticated principal identity (`Bearer` JWT required)                                                    |
| `POST` | `/api/eval/actors`                       | Bulk evaluation actor creation (enabled only when `ENABLE_EVAL_ACTORS=true`)                                |
| `GET`  | `/api/restaurants/:id/menu`              | Active restaurant menu discovery with server-side prices (`CUSTOMER`, owner, `ADMIN`)                       |
| `POST` | `/api/orders`                            | Idempotent order creation (`CUSTOMER`, `Idempotency-Key` required)                                          |
| `GET`  | `/api/orders/:id`                        | Retrieve order details (owner customer/restaurant, assigned rider, or `ADMIN`)                              |
| `POST` | `/api/orders/:id/status`                 | Role-guarded order state machine transition (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`)    |
| `POST` | `/api/payments/webhook`                  | Signed payment webhook (`X-Signature` HMAC-SHA256, durable `PaymentEvent` idempotency)                      |
| `POST` | `/api/riders/:id/location`               | High-frequency rider GPS ingestion into Redis GEO (`RIDER` self only)                                       |
| `GET`  | `/api/riders/:id/offers`                 | Discover active `PENDING` dispatch offers (`RIDER` self or `ADMIN`)                                         |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Atomic offer acceptance & capacity transfer (`RIDER` self only)                                             |
| `GET`  | `/api/orders/:id/track`                  | Real-time Server-Sent Events (SSE) order tracking & dynamic ETA (`CUSTOMER` owner or `ADMIN`)               |
| `POST` | `/api/support/ask`                       | Database-grounded AI order support with native Gemini tools & deterministic fallback (`CUSTOMER` / `ADMIN`) |
| `GET`  | `/api/admin/delays`                      | Bounded paginated active-order delay classifications (`ADMIN` only, no LLM calls)                           |

## Liveness vs. Readiness

- **`GET /health` (Liveness)** verifies the HTTP process is running and responsive. It does not depend on external databases, so temporary dependency outages do not falsely mark the process as crashed.
- **`GET /ready` (Readiness)** concurrently executes `SELECT 1` on PostgreSQL and `PING` on Redis with bounded `2000ms` timeouts, returning `200` only when both dependencies are reachable and `503` otherwise.

## Troubleshooting Port Conflicts

If `docker compose up -d` fails because `5433` or `6380` is already in use:

```cmd
netstat -ano | findstr :5433
netstat -ano | findstr :6380
```

Stop only the conflicting process you own or update `POSTGRES_PORT` / `REDIS_PORT` (and matching URLs) in `.env`. Never stop unrelated containers (such as `hostel-postgres` on `5432` or `hostel-redis` on `6379`).

## Implementation Progress

- **Phase 1 — Project Foundation**: **Implemented**
- **Phase 2A — Local Infrastructure Foundation**: **Implemented** (Docker Compose `postgres:16-alpine` & `redis:7.4-alpine`, Prisma 7 + `@prisma/adapter-pg`, `ioredis` singleton with bounded timeouts, `/ready` endpoint, graceful shutdown, unit/integration tests, and live outage/recovery verification).
- **Phase 2B.1 — Prisma Business Schema**: **Implemented** (11 models, 9 enums)
- **Phase 2B.2 — PostgreSQL Migrations, Constraints & Triggers**: **Implemented** (`20261221165639_init_business_schema`, `20261221165700_db_invariants`, 60 `CHECK` constraints, 4 triggers, 20 rollback-safe smoke tests; see [docs/database.md](docs/database.md))
- **Phase 2B.3 — Concurrency & Database Invariant Verification**: **Implemented** (isolated `tomato_live_test`, catalog & constraint suite, S1–S11 concurrency race suite, 15 invariant checks; see [docs/concurrency-testing.md](docs/concurrency-testing.md))
- **Phase 3 — Auth, RBAC, Evaluation Actors & OpenAPI**: **Implemented** (HS256 JWT via `jose`, `scrypt` password verification, `requireAuth`/`requireRoles`/`requireSelfOrAdmin`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/eval/actors`, Swagger UI `/docs`; see [docs/authentication.md](docs/authentication.md))
- **Phase 4 — Orders, State Machine, Pricing & Idempotency**: **Implemented** (`GET /api/restaurants/:id/menu`, `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, centralized paise/rupee money utility, PostgreSQL `ON CONFLICT` idempotency, `Order -> DispatchOffer -> Rider` row locking; see [docs/orders.md](docs/orders.md))
- **Phase 5 — Signed Payment Webhooks & Replay Protection**: **Implemented** (`POST /api/payments/webhook`, HMAC-SHA256 raw-body verification with `timingSafeEqual`, timestamp tolerance, durable `PaymentEvent` deduplication, `AMOUNT_MISMATCH` / `ALREADY_PAID` / `ORDER_CANCELLED` handling, `scripts/send-test-payment.ts`, order input compatibility adapter; see [docs/payments.md](docs/payments.md))

### Evaluation Deployment Checklist

- Set `ENABLE_EVAL_ACTORS=true` in the evaluation deployment environment.
- Configure `PAYMENT_WEBHOOK_SECRET` in the deployment environment using the competition-provided test credential (never commit secrets).
- **Phase 6 & 6.1 — Rider Locations, Redis GEO & Nearest Search**: **Implemented** (`POST /api/riders/:id/location`, atomic Lua ingestion & type/arg guards, `autoResendUnfulfilledCommands: false`, concurrency-safe `ensureRedisConnected`, Haversine distance recomputation from latest metadata, `revalidateCandidateForPickup`, explicit scan-limit reporting, L1–L6 concurrency tests, `verify:locations`, and `benchmark:locations`; see [docs/rider-locations.md](docs/rider-locations.md))
- **Phase 7A & 7A.1 — BullMQ Dispatch Infrastructure & Reconciliation**: **Implemented** (`bullmq@6.9.0`, dedicated producer/worker Redis connections, `tl-dispatch` queue, `DispatchPublisher`, `DispatchWorkerRunner`, `DispatchReconciler`, `src/worker.ts`, `verify:dispatch-infra`)
- **Phase 7B & 7B.1 — Asynchronous Dispatch Engine & Hardening**: **Implemented** (post-commit `READY` publication, `T1`/`T2`/`T3` PostgreSQL transactions under `Order -> DispatchOffer -> Rider` lock ordering, 5 km Redis GEO nearest-rider selection & fair `last_offered_at` rotation, `LOCATION_UNAVAILABLE` / `STALE_OR_CLAIMED` retry classification, coordinated worker/reconciler shutdown budgets `8s`/`3s`/`15s`, atomic `tl_apply_offer_capacity()` reservation, 30s offer expiration & reassignment, `dispatch_round`/`version` stale-worker guards, `test:dispatch` D1–D40 + Recovery C, `verify:dispatch` 21-assertion 30s E2E, and `benchmark:dispatch` S1–S4 with real reconciler; see [docs/dispatch.md](docs/dispatch.md))
- **Phase 7C & 7C.1 — Rider Offer Discovery & Atomic Acceptance**: **Implemented** (`GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept`, `Order -> DispatchOffer -> Rider` atomic acceptance under `clock_timestamp()` with `SET LOCAL lock_timeout = '2000ms'`, `503 DATABASE_CONTENTION` mapping for `55P03`/`57014`/`P2024`/confirmed `P2028`, `reserved -> active_load` capacity transfer, idempotent `ACCEPTED`/`COMPLETED` replays, PostgreSQL-backed Redis-independent acceptance, OpenAPI 3.0.3 specs, `test:offers` A1–A50 & RACE 1–10 with `pg_blocking_pids`, `verify:offers` 26-assertion full delivery & 30s expiration E2E, and `benchmark:offers`; see [docs/rider-offers.md](docs/rider-offers.md))
- **Phase 7D & 7D.1 — Real-Time Dispatch Simulator & Hardening**: **Implemented** (compiled `dist/server.js` + `dist/worker.js` simulator across Scenarios A–F with timestamped non-overwriting artifacts, PostgreSQL advisory lock, configurable `DATABASE_POOL_MAX`, 120s Scenario B boundary snapshots across two seeds, 300-order/200-slot saturation, 5-probe 60s offline verification, E1/E2/E3 exact `jobId` BullMQ crash recovery, 20x HTTP concurrency races, mandatory post-cleanup evaluation, live/historical `[offered_at, ended_at)` interval invariants, and negative-control unit tests; see [docs/simulation.md](docs/simulation.md))
- **Phase 8 & 8.1 — Real-Time Order Tracking (SSE), Hardening & Dynamic ETA**: **Implemented** (`GET /api/orders/:id/track`, SSE framing with `retry: 3000` & 15s `: ping` heartbeats, shared Redis Pub/Sub subscriber & backpressure-coalescing registry with critical-frame preservation, terminal `DELIVERED`/`CANCELLED` rider privacy, batched DB lookups, monotonic version/GPS guards, verified `req.user.expMs`, 60s offline detection vs `LOCATION_UNAVAILABLE`, Haversine + EWMA speed ETA engine with 5-sample jitter filtering, graceful stream shutdown, `test:tracking`, `verify:tracking` across 2 API processes + worker, and `benchmark:tracking` 10/50/100/300 sustained streams; see [docs/tracking.md](docs/tracking.md))
- **Phase 9A–9C.2 — AI Customer Support (Gemini + Grounded Tools + Live Verification)**: **Implemented** (`@google/genai@3.12.0` + `gemini-3.1-flash-lite`: Gemini interprets the question, selects authorized read-only tools and plans the response; backend validates the plan and renders customer-visible facts from authoritative order and tracking data; contextual PII sanitization, customer-friendly milestones & delay explanations, `POST /api/support/ask`, `GET /api/admin/delays`, `test:support`, `verify:ai-support` with `--scenarios` recovery mode; see [docs/ai-support.md](docs/ai-support.md))
- **Phase 10A & 10B — Production Packaging & Container Verification**: **Implemented** (multi-stage non-root `Dockerfile`, `.dockerignore`, cloud URL-only `env.ts` with production placeholder-secret guards, `0.0.0.0:$PORT` binding, isolated `compose.production-test.yaml`, `verify:prod-containers` 25-point E2E + worker/API/Redis restart & `SIGTERM` recovery; see [docs/deployment.md](docs/deployment.md))
- **M1–M7 — Auth, Orders, GEO, Dispatch, SSE, Webhooks, AI Support**: Planned
