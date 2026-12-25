# Performance & Verification Evidence — Tomato Live

All metrics below are taken directly from recorded local and production verification artifacts in `tmp/`.

---

## 1. Production 300-Order Concurrency Benchmark (Phase 10E)

- **Target:** `https://tomato-live-production-ba402b1d.up.railway.app` (deployed commit `7b657337c20db7be750f3d96624ef9cfc2373e23`)
- **Artifact:** [phase10e_benchmark-2026-12-25T15-43-43Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/phase10e_benchmark-2026-12-25T15-43-43Z.json)
- **Workload:** `100` moving riders (`capacity: 2`), `10` restaurants, `300` customers, `300` scheduled orders at ~`2.5 orders/sec` (`1` order every `400 ms`).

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
  - Double assignments: **`0`**
  - Rider capacity violations: **`0`**
  - Observed resources: `12` active PostgreSQL connections (of `500` max), `3.31M` Redis memory (`noeviction`).

### Authoritative PostgreSQL Dispatch Latencies (`300` Samples)

| Metric                                                    |      `p50` |      `p95` |      `p99` |      `Max` |     `Mean` |
| --------------------------------------------------------- | ---------: | ---------: | ---------: | ---------: | ---------: |
| `READY` -> First Offer (`offered_at - ready_at`)          |    `48 ms` |   `446 ms` |   `880 ms` | `1,652 ms` |   `100 ms` |
| `READY` -> Accepted Assignment (`accepted_at - ready_at`) | `2,038 ms` | `3,586 ms` | `4,312 ms` | `6,345 ms` | `2,099 ms` |

### Disclosed Benchmark Deviations

1. One order (`300th`) completed creation/payment/ready transitions right at/after the 120s cutoff, and `15` orders completed during the ~`6s` drain period (`125.7s` total).
2. Client-side HTTP request latency percentiles were not persisted due to a Windows `cmd.exe` command-line length error during post-run SSH argument serialization; all authoritative DB timestamps, offer counts, and invariants were collected directly from PostgreSQL and Redis immediately after drain.
3. No claim is made of proven production capacity for `50,000` daily orders; `50,000 orders/day` is the competition problem statement's background context, whereas the tested production evidence above covers the controlled 300-order / 2-minute benchmark.

---

## 2. Production Feature Verification (M1–M7)

| Area                                 | Verification Artifact                                                                                                                                         | Measured Outcome                                                                                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M3 Offline Rider Exclusion**       | [phase10d_4_evidence-2026-12-25T14-16-10-121Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/phase10d_4_evidence-2026-12-25T14-16-10-121Z.json) | Closer Rider A silent 65s (`0` offers); farther Rider B received offer in `813 ms`.                                                                                                                                                                                             |
| **M4 Expiry & Reassignment**         | [phase10d_1_evidence-2026-12-25T12-42-34-879Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/phase10d_1_evidence-2026-12-25T12-42-34-879Z.json) | Initial offer expired after 33s; late accept rejected (`409 OFFER_EXPIRED`); reassigned to Rider 2 (`200`).                                                                                                                                                                     |
| **M5 10-Min SSE Stability**          | [phase10d_4_evidence-2026-12-25T14-16-10-121Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/phase10d_4_evidence-2026-12-25T14-16-10-121Z.json) | Continuous stream **`605,809 ms`**, **`212` events** (`snapshot: 1, status: 3, eta: 105, assigned: 1, location: 101, offline: 1`), **`40` heartbeats**, `0` premature disconnects, terminal `rider: null`.                                                                      |
| **M7 Production Gemini (`4/4` LLM)** | [phase10d_5_evidence-2026-12-25T15-35-15-675Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/phase10d_5_evidence-2026-12-25T15-35-15-675Z.json) | `4/4` HTTP `200`, `source: "llm"`, `model: "gemini-3.1-flash-lite"`, real tools executed; E2E latencies **`9,573 ms`**, **`5,713 ms`** (`LIVE_GPS`) and **`1,329 ms`**, **`6,503 ms`** (`STALE_GPS` -> `RIDER_GPS_STALE`); `GET /api/admin/delays` confirmed `RIDER_GPS_STALE`. |

---

## 3. Local Automated & Simulator Evidence

- **Full Automated Test Suite (`npm test`):** **`39/39` files, `384/384` tests PASSED** on the Phase 9D.1 support implementation against isolated `tomato_live_test` and Redis.
- **Latest Verifier & Client Targeted Unit Tests:** **`2/2` files, `12/12` tests PASSED** (`ai-support-verifier-evaluator.test.ts` + `support-gemini-client.test.ts`).
- **Local G2 Simulator (`npm run simulate -- --scenario A`):** **`200/200` deliveries**, `100` moving riders, `0` double assignments, `0` capacity violations, `0` counter mismatches ([scenario-a-seed20261224-2026-12-24T11-11-39-348Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/simulation/scenario-a-seed20261224-2026-12-24T11-11-39-348Z.json)).

---

## 4. Rate-Limiting Bonus Verification (Phase 12A)

- **Implementation:** Atomic Redis Lua script (`EVALSHA` with `NOSCRIPT` -> `EVAL` fallback) on `POST /api/support/ask` enforcing **`20` requests per `60` seconds** per authenticated user (`${REDIS_KEY_PREFIX}:support:ratelimit:${userId}`).
- **Production Boundary Evidence ([phase12a_rate_limit_evidence-2026-12-25T16-28-34-403Z.json](file:///C:/Users/Parth%20Singh/Desktop/Tomato-live/tmp/phase12a_rate_limit_evidence-2026-12-25T16-28-34-403Z.json)):**
  - Request `#1`: HTTP **`200`**, `source: "llm"`, Redis counter `1`, `ttl_seconds: 50`.
  - _Controlled Test Fixture:_ Isolated test-user counter advanced `1 -> 19` via `INCRBY` (`ttl: 42s` preserved) to avoid unnecessary Gemini API quota consumption.
  - Request `#20` (allowed boundary): HTTP **`200`**, `source: "llm"`, Redis counter `20`, `ttl_seconds: 32`.
  - Request `#21` (beyond boundary): HTTP **`429`**, `error_code: "RATE_LIMIT_EXCEEDED"`, `e2e_latency_ms: 471 ms`, Redis counter `21`, `ttl_seconds: 25` (expired naturally).
  - **Zero Gemini Invocation on Reject:** `support_logs_created_count: 2` (Requests `#1` and `#20` only), confirming rejected Request `#21` terminated in `checkRateLimit` before calling Gemini.
- **Separate Local Concurrent Rate-Limiting Evidence (`npm run test:support`):**
  - `tests/integration/support.test.ts` (`D & E`) sent `7` concurrent `POST /api/support/ask` requests with `rateLimitMax = 6` (`1` pre-used): `5` returned HTTP `200` and `2` returned HTTP `429`.
