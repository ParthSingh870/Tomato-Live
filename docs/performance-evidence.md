# Performance & Verification Evidence — Tomato Live

All metrics below are taken directly from recorded local and production verification runs. Sanitized public summaries are published under [`evidence/`](../evidence/README.md).

---

## 1. Production 300-Order Concurrency Benchmark (Phase 10E)

- **Target:** `https://tomato-live-production-ba402b1d.up.railway.app` (deployed commit `7b657337c20db7be750f3d96624ef9cfc2373e23`; runtime code identical to `98801e7bd34fc8ce2886505167d8ad8e326b98c9`)
- **Public Summary:** [`evidence/production-benchmark-300.json`](../evidence/production-benchmark-300.json)
- **Workload:** `100` synthetic moving riders (`capacity: 2`), `10` restaurants, `300` customers, `300` scheduled orders at ~`2.5 orders/sec` (`1` order every `400 ms`), using synthetic evaluation actors and mock signed payment webhooks (`whsec_aiopen_r2_test`).

### Cutoff & Drain Results

- **120-Second Cutoff (`2026-12-25T15:43:35.641Z`):**
  - Created: **`299 / 300`**
  - Paid: **`298 / 300`**
  - `READY`: **`296 / 300`**
  - Assigned: **`290 / 300`**
  - Delivered: **`285 / 300`** (`95.0%`)
  - Remaining at 120s cutoff: **`15`**
- **Drain & Totals (`last_delivered_at: 2026-12-25T15:43:41.645Z`, `125.7s` total elapsed):**
  - Delivered: **`300 / 300`** (`100%`)
  - Completed offers: **`300 / 300`**
  - Non-terminal orders after cleanup: **`0`**
  - Pending offers after cleanup: **`0`**
  - Duplicate assignments detected: **`0`**
  - Capacity violations observed post-drain: **`0`**
  - Observed resources: `12` active PostgreSQL connections (of `500` max), `3.31M` Redis memory (`noeviction`).

### Authoritative PostgreSQL Dispatch Latencies (`300` Samples)

| Metric                                                    |      `p50` |      `p95` |      `p99` |      `Max` |     `Mean` |
| --------------------------------------------------------- | ---------: | ---------: | ---------: | ---------: | ---------: |
| `READY` -> First Offer (`offered_at - ready_at`)          |    `48 ms` |   `446 ms` |   `880 ms` | `1,652 ms` |   `100 ms` |
| `READY` -> Accepted Assignment (`accepted_at - ready_at`) | `2,038 ms` | `3,586 ms` | `4,312 ms` | `6,345 ms` | `2,099 ms` |

### Disclosed Benchmark Limitations & Deviations

1. At the 120s cutoff, `299` orders were created and `285` delivered; the `300th` order and remaining `15` deliveries completed during the ~`6s` drain period (`125.7s` total).
2. `READY`-to-accepted latency (`p95: 3,586 ms`) includes simulated rider polling and reaction time, not solely server lock acquisition.
3. Post-drain capacity checks reflect final PostgreSQL state and are distinct from continuous runtime sampling.
4. Client-side HTTP request latency percentiles were not persisted due to a post-run SSH argument-length error; authoritative PostgreSQL timestamps and invariants were collected.
5. No claim is made of proven production capacity for `50,000` daily orders; `50,000 orders/day` is the competition problem statement's background context, whereas the tested production evidence above covers the controlled 300-order / 2-minute benchmark.

---

## 2. Production Feature Verification (M1–M7)

- **Public Summary:** [`evidence/production-m1-to-m7-summary.json`](../evidence/production-m1-to-m7-summary.json)

| Area                                 | Measured Outcome                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1 & M2 & M6**                     | `missing/invalid JWT -> 401`, `wrong role -> 403`, `invalid body -> 400`, `create -> 201`, `replay -> 200`, `concurrent_unique_ids: 1`, `unpaid accept -> 409`, `illegal transition -> 409`, `forged/stale webhook -> 401`, `valid -> 200`, `replay -> 409 DUPLICATE_PAYMENT_EVENT`.                                                                                                                          |
| **M3 Offline Rider Exclusion**       | Closer Rider A silent 65s (`0` offers); farther Rider B received offer in `813 ms`.                                                                                                                                                                                                                                                                                                                           |
| **M4 Expiry & Reassignment**         | Initial offer expired after 33s; late accept rejected (`409 OFFER_EXPIRED`); reassigned to Rider 2 (`200`).                                                                                                                                                                                                                                                                                                   |
| **M5 10-Min SSE Stability**          | Continuous stream **`605,809 ms`**, **`212` events** (`snapshot: 1, status: 3, eta: 105, assigned: 1, location: 101, offline: 1`), **`40` heartbeats**, `0` premature disconnects, expected server EOF after `DELIVERED`, terminal `rider: null`. _(Earlier Phase 10D.1 script logged `MISSING_SNAPSHOT` due to `null ?? 'MISSING_SNAPSHOT'` in the harness; direct SSE inspection confirmed `rider: null`.)_ |
| **M7 Production Gemini (`4/4` LLM)** | `4/4` HTTP `200`, `source: "llm"`, `model: "gemini-3.1-flash-lite"`, real tools executed; E2E latencies **`9,573 ms`**, **`5,713 ms`** (`LIVE_GPS`) and **`1,329 ms`**, **`6,503 ms`** (`STALE_GPS` -> `RIDER_GPS_STALE`); `GET /api/admin/delays` confirmed `RIDER_GPS_STALE`.                                                                                                                               |

---

## 3. Local Automated & Simulator Evidence

- **Full Automated Test Suite (`npm test`, commit `98801e7`):** **`39/39` files, `385/385` tests PASSED** against isolated `tomato_live_test` and Redis `6380`.
- **Database Constraint & Race Suites (commit `98801e7`):** `npm run test:db` **`7/7` PASSED**; `npm run test:race` **`10/10` PASSED** (S1–S11).
- **Local G2 Simulator (`npm run simulate -- --scenario A`):** **`200/200` deliveries**, `100` synthetic moving riders, `0` double assignments, `0` capacity violations, `0` counter mismatches ([`evidence/local-g2-simulator-200.json`](../evidence/local-g2-simulator-200.json)).

---

## 4. Rate-Limiting Bonus Verification (Phase 12A)

- **Implementation:** Atomic Redis Lua script (`EVALSHA` with `NOSCRIPT` -> `EVAL` fallback) on **`POST /api/support/ask` only**, enforcing **`20` requests per `60` seconds** per authenticated user (`${REDIS_KEY_PREFIX}:support:ratelimit:${userId}`).
- **Production Boundary Evidence (`evidence/production-m1-to-m7-summary.json`):**
  - Request `#1`: HTTP **`200`**, `source: "llm"`, Redis counter `1`, `ttl_seconds: 50`.
  - _Controlled Test Fixture:_ Isolated test-user counter advanced `1 -> 19` via `INCRBY` (`ttl: 42s` preserved) to avoid unnecessary Gemini API quota consumption.
  - Request `#20` (allowed boundary): HTTP **`200`**, `source: "llm"`, Redis counter `20`, `ttl_seconds: 32`.
  - Request `#21` (beyond boundary): HTTP **`429`**, `error_code: "RATE_LIMIT_EXCEEDED"`, `e2e_latency_ms: 471 ms`, Redis counter `21`, `ttl_seconds: 25` (expired naturally).
  - **Zero Gemini Invocation on Reject:** `support_logs_created_count: 2` (Requests `#1` and `#20` only), confirming rejected Request `#21` terminated in `checkRateLimit` before calling Gemini.
- **Separate Local Concurrent Rate-Limiting Evidence (`npm run test:support`):**
  - `tests/integration/support.test.ts` (`D & E`) sent `7` concurrent `POST /api/support/ask` requests with `rateLimitMax = 6` (`1` pre-used): `5` returned HTTP `200` and `2` returned HTTP `429`.

---

## 5. Phase 15B.3–15E Local Simulator & Production Release (`cee6351`)

- **Production Release (`cee63511012cec448c9df8272fdeb7add5c6ce24`):** Deployed to Railway (`GET /health`, `GET /ready`, `GET /docs/` verified; separate production smoke passed; earlier 300-order production benchmark above remains attributed to `7b65733`).
- **Scenario A (`200` orders, `100` moving riders, `seed=20261224`):**
  - _Initial run:_ **FAIL** (`197` created, `196` delivered, `3` `create_order` HTTP `503` responses, `5` total unexpected HTTP `5xx`, `1` order remaining in drain at `224.97s` timeout, `0` double assignments, `0` capacity violations). Exact original cause remains unproven.
  - _4 subsequent sequential runs:_ **PASS** (`200/200` delivered in `32.56s`, `40.14s`, `39.58s`, `40.38s`; `0` HTTP `5xx`; `firstOfferLatencyMs` p50 `220–294 ms`, p95 `450–834 ms`; `offerAcceptanceLatencyMs` mean `2,695–3,353 ms`).
- **Scenario B (`300` orders, `100` moving riders):** **PASS** (`300/300` delivered in `130.53s`, `0` HTTP `5xx`, `0` double assignments, `0` capacity violations; `READY -> first offer` p50 `51 ms`, p95 `121 ms`, p99 `178 ms`; `offered -> accepted` mean `2,303.90 ms`, p95 `3,472 ms`).
- **Scenario C (`300` orders, `100` riders `capacity: 2`, `holdDelivery`):**
  - _Earlier failed pool-25 run:_ **FAIL** (`216/300` delivered, `92` unexpected HTTP `5xx` responses; therefore `DATABASE_POOL_MAX=25` is not claimed as a conclusive root-cause fix).
  - _Subsequent passing run:_ **PASS** (`300/300` delivered in `60.05s`, `0` HTTP `5xx`, `0` double assignments, `0` capacity violations). Intentional capacity saturation (`observedActiveLoad: 200/200`, `waitingReadyOrders: 100`) produced `READY -> first offer` p95 `24,311 ms` / p99 `27,738 ms`, while `offered -> accepted` remained `mean: 2,688.26 ms` / `p95: 4,027 ms`.
- **Metric Distinction:** `sim-metrics.ts` now measures `READY -> first offer` (`MIN(offered_at) - ready_at`), `offered -> accepted` (`accepted_at - offered_at`), and `READY -> accepted` (`accepted_at - ready_at`) separately, along with sanitized `serverErrors` aggregation.
