# Phase 7D & 7D.1 — Real-Time Dispatch Simulator & Load Verification

## Overview

The Phase 7D/7D.1 simulator (`scripts/simulate-dispatch.ts` and `scripts/simulator/*`) exercises the compiled Tomato Live backend (`dist/server.js` and `dist/worker.js`) over localhost TCP against real PostgreSQL 16 (`tomato_live_test`), real Redis 7.4 (isolated `tl-test-sim-*` prefixes), and real BullMQ (`tl-dispatch`).

## Methodology & Scope Limitations

- **Real Backend & Infrastructure**: All HTTP API calls, authentication JWTs (`ENABLE_EVAL_ACTORS=true`), HMAC-SHA256 signed payment webhooks, PostgreSQL transactions/triggers, Redis GEO lookups, and BullMQ worker/reconciler execution run in real compiled Node.js processes.
- **Synthetic Workload & Timings**: Rider GPS movement uses a bounded synthetic random walk (not road-network routing). Rider accept/pickup/delivery delays are intentionally compressed (seconds rather than real-world minutes) to exercise concurrency, backpressure, and 30s/60s deadlines deterministically.
- **Throughput Distinction**: `requestsPerSecond` includes ~1s rider `GET /offers` polling and 5s location pings; `ordersPerSecond` is reported separately (`delivered / totalDurationSec`).
- **Local Functional Load Limitations**: Local Docker Desktop loopback latencies and single-host CPU contention do not represent multi-AZ production network latency or public internet traffic.

## Safety, Isolation & Connection Budget

- **Database**: Requires `TEST_DATABASE_URL` pointing to `127.0.0.1:5433` / `tomato_live_test`, acquires PostgreSQL session advisory lock `7402026` (`pg_try_advisory_lock`) across cooperating simulator processes, truncates only `tomato_live_test`, and checks `tomato_live` row counts before and after each run (reporting `verified_unchanged` or `skipped` accurately).
- **Redis & BullMQ**: Uses unique per-run `tl-test-sim-*` prefixes and `${prefix}-bull` BullMQ prefixes; cleans up via `obliterateIsolatedBullMqQueue` and `removeIsolatedRedisNamespaceKeys` (never `FLUSHALL` / `FLUSHDB`).
- **PostgreSQL Pool Budget (`DATABASE_POOL_MAX`)**: Configurable `1–50` (default `10`). Simulator child processes use `DATABASE_POOL_MAX=25` (1 API + 2 workers = `75` max connections + `2` simulator/admin connections = `77` vs local PostgreSQL 16 `max_connections = 100`, reserving `23` headroom). Initial testing at `DATABASE_POOL_MAX=20` surfaced 6 unexpected HTTP `5xx` responses in Scenario C with 100 riders and 200 slots (`296/300` delivered), and a subsequent `DATABASE_POOL_MAX=25` Scenario C run also recorded a failure (`216/300` delivered, `92` unexpected HTTP `5xx` responses) before later runs passed (`300/300`, `0` `5xx`); therefore, raising `DATABASE_POOL_MAX` to `25` is not claimed as a conclusive root-cause fix for historical HTTP `503`s. Deployment environments with smaller provider connection limits should size `DATABASE_POOL_MAX` accordingly.
- **Sanitized Error & Latency Diagnostics**: `sim-metrics.ts` aggregates sanitized HTTP 5xx responses in `serverErrors` (`<operation>:<status>:<APP_CODE|UNKNOWN|UNPARSEABLE>`) without storing raw bodies or secrets, and measures `readyToAcceptedLatencyMs` (`dispatch_offers.accepted_at - orders.ready_at`) separately from `firstOfferLatencyMs` and `offerAcceptanceLatencyMs`.

## Running the Simulator

```cmd
npm run build
npm run simulate -- --smoke --scenario A
npm run simulate -- --scenario A
npm run simulate -- --scenario B --seed 20261224 --orders 300 --riders 100 --restaurants 10 --customers 300 --duration 120 --workers 2
npm run simulate -- --scenario B --seed 99887766 --orders 300 --riders 100 --restaurants 10 --customers 300 --duration 120 --workers 2
npm run simulate -- --scenario C
npm run simulate -- --scenario D
npm run simulate -- --scenario E
npm run simulate -- --scenario F
```

## Verified Results (Latest Verification Pass)

| Scenario                                                  | Seed       | Duration    | Delivered | Expired / Reassigned | Double Assign / Overlap / Cap Viol | Status |
| --------------------------------------------------------- | ---------- | ----------- | --------- | -------------------- | ---------------------------------- | ------ |
| A (Normal Load: 200 orders, 100 riders, 1 worker)         | `20261224` | `26,860ms`  | `200/200` | `0 / 0`              | `0 / 0 / 0`                        | PASS   |
| B (Competition Load: 300 orders / 120s, 2 workers)        | `20261224` | `131,068ms` | `300/300` | `0 / 0`              | `0 / 0 / 0`                        | PASS   |
| B (2nd independent seed: 300 orders / 120s, 2 workers)    | `99887766` | `135,843ms` | `300/300` | `0 / 0`              | `0 / 0 / 0`                        | PASS   |
| C (Capacity Saturation: 300 burst, 200 slots, hold+drain) | `20261224` | `59,706ms`  | `300/300` | `0 / 0`              | `0 / 0 / 0`                        | PASS   |
| D (Expiration & Offline: 60 main + 5 offline probe)       | `20261224` | `93,936ms`  | `65/65`   | `20 / 15`            | `0 / 0 / 0`                        | PASS   |
| E (Worker Recovery: E1 READY, E2 expiry, E3 `SIGKILL`)    | `20261224` | `88,783ms`  | `16/16`   | `5 / 5`              | `0 / 0 / 0`                        | PASS   |
| F (HTTP Concurrency: 20x order, 20x webhook, 20x accept)  | `20261224` | `1,853ms`   | `1/1`     | `0 / 0`              | `0 / 0 / 0`                        | PASS   |

### Scenario B 120-Second Boundary Snapshots vs Post-Drain

- **Seed `20261224`**: Boundary at `120,001ms` (`driftMs: 1`): `16,402` requests submitted, `0` failed, `300` created, `299` paid, `299` `READY`, `299` offered, `295` accepted, `286` picked up, `271` delivered, `0` waiting, `29` still processing. Post-drain (`submissionDurationMs: 120,069ms`, `drainDurationMs: 10,209ms`): `300/300` delivered (`2.29` orders/s, `135.12` HTTP req/s).
- **Seed `99887766`**: Boundary at `120,002ms` (`driftMs: 2`): `16,360` requests submitted, `0` failed, `300` created, `299` paid, `298` `READY`, `298` offered, `288` accepted, `281` picked up, `269` delivered, `0` waiting, `31` still processing. Post-drain (`submissionDurationMs: 120,265ms`, `drainDurationMs: 14,800ms`): `300/300` delivered (`2.21` orders/s, `133.96` HTTP req/s).

### Latency Percentiles (`p50` / `p95` / `p99` / `max`, ms)

- **Scenario A**: Acceptance HTTP `333.70 / 653.81 / 764.55 / 834.83` (`n=200`); First-Offer DB `184 / 334 / 407 / 415` (`n=200`).
- **Scenario B (`20261224`)**: Acceptance HTTP `29.93 / 130.15 / 266.71 / 525.91` (`n=300`); First-Offer DB `48 / 96 / 139 / 205` (`n=300`).
- **Scenario B (`99887766`)**: Acceptance HTTP `42.10 / 812.31 / 1264.74 / 1711.91` (`n=300`); First-Offer DB `57 / 170 / 269 / 658` (`n=300`).
- **Scenario C**: Acceptance HTTP `415.04 / 1016.25 / 1200.59 / 1262.47` (`n=300`); First-Offer DB `336 / 23290 / 26607 / 27447` (`n=300`, reflects intentional hold-capacity queuing).
- **Scenario D**: Acceptance HTTP `33.07 / 105.29 / 184.52 / 184.52` (`n=65`); Late-Rejection HTTP (`409 OFFER_EXPIRED`) `22.54 / 40.52 / 40.52 / 40.52` (`n=7`).

### Crash Recovery, Offline Rider & HTTP Concurrency Evidence

- **Scenario D Offline & Late Rejection**: `ignoredOffersCount = 13`, `lateAttemptCount = 7`, `late409Count = 7` (`OFFER_EXPIRED` on all `7`), `lateUnexpected200Count = 0`; designated rider placed offline for >60s (`isLocationFresh` false), `5` nearby probe orders created and offered to online riders (`0` offers issued to offline rider), `GET /offers` `200`, and rider reactivated on ping resume.
- **Scenario E Crash Recovery**: E1 (`10` `READY` orders queued/reconciled on worker start), E2 (`5` offers expired across 32s worker downtime & reassigned), and E3 (`SIGKILL` of `e3-worker` after commit of `orderId=4ef4c317-1212-4826-b58b-f29f171fd68a`, `jobId=32`, `offerId=a8a34184-4c08-4c8e-98c8-f76df4cf1276`; BullMQ `stalled` event observed and exact `jobId=32` completed by replacement worker with `1` offer and `1` `OFFER_CREATED` event before delivery).
- **Scenario F HTTP Concurrency**: Covers 20x duplicate `POST /api/orders` (`1x 201 + 19x 200`), 20x duplicate `POST /api/payments/webhook` (`1x 200 + 19x 409 DUPLICATE_PAYMENT_EVENT`), and 20x duplicate `POST /api/riders/:id/offers/:offerId/accept` (`20x 200`, identical `offer_id`/`order_id`/`accepted_at`, `1` `OFFER_ACCEPTED` event, `reserved=0`, `active_load=1`). Other expiry/cancellation/lock races remain covered by `tests/integration/rider-offers-concurrency.test.ts` and `tests/database/concurrency.test.ts`.
