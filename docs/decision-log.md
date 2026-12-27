# Technical Decision Log — Tomato Live

## Phase 1: Project Foundation

### 1. NodeNext ESM + Strict TypeScript

- **Decision**: Use `"type": "module"` in `package.json` with `"module": "NodeNext"` and `"moduleResolution": "NodeNext"` in `tsconfig.json`, plus `strict: true`, `noUncheckedIndexedAccess: true`, and `exactOptionalPropertyTypes: true`.
- **Reason**: Matches Node.js 22 native ESM execution and catches nullability/index edge cases at compile time.

### 2. Zod v4 for Environment Validation

- **Decision**: Use `zod@^4.6.7` and Node.js 22 native `process.loadEnvFile()`.
- **Reason**: Avoids the high-severity advisory reported on `zod@3.25.76` and loads `.env` natively while preserving `process.env` precedence.

### 3. Separate Express App Factory and Server Entry Point

- **Decision**: Separate `createApp()` in `src/app.ts` from `app.listen()` in `src/server.ts`.
- **Reason**: Enables deterministic Supertest integration tests without binding TCP ports or opening database/Redis connections during app construction.

### 4. Route-Specific Raw Body Preparation for Future Webhooks

- **Decision**: Mount `express.raw({ type: 'application/json', limit: '64kb' })` strictly on `POST /api/payments/webhook` before global `express.json({ limit: '100kb' })`.
- **Reason**: Signed payment webhook verification (Phase M6) requires exact unparsed bytes while avoiding raw `Buffer` retention on unrelated endpoints.

### 5. Pino Structured Logging with Explicit Redaction & Service Naming

- **Decision**: Support configurable `service` in `createLogger()` (`tomato-live-api` vs. `tomato-live-worker`) with `REDACTED_PATHS` censoring sensitive headers and fields.
- **Reason**: Ensures every log entry has a single `service` key and prevents credential leakage.

---

## Phase 2A: Local Infrastructure Foundation

### 6. PostgreSQL as Source of Truth

- **Decision**: Use PostgreSQL 16 (`postgres:16-alpine` on host port `5433`) via Prisma 7 + `@prisma/adapter-pg` (`pg.Pool`).
- **Reason**: Relational ACID transactions, row-level locking, and unique constraints are required in later phases to guarantee zero double assignments and zero rider capacity violations.

### 7. Redis 7.4 for Fast Geospatial Operations & Queues

- **Decision**: Use Redis 7.4 (`redis:7.4-alpine` on host port `6380`) with AOF persistence (`--appendonly yes`) and `--maxmemory-policy noeviction`.
- **Reason**: Redis GEO (`GEOADD`/`GEOSEARCH`) provides sub-millisecond nearby-rider lookups, and `noeviction` is required by BullMQ so queued jobs and locks are never silently evicted under memory pressure.

### 8. Connection Reuse & Bounded Timeouts

- **Decision**: Use lazy singletons (`getPrismaClient()`, `getRedisClient()`) with bounded pool/command timeouts (`2000ms`–`5000ms`), `maxRetriesPerRequest: 1`, and error listeners.
- **Reason**: Creating a new pool or Redis socket per HTTP request exhausts file descriptors and connections under load; bounded timeouts prevent dependency outages from hanging HTTP requests indefinitely.

### 9. Future Dedicated Redis Connections Strategy

- **Decision**: Keep a single application Redis connection for Phase 2A, while exposing `createRedisClient()` for future dedicated connections.
- **Reason**: In future phases, BullMQ workers require `maxRetriesPerRequest: null` (blocking commands), and Redis Pub/Sub subscribers enter subscriber mode and cannot run regular `GET`/`GEO` commands on the same socket.

### 10. Liveness (`/health`) vs. Readiness (`/ready`)

- **Decision**: Keep `GET /health` dependency-free (`200` when process is alive) and add `GET /ready` running concurrent bounded checks against PostgreSQL and Redis (`200` or `503`).
- **Reason**: Prevents orchestrators from killing and restarting a healthy API process during a transient database or Redis outage while still stopping traffic routing to unready instances.

### 11. Prisma 7 Configuration & TypeScript Compatibility Fixes

- **Encountered Issues & Fixes**:
  - `prisma@latest` resolved to `8.0.0-rc.45`; pinned `prisma@7.10.1`, `@prisma/client@7.10.1`, and `@prisma/adapter-pg@7.10.1` to align on stable v7.
  - `ioredis` `RedisOptions` conflicted with `exactOptionalPropertyTypes: true`; fixed by passing the options literal directly to `new Redis(url, { ... })`.
  - `npm audit` (full) flagged `effect <=3.22.0` (GHSA-7589-6fvf-x4pw) inside `@prisma/config@7.10.1` (dev-only CLI), while production dependencies (`npm audit --omit=dev`) had 0 vulnerabilities.
  - **Resolution**: Added a narrowly scoped `overrides` entry in `package.json` (`"@prisma/config": { "effect": "3.22.1" }`) because `7.10.1` is the latest stable Prisma 7 release and no official Prisma 7 patch updates `effect` yet.
  - **Removal Condition**: Remove this override once an official stable `prisma` / `@prisma/config` release ships with `effect >= 3.22.1`.

---

## Phase 2B.1: Prisma Business Schema

### 12. Combined Dispatch Offers and Assignments (`dispatch_offers`)

- **Decision**: Model both dispatch offers and active rider assignments in a single `dispatch_offers` table (`OfferStatus`: `PENDING`, `ACCEPTED`, `COMPLETED`, `EXPIRED`, `REJECTED`, `CANCELLED`), with no duplicate `rider_id` column on `orders`.
- **Reason**: Eliminates split-brain state between an offer table, an assignment table, and `orders.rider_id`.

### 13. Nullable Active Claim Marker (`holds_slot`)

- **Decision**: Use `holdsSlot Boolean?` (`TRUE` when `PENDING`/`ACCEPTED`, `NULL` for terminal offers) with `@@unique([orderId, holdsSlot])`.
- **Reason**: PostgreSQL treats `NULL` values as distinct in unique indexes, enforcing at most one active offer or assignment per order without requiring Prisma's `partialIndexes` preview feature.

### 14. Customer-Scoped Idempotency on `Order`

- **Decision**: Store `idempotencyKey` and `requestHash` directly on `orders` with `@@unique([customerId, idempotencyKey])`.
- **Reason**: Only `POST /api/orders` requires idempotent creation; placing the constraint on `orders` avoids an extra table and makes duplicate-key detection atomic with order insertion.

### 15. Database-Generated UUIDs & Integer Paise Money

- **Decision**: Generate UUID primary keys in PostgreSQL (`gen_random_uuid()`) and store all monetary amounts as `Int` paise (`totalPaise`, `pricePaise`, `unitPricePaise`, `paidAmountPaise`, `amountPaise`).
- **Reason**: `gen_random_uuid()` works identically for both Prisma and raw SQL inserts; integer paise avoids floating-point rounding and `Decimal` string serialization overhead.

### 16. PostgreSQL as Authoritative Business Database & Future Trigger Responsibilities

- **Decision**: Keep PostgreSQL (`TIMESTAMPTZ(3)`, native enums, composite role FKs `(id, role) -> users(id, role)`) as the source of truth for all business state.
- **Reason**: In Phase 2B.2 (custom SQL migration), PostgreSQL `CHECK` constraints and triggers enforce legal state transitions, `clock_timestamp()`-based offer expiry, immutable columns, and automatic maintenance of `riders.reserved` and `riders.active_load` counters.

---

## Phase 2B.2: PostgreSQL Migrations, Constraints & Triggers

### 17. Applied Ordered Migrations (`init_business_schema` -> `db_invariants`)

- **Decision**: Split database setup into Prisma-generated `20261221165639_init_business_schema` followed by custom `20261221165700_db_invariants`.
- **Reason**: Keeps Prisma-managed schema objects separate from PostgreSQL `CHECK` constraints and PL/pgSQL triggers so `prisma migrate status` and `migrate dev` remain clean without drift.

### 18. Strengthened Payment Consistency & Initial Order INSERT Guard

- **Decision**: Replaced `orders_payment_fields` + `orders_paid_amount_range` with `orders_payment_consistency` requiring `paid_amount_paise = total_paise` when `SUCCEEDED` and `NULL`s when `PENDING`, plus `tl_guard_order` `BEFORE INSERT` validation and immutable historical lifecycle timestamps.
- **Reason**: Prevents partial/mismatched payment records, blocks direct insertion of `READY` or pre-progressed orders, and prevents rewriting historical timestamps outside valid state transitions.

### 19. Database Wall-Clock Time (`clock_timestamp()`) & Explicit App Locking

- **Decision**: Use `clock_timestamp()` in `tl_guard_dispatch_offer` and `tl_guard_order`, while requiring future application transactions to lock `Order -> PaymentEvent -> DispatchOffer -> Rider` before evaluating expiry.
- **Reason**: `now()` is frozen at transaction start and can allow an accept that waited on a lock past 30s; `clock_timestamp()` reflects real wall-clock time when the update executes.

### 20. Trigger-Maintained Capacity Counters Risk Note

- **Decision**: `riders.reserved` and `riders.active_load` are maintained exclusively by `tl_apply_offer_capacity` (`ROW_COUNT = 1` check, `TL900` on missing row).
- **Reason**: Manual counter updates in application SQL would cause counter drift; application services must never write `reserved` or `active_load` directly.

---

## Phase 2B.3: Database Concurrency & Invariant Verification

### 21. Isolated `tomato_live_test` Database with Fail-Closed Target Guard

- **Decision**: Require `TEST_DATABASE_URL` pointing explicitly to `tomato_live_test` and verify `current_database() === 'tomato_live_test'` before any `TRUNCATE` or test execution.
- **Reason**: Prevents accidental truncation of `tomato_live` and ensures migrations are replayed via `prisma migrate deploy` onto a clean database.

### 22. Dedicated `test:db` and `test:race` Scripts

- **Decision**: Keep `npm test` for fast unit/integration tests, `npm run test:db` for constraints and S6 stale-worker recovery, and `npm run test:race` for the S1–S11 multi-connection race suite (`fileParallelism: false`).
- **Reason**: Avoids redundant execution of expensive multi-iteration race tests during routine test runs and prevents cross-file `TRUNCATE` interference.

---

## Phase 3: JWT Authentication, RBAC, Evaluation Actors & OpenAPI

### 23. `jose` HS256 JWT + Authoritative DB Role Check

- **Decision**: Use `jose` (`HS256`, `iss`, `aud`, `jti`, 12h default expiry) and verify user existence + role consistency in PostgreSQL inside `requireAuth`.
- **Reason**: `jose` is standards-compliant and NodeNext ESM native; checking `users` in PostgreSQL ensures deleted or role-mismatched tokens fail closed (`401`).

### 24. Native Node.js `scrypt` for Credentialed Accounts

- **Decision**: Use Node.js built-in `scrypt` with 16-byte random salts and `timingSafeEqual` in `password.service.ts`.
- **Reason**: Avoids native C++ addon build issues on Windows while providing memory-hard password hashing for demo/admin accounts.

### 25. Atomic `createMany` Bulk Insert + Post-Commit JWT Signing

- **Decision**: Insert `users` and role profiles (`riders`, `restaurants`, `customers`) via `createMany` inside a single `prisma.$transaction`, then sign JWTs in parallel after commit.
- **Reason**: Avoids N+1 queries and avoids holding database locks during token signing (`100/10/300` evaluation request completes in ~251 ms).

### 26. Zod v4 `z.toJSONSchema()` + Route-Scoped Swagger UI CSP

- **Decision**: Generate OpenAPI 3.0.3 schemas directly from Zod v4 schemas and relax Helmet CSP only on `/docs`.
- **Reason**: Keeps validation and API documentation in sync without third-party Zod v3 adapters or weakening global security headers.

### 27. Phase 3.1 Review Hardening (Pre-Tx JWT Signing, Menu Seeding, 2D Geo, Raw Webhook Body)

- **Decision**: Sign evaluation JWTs in memory _before_ opening `prisma.$transaction`, seed 3 `MenuItem` rows per restaurant atomically, use 2D disk sampling (`r = R * sqrt(u1)`) with Restaurant #1 at `near`, capture raw webhook bytes on `POST /api/payments/webhook` regardless of `Content-Type`, and fail closed on `TEST_DATABASE_URL`.
- **Reason**: Prevents holding DB transactions open during JWT signing, prepares Phase 4 menu discovery, avoids 41-point coordinate periodicity, ensures signature verification works even if `Content-Type` is omitted, and eliminates any risk of tests falling back to `tomato_live`.

### 28. Phase 3.2 OpenAPI Input Semantics & Benchmark DB Isolation

- **Decision**: Generate OpenAPI request schemas using `z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })` while keeping output semantics for responses, and route `scripts/benchmark-eval-actors.ts` through the shared `getVerifiedTestDatabaseUrl()`, `openTestClient()`, `verifyPrismaAndPgUseSameTestDb()`, and `truncateTestTables()` helpers.
- **Reason**: Ensures OpenAPI accurately reflects optional defaulted fields (`rider_capacity`) and harmless metadata stripping, and enforces identical host/port/database/env-override fail-closed guarantees across both tests and benchmarks.

### 29. Narrow `prisma` -> `mysql2@3.25.0` Override (`GHSA-f763-mv98-7rv9`)

- **Decision**: Add a narrowly scoped npm override `"prisma": { "mysql2": "3.25.0" }` in `package.json`, preserving `"@prisma/config": { "effect": "3.22.1" }`.
- **Reason**: `prisma@7.10.1` pins `mysql2@"3.24.4"` (and `@prisma/client@7.10.1` declares `peerOptional prisma@"*"`), causing `GHSA-f763-mv98-7rv9` to appear in both `npm audit` and `npm audit --omit=dev`. Even though Tomato Live uses PostgreSQL via `@prisma/adapter-pg` rather than MySQL, overriding `mysql2` to `3.25.0` resolves the advisory without downgrading Prisma to 6.x.
- **Removal Condition**: Remove this override once a stable Prisma 7.x release updates its `mysql2` dependency to `>=3.25.0`.

### 30. Phase 4 Order Pricing, Idempotency & Locking Boundaries

- **Decision**: Store integer paise in PostgreSQL while exposing numeric rupees (`paise / 100`) at the HTTP boundary via `src/shared/money/money.ts`; enforce `Idempotency-Key` via a fast-path replay check (for replays after menu changes/deactivation) backed by atomic `INSERT ... ON CONFLICT (customer_id, idempotency_key) DO NOTHING` + `SELECT`; lock `Order -> DispatchOffer -> Rider` in `POST /api/orders/:id/status` and let triggers maintain capacity counters.
- **Reason**: Eliminates floating-point rounding bugs in totals, preserves original snapshots on replay even after menu updates, prevents race-condition duplicates under concurrent HTTP requests, and enforces deadlock-free row locking aligned with PostgreSQL triggers.

### 31. Phase 4.1 Hardening (Client-Only Fingerprint, Exact Decimal Parsing, `FOR SHARE` Menu Read, Auth-First Disclosure)

- **Decision**: Hash omitted `delivery_location` as `null` (decoupled from mutable `customers.home_lat/home_lng`), normalize UUIDs to lowercase while keeping `Idempotency-Key` case-sensitive, unwrap Prisma 7 `Pxxxx` codes to inspect `meta.driverAdapterError.cause.originalCode`, parse rupees via exact decimal strings, authorize order ownership before checking target `PLACED`, and lock `menu_items` `FOR SHARE` inside `createOrderIdempotent`.
- **Reason**: Prevents customer address updates from breaking idempotent replays, prevents case-sensitive UUID lookup/aggregation bugs, ensures real PostgreSQL trigger/constraint SQLSTATEs map to accurate HTTP errors, eliminates sub-paise epsilon rounding, prevents status disclosure to unauthorized callers, and guarantees consistent menu snapshots.

### 32. Phase 5 Signed Payment Webhooks, Replay Policy & Non-Aborting Audit Rows

- **Decision**: Verify `X-Signature` (`t=<unix>,v1=<hex>`) against exact raw request bytes (`express.raw({ inflate: false, limit: '64kb' })`) before JSON parsing; return `409 DUPLICATE_PAYMENT_EVENT` / `409 PAYMENT_EVENT_CONFLICT` / `409 AMOUNT_MISMATCH` / `409 ALREADY_PAID` via typed transaction results returned after `COMMIT` rather than throwing inside PostgreSQL transactions.
- **Reason**: Keeps duplicate/replay rejection explicit per competition brief while ensuring `AMOUNT_MISMATCH`, `ALREADY_PAID`, and `UNKNOWN_ORDER` `payment_events` audit rows are durably committed instead of rolled back by an aborted transaction.

### 33. Phase 5.1 Order Compatibility Adapter, Dispatch SQLSTATE Mapping & Payment String Amounts

- **Decision**: Add `src/modules/orders/order-input.ts` supporting canonical fields, camelCase/alias inputs, and case-insensitive restaurant-scoped item `name` resolution while keeping database `price_paise` authoritative; preserve canonical `{ menu_item_id, quantity }` hash encoding for ID-only items; map `TL001`, `TL002` (message-aware), `TL003`, `riders_capacity_not_exceeded`, and `dispatch_offers_one_active_claim_per_order` in `pg-errors.ts`; support strictly parsed decimal amount strings and untrimmed opaque `id` on `POST /api/payments/webhook`.
- **Reason**: Supports evaluator callers that lack menu item IDs without weakening server-side pricing or idempotency, prepares precise dispatch error mapping for Phase 6, and handles string-encoded payment amounts safely without `z.coerce.number()`.

### 34. Phase 6 Rider Location Ingestion, Redis `TIME` & Progressive Candidate Search

- **Decision**: Use atomic Redis Lua (`UPDATE_LOCATION_LUA` & `CLEANUP_STALE_RIDERS_LUA`) keyed with `{riders}` hash tags, Redis `TIME` as the shared freshness clock, `enableOfflineQueue: false` on the API Redis client, progressive `GEOSEARCH` expansion (without `COUNT ANY`), and batch PostgreSQL `riders` capacity lookup.
- **Reason**: Guarantees 1-RTT atomic GEO + freshness + hash updates without clock skew across API instances, prevents replaying stale queued pings after Redis outages, avoids false no-rider results when the nearest 20 riders are offline or full, and keeps PostgreSQL as the authoritative capacity source without writing every 5s GPS ping to SQL.

### 35. Phase 6.1 Rider Location Hardening (Cold-Start, Haversine Consistency, Scan Truncation & Lua Safety)

- **Decision**: Serialize concurrent lazy Redis initialization via a `WeakMap` in `ensureRedisConnected()`, set `autoResendUnfulfilledCommands: false` on `getLocationRedisClient()`, recompute Haversine distances from latest `getLatestLocationsBatch()` coordinates in `RiderSearchService` (plus `revalidateCandidateForPickup()` for Phase 7), propagate pipeline/reply errors as `503 LOCATION_SERVICE_UNAVAILABLE`, distinguish `radiusExhausted` from `searchTruncated` (`503 RIDER_SEARCH_SCAN_LIMIT_REACHED` when 0 candidates are found due to `RIDER_SEARCH_MAX_SCAN_COUNT`), validate Lua args/key `TYPE`s upfront, and remove dynamic key deletion from `CLEANUP_STALE_RIDERS_LUA` (relying on `EXPIRE` for `location:<id>` hashes).
- **Reason**: Prevents cold-start `connecting` races and post-reconnect replay of unfulfilled GPS writes, eliminates stale `GEOSEARCH` distance mismatches when riders move between reads, avoids masking Redis outages or scan truncation as 0 available riders, and keeps Redis Lua scripts cluster-safe and race-free.

### 36. Phase 7A Option D Dispatch Queue, Dedicated Connections & Read-Only Reconciler

- **Decision**: Install `bullmq@6.9.0` with a single queue (`tl-dispatch`), single job (`dispatch-order`), `deduplication: { id: "order-<orderId>" }`, BullMQ-generated sequential job IDs, separate fail-fast producer connections (`maxRetriesPerRequest: 1`, `enableOfflineQueue: false`) and blocking worker connections (`maxRetriesPerRequest: null`), and a non-overlapping 1s PostgreSQL `DispatchReconciler` without any outbox table or separate expiration queue. Keep business dispatch disabled in `src/worker.ts` until Phase 7B.
- **Reason**: Avoids dual-write outbox complexity and permanent `jobId` lockouts after retention, satisfies BullMQ blocking connection requirements without weakening API/location fail-fast behavior, and ensures PostgreSQL `next_dispatch_at` and `expires_at` remain the durable source of truth.

### 37. Phase 7A.1 Infrastructure Hardening (DB Health, Lifecycle Races, Connection Ownership & Reconciler Outcomes)

- **Decision**: Assert `checkDatabaseHealth() === 'up'` (`DATABASE_UNAVAILABLE` otherwise), serialize `start()`/`stop()` with `stopRequested` checks in both `DispatchWorkerInfrastructure` and `DispatchWorkerRunner` (`startupTimeoutMs=10000`), use `process.exitCode` + unref'd 10s emergency shutdown timer in `src/worker.ts`, track `ownsConnection` separately from `ownsQueue` in `DispatchPublisher`, add `outcome` (`ok | scan_failed | publish_degraded | skipped_overlap`) + `skippedCount` + priority ordering (`expired -> due -> orphan`) to `DispatchReconciler`, and verify `queue.opts.prefix` + `queue.name` in `obliterateIsolatedBullMqQueue()`.
- **Reason**: Prevents silent startup with a down database, eliminates startup/shutdown deadlocks or resource resurrection, prevents closing borrowed Redis connections, surfaces database/publisher outages accurately without starving valid orders, and prevents accidental queue obliteration on mismatched namespaces.

### 38. Phase 7B Asynchronous Dispatch Engine (T1/T2/T3, Rotation & Stale-Worker Guards)

- **Decision**: Split dispatch execution into three short PostgreSQL transactions (`T1 prepareOrderForDispatch`, `T2 reserveOfferForCandidate`, `T3 scheduleDispatchRetry`) separated by lock-free Redis GEO selection (`RiderSearchService`) and `revalidateCandidateForPickup()`; guard `T2` and `T3` with both `dispatch_round` and `orders.version`; rotate through attempted riders (`EXPIRED`/`REJECTED`) while avoiding immediate repeat of `lastAttemptedRiderId` (with single-rider fallback); publish `READY` jobs post-commit via `OrderService` using `getSharedDispatchPublisher()`.
- **Reason**: Eliminates holding PostgreSQL locks during Redis calls, catches both cross-round and same-round stale workers, prevents single-rider starvation or tight loops, and lets PostgreSQL triggers (`tl_guard_dispatch_offer`, `tl_apply_offer_capacity`, `dispatch_offers_one_active_claim_per_order`) remain the final authority on capacity and assignment uniqueness.

### 39. Phase 7B.1 Fair Rotation, Failure Classification, Shutdown Budgets & Reconciler Benchmark

- **Decision**: Rank attempted riders by `MAX(offered_at) ASC` (oldest offer first) across a bounded pool (`min(200, max(candidateLimit, attemptedRiders.length + candidateLimit))`) when all nearby eligible riders have been attempted; classify fallback `LOCATION_SERVICE_UNAVAILABLE` as `LOCATION_UNAVAILABLE` and return `STALE_OR_CLAIMED` whenever T3 sees a stale/claimed order; enforce coordinated shutdown budgets (`8000 ms` worker close, `3000 ms` reconciler stop, `15000 ms` process emergency timer, `5000 ms` startup-failure cleanup timer); run a real 1s `DispatchReconciler` with authoritative PostgreSQL `MIN(offered_at) - ready_at` latencies in `scripts/benchmark-dispatch.ts`.
- **Reason**: Prevents 3+ rider starvation (`A -> B -> C -> A -> B -> A -> B`), prevents masking Redis outages as `RIDER_CONTENTION` or stale orders as `RETRY_SCHEDULED`, ensures bounded non-hanging worker exits with accurate non-zero exit codes on cleanup failures, and fixes the Phase 7B 98/100 benchmark artifact caused by omitting `DispatchReconciler`.

### 40. Phase 7C Rider Offer Discovery & Atomic Acceptance (Clock Authority, Idempotency & Redis Independence)

- **Decision**: Implement `GET /api/riders/:id/offers` and `POST /api/riders/:id/offers/:offerId/accept` directly against PostgreSQL using `clock_timestamp()` after `Order -> DispatchOffer -> Rider` row locks, returning `404 OFFER_NOT_FOUND` for another rider's offer without disclosing order details, returning `200 OK` idempotently on `ACCEPTED`/`COMPLETED` replays regardless of elapsed `expires_at`, and relying on `tl_apply_offer_capacity()` for `reserved -> active_load` transfer with zero Redis dependencies.
- **Reason**: Eliminates TOCTOU expiration races, preserves strict ownership privacy, allows riders at full reserved capacity (`capacity=2, reserved=2`) to accept all assigned offers, and adheres to Offline Policy A so transient Redis or GPS drops never block acceptance of valid existing offers.

### 41. Phase 7C.1 Database Timeout Mapping & Bounded Acceptance Contention Policy

- **Decision**: Map PostgreSQL `55P03` (lock timeout), `57014` (`statement timeout` / `lock timeout`), Prisma `P2024` (pool timeout), and confirmed `P2028` transaction/acquisition timeouts to HTTP `503 DATABASE_CONTENTION` (while leaving non-timeout `P2028` errors unmasked as `500`), set `SET LOCAL lock_timeout = '2000ms'` inside `acceptOfferForRider`, and restrict acceptance retries to `40P01` and `40001` (excluding `55P03`).
- **Reason**: Prevents lock-wait amplification (`3 * 2000ms`), surfaces temporary database contention cleanly as `503` while preserving `409 OFFER_EXPIRED` for genuine deadline expirations, and ensures both `GET /offers` and `POST /accept` handle transient DB timeouts consistently.

## Phase 7D — PostgreSQL Pool Sizing Under Burst Load & Real-Time Simulator

- **PostgreSQL Pool Sizing (`src/config/env.ts`, `src/infrastructure/database/prisma.ts`)**: Added validated `DATABASE_POOL_MAX` (`1–50`, default `10`) replacing hardcoded pool sizes. Simulator children initially ran at `DATABASE_POOL_MAX=20` and hit 6 unexpected HTTP `5xx` responses in Scenario C with 100 riders and 200 slots (`296/300`); raising simulator child pools to `DATABASE_POOL_MAX=25` (`3 * 25 + 2 = 77` max connections vs PostgreSQL 16 `max_connections = 100`, reserving `23` headroom) still experienced a recorded failure (`216/300` delivered, `92` unexpected HTTP `5xx`) before later runs passed (`300/300`, `0` `5xx`), so `DATABASE_POOL_MAX=25` alone is not claimed as a conclusive root-cause fix.
- **Reason**: Preserves all business invariants, lock timeouts (`2000ms`), and `503` contention mapping while keeping default production pools conservative (`10`) and allowing environment-tuned scaling.

## 2026-12-27 — Phase 17C Conditional Gate on Unassigned Rider ETA

- **Decision**: Retained the existing Stage A unassigned ETA calculation (`calculateDynamicEta` in `src/modules/tracking/eta.service.ts`) rather than modifying `tracking.repository.ts` to query `DISPATCH_WAITING` / `PENDING` offer history on every SSE tracking batch.
- **Reason**: Providing identical `NO_ELIGIBLE_RIDER` evidence to both SSE tracking and AI support would require invasive changes to `AuthoritativeTrackingOrder` and extra `order_events` lookups across `getOrdersForTrackingBatch`, violating the Phase 17C conditional gate.

## Phase 8 — SSE Real-Time Tracking, Shared Redis Pub/Sub & EWMA ETA

- **Shared Subscriber & Registry (`src/modules/tracking/*`)**: Each API process uses 1 shared `TrackingSubscriber` connection (reference-counted channels) and 1 shared `TrackingRegistry` timer sweep instead of per-client Redis or PostgreSQL polling loops.
- **Snapshot Recovery & Local EWMA Speed**: Every SSE connect/reconnect emits an authoritative PostgreSQL + Redis `snapshot`. EWMA speed state (`EtaSpeedTracker`) is bounded process-locally for active tracked riders (zero extra PG/Redis queries per GPS ping; falls back to `ETA_DEFAULT_SPEED_KMH` on restart or cross-instance reconnect).
- **Reason**: Prevents connection exhaustion under 300+ concurrent SSE streams, guarantees `PENDING` offer privacy, avoids false offline states during Redis outages, and ensures clean shutdown without hanging HTTP servers.

## 2026-12-24 — Phase 8.1 Tracking Privacy, Ordering, Batching, and Backpressure Hardening

- **Decision**: Enforce terminal rider privacy (`rider: null` and zero Redis reads for `DELIVERED`/`CANCELLED`), use verified `req.user.expMs` instead of manual base64url JWT parsing, batch DB order lookups per unique order (`getOrdersForTrackingBatch`), enforce monotonic `lastAppliedVersion` and `lastRiderLocationMs`, buffer up to 4 critical SSE frames under backpressure, filter stationary ~25m GPS oscillation with a 5-sample straightness/displacement window, and gate `verify:tracking` / `benchmark:tracking` on post-cleanup strict evaluators (`evaluateBenchmarkResult`) with negative-control unit tests.
- **Reason**: Eliminates post-delivery rider coordinate leakage, removes O(subscribers) redundant DB queries per GPS ping, prevents stale event/GPS regressions and dropped terminal frames, and ensures benchmark reports fail closed on any missing/duplicate/incorrect delivery or cleanup error.

## 2026-12-24 — Phase 8.2 Bounded Terminal Backpressure, Emission-Time JWT Expiry & Offline Sweep Ordering

- **Decision**: Added `TrackingRegistry.closeAfterFlush` (bounded by `slowConsumerTimeoutMs`, releasing Redis subscriptions immediately while flushing queued terminal frames on `drain`), enforced verified `jwtExpMs` checks before initial snapshot, before protected emission, and before draining queued frames, routed offline sweep updates through `applyOrderSnapshotToClient` with GPS timestamp monotonicity, and isolated per-rider benchmark coordinates (`computeRiderSequenceCoords`).
- **Reason**: Prevents `closeClient()` from clearing queued terminal `DELIVERED`/`CANCELLED` frames during backpressure, blocks protected data emission immediately upon JWT expiration without waiting for the 5s sweep, prevents delayed/offline snapshots from regressing newer live GPS or overwriting terminal states, and proves zero cross-rider coordinate leakage under 300-stream fan-out.

## 2026-12-24 — Phase 9A & 9B Database-Grounded AI Customer Support (`POST /api/support/ask`)

- **Decision**: Integrated `@google/genai@3.12.0` (`gemini-3.1-flash-lite`) with 5 zero-argument server-bound read-only tools, 12000ms bounded provider timeout, full `Content`/`thoughtSignature` preservation, post-LLM `order.version` freshness re-check, deterministic `DelayReason` classification (`support-delay.service.ts`), deterministic DB-grounded fallback (`support-fallback.ts`), and fail-closed Redis per-user rate limiting.
- **Reason**: Guarantees zero cross-order data leakage, zero database locks held during LLM calls, zero hallucinated statuses/ETAs/refunds, and uninterrupted customer support during Gemini outages or free-tier quota limits.

## 2026-12-24 — Phase 9B.1 Structured Plan Grounding, AbortSignal Cancellation, Shared ETA & Admin Delays

- **Decision**: Replaced regex-only LLM output validation with a 2-to-3-turn native tool + structured JSON plan (`llmStructuredPlanSchema`) and server-controlled factual rendering; added `AbortController` `abortSignal` cancellation; switched to `buildSupportOrderFingerprint` (covering offer acceptance without order version bumps); removed non-existent dispatch event checks in `classifyOrderDelay` (using real offer timestamps & `dispatchRound`/`nextDispatchAt`); shared `sharedEtaSpeedTracker` with `TrackingService`; moved rate limiting to atomic Redis Lua; and added `GET /api/admin/delays` (`ADMIN` only).
- **Reason**: Eliminates false-acceptance of multilingual hallucinations, cancels timed-out provider calls cleanly, catches mid-flight rider assignments, aligns delay classification with real persisted dispatch tables, and provides operational delay visibility without LLM calls.

## Phase 9B.2 & 9C — Renderer Completeness, Offer Deadline Check, Batched Admin Delays & Live E2E

- **Decision**: Render explicit customer-safe responses for all `factual_sections` (`TIMELINE`, `DELAY`=`NONE`, non-cancelled `REFUND`, terminal `ETA`/`RIDER`), check `latestPendingOffer.expiresAt <= nowMs` and `PICKED_UP` `NEVER_RECEIVED` GPS as `RIDER_GPS_STALE`, batch `getAdminDelays` Redis lookups via `getLatestLocationsBatch`, and verify live `@google/genai` (`gemini-3.1-flash-lite`) Turn 2 (`AUTO` + `tools` + `responseSchema`) compatibility via `scripts/verify-ai-support.ts`.
- **Reason**: Prevents empty LLM-sourced responses, catches expired pending offers before worker cleanup, avoids N+1 Redis calls on `/api/admin/delays`, and proves live Gemini function calling + grounding end-to-end against compiled processes.

## Phase 9C.1 — Contextual Sanitization, Customer Milestones, Intent Completeness & Strict Verifier

- **Decision**: Replaced the bare address-word regex with contextual address/PIN patterns, deduplicated terminal `DELIVERED`/`CANCELLED` responses, mapped internal `order_events` to customer-friendly milestones, hid raw `delay.evidence` and infra terms from customers, enforced server-intent section completeness with real tool execution, added verification-only Gemini attempt/token instrumentation (`retryOptions: { attempts: 1 }`), and gated live verification via `evaluateAiSupportVerification`.
- **Reason**: Preserves normal customer questions (`pin point`, `stuck on the road`), eliminates repetitive/internal customer text, prevents irrelevant model plans from qualifying as grounded, and enforces honest live-provider budget and failure reporting.

## Phase 9C.2 — Targeted Live Verification Recovery & Error Classification

- **Decision**: Separated `PROVIDER_TIMEOUT` from `PROVIDER_QUOTA_EXHAUSTED` / `PROVIDER_RATE_LIMITED` in `classifyProviderError`, removed expected-facts fallback substitution in `verify-ai-support.ts`, added independent PostgreSQL `db_facts` verification and `accounting_valid` checks, and added opt-in `--scenarios AI4,AI5,AI6` targeted recovery mode with `evaluateRecoveryVerification`.
- **Reason**: Prevents timeouts from falsely halting independent scenarios as quota exhaustion, ensures missing/malformed HTTP `facts` cannot pass via expected defaults, and allows targeted recovery runs without weakening the original 6-scenario gate or overwriting historical artifacts.

## Phase 10B — Production Packaging, Cloud Env Compatibility & Container Verification

- **Decision**: Made Compose-only `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, and `REDIS_PASSWORD` optional in `env.ts`, added production placeholder-secret rejection, moved `prisma` to `dependencies` so `prisma.config.ts` and `prisma migrate deploy` run offline in `npm ci --omit=dev` containers, and added a multi-stage non-root `Dockerfile` + `compose.production-test.yaml` + `scripts/verify-production-containers.ts`.
- **Reason**: Managed Railway PostgreSQL/Redis inject `DATABASE_URL` and `REDIS_URL` without separate `POSTGRES_*` / `REDIS_PASSWORD` vars, and `prisma.config.ts` imports `prisma/config` at migration time without network downloads.
