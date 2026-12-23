# Tomato Live — Asynchronous Dispatch Infrastructure (Phase 7A)

## 1. Selected Architecture (Option D)

Phase 7A establishes the asynchronous dispatch infrastructure using **Option D**:

- **BullMQ (`bullmq@6.9.0`)** distributes asynchronous dispatch work.
- **PostgreSQL** owns all durable scheduling state, deadlines, and business correctness (`orders.next_dispatch_at`, `orders.dispatch_round`, `dispatch_offers.expires_at`, `dispatch_offers.holds_slot`, `riders.reserved`, `riders.active_load`).
- **One dispatch queue (`tl-dispatch`)** and **one production job type (`dispatch-order`)**.
- **No separate transactional outbox table**, **no separate expiration queue**, and **no business-level BullMQ delayed expiration jobs**.
- **One-second reconciler (`DispatchReconciler`)** discovers due `READY` orders, orphaned `READY` orders (`next_dispatch_at IS NULL` without active claim), and expired `PENDING` offers from PostgreSQL.

```mermaid
flowchart LR
  API["API Process (Phase 7B READY hook)"] -->|best-effort enqueue| Q["Redis BullMQ Queue (tl-dispatch)"]
  REC["DispatchReconciler (1s poll)"] -->|read-only SELECT| PG[("PostgreSQL 16 (orders / dispatch_offers)")]
  REC -->|deduplicated enqueue| Q
  Q -->|blocking BZPOPMIN/XREAD| WRK["DispatchWorkerRunner (concurrency=5)"]
  WRK -->|Phase 7B: lock & assign| PG
```

## 2. Queue, Job Payload & Deduplication

- **Queue Name:** `tl-dispatch`
- **Job Name:** `dispatch-order`
- **BullMQ Prefix:** `${REDIS_KEY_PREFIX}-bull` (isolated per environment/test)
- **Payload (Zod `z.strictObject`):**
  ```json
  { "orderId": "uuid-lowercase", "source": "ready" }
  ```
  (`source` is `"ready" | "reconcile"`; contains no customer PII, GPS coordinates, JWTs, or mutable snapshots.)
- **Default Job Options:**
  - `attempts: 3`, exponential backoff starting at `500 ms`
  - `removeOnComplete: { age: 3600, count: 2000 }`
  - `removeOnFail: { age: 86400, count: 5000 }`
  - BullMQ-generated sequential numeric job IDs (not custom permanent `order-<uuid>` IDs)
  - `deduplication: { id: "order-<orderId>" }` so completed or finally-failed retained jobs never permanently block future dispatch rounds.
- **Delivery Semantics:** BullMQ provides at-least-once delivery; retries and reconciliation may execute a job more than once. PostgreSQL transactions in Phase 7B will enforce idempotent business effects, not queue deduplication.

## 3. Dedicated Redis Connections

- **Producer Connection (`createBullMqProducerConnection`)**: `maxRetriesPerRequest: 1`, `enableOfflineQueue: false`, `autoResendUnfulfilledCommands: false`, `connectTimeout: 2000`, `commandTimeout: 2000`, `lazyConnect: true`, `connectionName: "tomato-live-dispatch-producer"`. Concurrent cold-start calls share a single connection promise via `ensureRedisConnected()`. Redis outages fail fast without hanging HTTP requests.
- **Worker Connection (`createBullMqWorkerConnection`)**: `maxRetriesPerRequest: null`, no generic 2s `commandTimeout`, `connectTimeout: 2000`, `lazyConnect: true`, `connectionName: "tomato-live-dispatch-worker"`. BullMQ internally duplicates blocking connections for worker operations; `DispatchWorkerRunner.stop()` closes both the `Worker` and owned connection cleanly.
- Neither client sets an ioredis `keyPrefix` (BullMQ `prefix` provides namespace isolation). Local Redis runs with `maxmemory-policy noeviction` and `appendonly yes`.

## 4. Reconciliation Queries & Lifecycle

- **Query A1 (Due `READY` Orders):** `status = 'READY' AND next_dispatch_at IS NOT NULL AND next_dispatch_at <= cutoff` with `NOT EXISTS (SELECT 1 FROM dispatch_offers WHERE order_id = o.id AND holds_slot = TRUE)`, ordered by `(next_dispatch_at ASC, ready_at ASC NULLS LAST, id ASC)`.
- **Query A2 (Orphaned `READY` Orders):** `status = 'READY' AND next_dispatch_at IS NULL` with no active `holds_slot = TRUE` claim, ordered by `(ready_at ASC NULLS LAST, id ASC)`.
- **Query B (Expired `PENDING` Offers):** `status = 'PENDING' AND expires_at <= cutoff`, ordered by `(expires_at ASC, id ASC)`.
- Queries use a single `clock_timestamp()` cutoff, acquire **no row locks**, deduplicate `orderId`s, and publish with bounded concurrency (`10`) outside any DB transaction. Under load, the 1,000 ms chained `setTimeout` reconciler may run later than its nominal interval; no exact reassignment latency SLA is claimed prior to Phase 7D benchmarks.

## 5. Phase 7A Boundary & Worker State

- Business dispatch processing is **intentionally disabled** in Phase 7A (`worker_state: "infrastructure_ready_business_dispatch_disabled"`).
- `src/worker.ts` initializes and verifies PostgreSQL and Redis connectivity, creates the `tl-dispatch` queue, handles `SIGINT`/`SIGTERM` cleanly, and does not consume real production jobs or run a production reconciler until Phase 7B.
- `POST /api/orders/:id/status` (`READY` transition) is not wired to the publisher until Phase 7B.

## 6. Phase 7A.1 Hardening & Ownership Guarantees

- **Database Health Validation (`DispatchWorkerInfrastructure`)**: Explicitly asserts `checkDatabaseHealth() === 'up'` and rejects with `503 DATABASE_UNAVAILABLE` if `'down'` or throwing, preventing false ready logs and cleaning up partial resources on failure.
- **Lifecycle Race & Shutdown Safety**: `DispatchWorkerInfrastructure` and `DispatchWorkerRunner` guard concurrent `start()`/`stop()`, prevent resource resurrection when `stop()` is called during startup, bound `waitUntilReady()` (`startupTimeoutMs=10000`), and log stalled jobs (`worker.on('stalled')`). `src/worker.ts` clears `keepAliveTimer`, uses `process.exitCode` with a bounded 10s unref'd emergency timer, and never calls `process.exit(0)` on ordinary completion.
- **Connection Ownership (`DispatchPublisher`)**: Separately tracks `ownsQueue` and `ownsConnection` (Case A: closes both; Case B: closes owned queue only; Case C: closes neither borrowed queue nor borrowed connection).
- **Reconciler Failure Outcomes & Priority**: `ReconcileTickResult` explicitly distinguishes `ok`, `scan_failed`, `publish_degraded`, and `skipped_overlap`, publishes in priority order (`expiredOfferOrderIds -> dueOrderIds -> orphanOrderIds`), isolates malformed single-order inputs, halts remaining chunks when the publisher is unavailable, rate-limits summary warnings, and bounds `stop()` wait (`3000 ms`).
- **Redis Cleanup Safety**: `obliterateIsolatedBullMqQueue()` validates namespace prefix, exact `queue.opts.prefix` (`${prefix}-bull`), and `queue.name` before obliterating.
- **Testing Distinction**: Unit/fault-injection tests validate error branches and concurrency barriers, while Q1–Q20, R1–R20, L1–L7, W1–W8, O1–O6, and `verify:dispatch-infra` exercise real PostgreSQL `tomato_live_test`, real Redis `7.4`, real BullMQ `6.9.0` queues/workers, and compiled `dist/` modules. Business rider dispatch remains disabled until Phase 7B.

## 7. Real-World Verification Roadmap (Future Phases)

1. Actual HTTP order creation (`POST /api/orders`) and idempotency replay.
2. Signed payment webhook (`POST /api/payments/webhook`) through HTTP.
3. Real restaurant status transitions (`ACCEPTED` -> `READY`) triggering dispatch publication.
4. High-frequency GPS-based rider location ingestion (`POST /api/riders/:id/location`).
5. Actual asynchronous dispatch workers creating `dispatch_offers` in PostgreSQL.
6. Real 30-second offer expiration (`expires_at <= clock_timestamp()`).
7. Real 60-second offline detection (`RIDER_OFFLINE_AFTER_SECONDS=60`).
8. Live customer SSE tracking and road-based ETA (Phase 8).
9. Grounded AI support tool calls (Phase 9).
10. Real-device verification and production deployment testing.

## 8. Windows CMD Verification Commands

```cmd
npm run test:dispatch-infra
npm run build
npm run verify:dispatch-infra
```
