# Tomato Live — Asynchronous Dispatch Engine (Phase 7A–7B)

## 1. Selected Architecture (Option D)

Tomato Live implements **Option D** for asynchronous dispatch:

- **PostgreSQL 16** owns all durable state, scheduling (`orders.next_dispatch_at`, `orders.dispatch_round`, `orders.version`), offer deadlines (`dispatch_offers.expires_at`), active-claim uniqueness (`dispatch_offers_one_active_claim_per_order`), and rider capacity counters (`riders.reserved`, `riders.active_load` maintained exclusively by `tl_apply_offer_capacity()`).
- **Redis 7.4 + BullMQ (`bullmq@6.9.0`)** distributes asynchronous dispatch jobs on a single queue (`tl-dispatch`) with one job type (`dispatch-order`, payload `{ orderId, source }`, deduplication ID `order-<orderId>`).
- **No transactional outbox table**, **no separate expiration queue**, and **no BullMQ delayed expiry jobs**.

```mermaid
sequenceDiagram
  participant R as Restaurant (HTTP)
  participant API as API Process
  participant PG as PostgreSQL 16
  participant Q as Redis / BullMQ (tl-dispatch)
  participant W as Worker Process
  participant GEO as Redis GEO

  R->>API: POST /api/orders/:id/status (READY)
  API->>PG: COMMIT READY (ready_at, next_dispatch_at, dispatch_round=0)
  API->>Q: best-effort queue.add(order-<id>)
  API-->>R: 200 OK (never waits for rider search)
  Q->>W: deliver dispatch-order job
  W->>PG: T1 (Order FOR UPDATE -> check/expire claim -> commit)
  W->>GEO: RiderSearchService (5km, <60s online, exclude attempted)
  W->>PG: T2 (Order -> Claim -> Rider FOR UPDATE -> INSERT offer -> OFFER_CREATED)
```

## 2. Three-Transaction Dispatch Protocol (T1 / Search / T2 / T3)

All PostgreSQL locks follow the global lock order **Order -> DispatchOffer -> Rider** and never hold database locks while calling Redis.

1. **Transaction T1 (`prepareOrderForDispatch`)**:
   - Locks `orders FOR UPDATE`. Exits cleanly on `NOT_FOUND`, non-`READY`, `ACCEPTED` assignment, unexpired `PENDING` offer, or future `next_dispatch_at`.
   - If a `PENDING` offer has `expires_at <= clock_timestamp()`, locks `riders FOR UPDATE`, updates `dispatch_offers.status = 'EXPIRED'` (trigger releases `reserved` and clears `holds_slot`), increments `orders.dispatch_round`, sets `next_dispatch_at = clock_timestamp()`, and records `OFFER_EXPIRED`.
   - Recovers orphan `READY` orders (`next_dispatch_at IS NULL` with no active claim).
   - Loads previously attempted riders (`EXPIRED` / `REJECTED` history with `MAX(offered_at) AS last_offered_at`) and commits before touching Redis.
2. **Candidate Selection (`RiderSearchService` + Fair Rotation Policy)**:
   - Searches around **restaurant pickup coordinates** (`pickup_lat`, `pickup_lng`) within `5 km`, excluding riders silent for `>= 60s` or at capacity (`reserved + active_load >= capacity`).
   - First prefers nearest eligible unattempted riders across progressive `GEOSEARCH` expansion (`findNearestEligibleRidersWithMeta`).
   - When all nearby eligible riders have already been attempted, performs a bounded search (`min(200, max(candidateLimit, attemptedRiders.length + candidateLimit))`) so riders outside the first page are not permanently excluded, and sorts by oldest `last_offered_at` first (breaking ties by avoiding immediate repeat of `lastAttemptedRiderId`, then distance, then rider ID) — yielding fair `A -> B -> C -> A -> B -> C` round-robin rotation.
   - For a single-rider pool, falls back to allowing that rider without permanent starvation.
   - Revalidates fallback candidates via `revalidateCandidateForPickup()` before T2; any `LOCATION_SERVICE_UNAVAILABLE` during initial search or fallback revalidation schedules `LOCATION_UNAVAILABLE` retry (`5000 ms` + jitter), and returns `STALE_OR_CLAIMED` if T3 sees a cancelled/claimed/version-bumped order.
3. **Transaction T2 (`reserveOfferForCandidate`)**:
   - Locks `orders FOR UPDATE`, verifies `READY`, `dispatch_round === expectedDispatchRound`, and `version === expectedVersion` (preventing cross-round and same-round stale overwrites).
   - Locks active claim check (`holds_slot IS TRUE`) and single candidate `riders FOR UPDATE`.
   - If rider is full, returns `RIDER_FULL` so the orchestrator tries the next candidate.
   - Inserts `PENDING` `dispatch_offers` (`ttl_ms = DISPATCH_OFFER_TTL_MS = 30000`), clears `orders.next_dispatch_at = NULL`, and writes `OFFER_CREATED`.
4. **Transaction T3 (`scheduleDispatchRetry`)**:
   - Guarded by `READY`, `expectedDispatchRound`, `expectedVersion`, and absence of active claim.
   - Persists jittered `next_dispatch_at`: `2000 ms` (`NO_ELIGIBLE_RIDER`), `500 ms` (`RIDER_CONTENTION`), `5000 ms` (`LOCATION_UNAVAILABLE`). Does not emit repetitive `OrderEvent` rows.
   - Transient SQLSTATEs (`40P01`, `40001`, `55P03`) retry up to 3 attempts with jittered backoff (`15..50 ms`).

```mermaid
flowchart TD
  E["PENDING offer expires_at <= clock_timestamp()"] --> T1["T1: Expire offer -> release reserved -> dispatch_round + 1 -> OFFER_EXPIRED"]
  T1 --> S["Redis GEO search (exclude attempted riders)"]
  S -->|eligible found| T2["T2: INSERT new PENDING offer -> reserved + 1 -> OFFER_CREATED"]
  S -->|all attempted| ROT["Rotate excluding lastAttemptedRiderId (fallback if single rider)"]
  ROT --> T2
  S -->|none online| T3["T3: Schedule next_dispatch_at + 2000ms"]
```

## 3. Acceptance & Location Staleness Policy (Phase 7C Handoff)

- Riders **must** be online (`< 60s` location age) when initially selected for an offer.
- An already created unexpired `PENDING` offer may still be accepted by its owning rider in Phase 7C even if location pings become stale during the 30-second offer window.

## 4. Worker Lifecycle, Crash Recovery & Reconciliation

```mermaid
flowchart LR
  CRASH["Worker crash / missed READY publish"] --> REC["DispatchReconciler (1s tick + startup scan)"]
  REC -->|expired PENDING / due READY / orphan READY| Q["BullMQ tl-dispatch (dedup order-<id>)"]
  Q --> W["Surviving / restarted Worker"]
  W --> T1["T1/T2 guarded by dispatch_round & version + one_active_claim_per_order"]
```

- `src/worker.ts` runs `DispatchWorkerInfrastructure({ enableBusinessDispatch: true })`: verifies PostgreSQL (`'up'`) and Redis (`PING`), starts `DispatchWorkerRunner` (`concurrency = 5`, `shutdownTimeoutMs = 8000`), runs an immediate startup `reconciler.tick()`, and starts the 1s `DispatchReconciler`.
- Coordinated shutdown budgets: `8000 ms` worker graceful close, `3000 ms` reconciler stop, `15000 ms` process emergency exit timer, and `5000 ms` startup-failure cleanup timer. Individual cleanup failures are recorded, remaining resources still close, `stopped cleanly` is never logged after a failure, and non-zero exit code `1` is returned.

## 5. Benchmark, Recovery Coverage & Known Limitations

- **Original 98/100 Benchmark Limitation (Fixed in 7B.1)**: The initial Phase 7B benchmark started `DispatchWorkerRunner` without `DispatchReconciler`, leaving contention/retry orders waiting without PostgreSQL-driven recovery. Phase 7B.1 runs a real `DispatchReconciler` (`intervalMs = 1000`), isolated per-scenario queue prefixes, strict HTTP status/body assertions, and authoritative PostgreSQL `MIN(offered_at) - ready_at` latency measurement (without `Date.now()` mixing or clamping).
- **Measured Phase 7B.1 Benchmark Results (`windows_localhost_benchmark`)**:
  - `S1_20_orders_20_riders_http` (`full_http`): 20/20 offers, 0 waiting, mean `279.8 ms` / p95 `425 ms` / max `469 ms` (`measurementErrors=0`).
  - `S2_100_orders_100_riders_cap2` (3 independent runs, `direct_db_setup`): **100/100** on all 3 runs, 0 waiting; means `465.47 ms`, `368.57 ms`, `352.09 ms` (p95 `738 ms`, `611 ms`, `612 ms`).
  - `S3_50_orders_10_riders_cap2` (`direct_db_setup`): **20** active reservations, **30** safely waiting `READY` orders (`noOfferScheduledFuture=28`, `noOfferDueNow=2`, `noOfferNullSchedule=0`), 0 capacity violations.
  - `S4_100_orders_100_riders_http` (`full_http`, bounded concurrency 10): **100/100** first offers, 0 waiting, 0 HTTP failures, dispatch latency mean `1643.7 ms` / p95 `2796 ms` / max `3162 ms`, HTTP workflow mean `738.62 ms`.
- **Verification Distinctions**:
  - Real HTTP workflows (`S1`, `S4`, `verify:dispatch`) vs direct DB fixture setup (`S2`, `S3`)
  - Synthetic rider coordinates on localhost Docker vs real mobile GPS clients (pending)
  - Controlled fault injection (`faultHooks` in unit/integration tests) vs real-time 30s expiration (`verify:dispatch`: `assertionsPassed=21`, `scheduledDeadlineDurationMs=30000`, `endToEndDurationMs=30755`)
  - Recovery Scenario C (real worker+reconciler stop -> expiry while offline -> startup reconciliation recovery) vs Scenario D (service-level replay/idempotency verification; OS-level process kill crash testing remains scoped for Phase 7D).
  - Rider offer discovery (`GET /api/riders/:id/offers`) and atomic acceptance (`POST /api/riders/:id/offers/:offerId/accept`) are implemented in Phase 7C/7C.1 (see [rider-offers.md](rider-offers.md)); no public rider offer-rejection endpoint is exposed yet, and the 200-order local dispatch simulator (Phase 7D), SSE tracking (Phase 8), and AI support (Phase 9) were subsequently implemented.

## 6. Windows CMD Commands

```cmd
npm run test:dispatch-infra
npm run test:dispatch
npm run verify:dispatch
npm run benchmark:dispatch
```
