# Tomato Live — PostgreSQL Concurrency & Invariant Testing (Phase 2B.3)

## 1. Why Concurrency Testing Matters

In food delivery dispatch, simultaneous HTTP requests and background worker jobs race on the same orders and riders. Without database-level invariants and deterministic row-locking order, races cause double rider assignments, capacity overflows, stale worker overwrites, duplicate idempotent orders, or lost payment updates.

## 2. Environment & Isolation Strategy

- **PostgreSQL**: `PostgreSQL 16.15 on x86_64-pc-linux-musl` (`postgres:16-alpine` on `127.0.0.1:5433`)
- **Node.js**: `v22.14.0`
- **Isolation level**: PostgreSQL `READ COMMITTED` with `SET LOCAL lock_timeout = '2000ms'` (or `1500ms` in S9, `5000ms` in lock-hold tests S1/S10) and `statement_timeout = 10000ms`. Under `READ COMMITTED`, conditional `UPDATE` statements re-evaluate `WHERE` predicates against the newly committed row after waiting on a lock.
- **Global lock order**: `Order -> PaymentEvent (webhook only) -> DispatchOffer -> Rider`.
- **Single-order / single-rider scope**: Each transaction locks at most one order and one rider, which reduces deadlock risk by avoiding lock-order cycles. (Future application services must still follow this exact lock order; two passing test runs do not mathematically prove zero flakiness under all possible production loads.)
- **Test database isolation**: All database tests target `tomato_live_test` (`TEST_DATABASE_URL`) and fail closed if `TEST_DATABASE_URL` is missing or `current_database() !== 'tomato_live_test'`. The development database `tomato_live` is never truncated or modified by tests.

## 3. Synchronization Methodology

- Independent `pg.Client` connections (verified by distinct `pg_backend_pid()` values).
- `createBarrier(N)` Promise gates to release competing transactions simultaneously.
- `waitUntilWaitingOnLock(probeClient, targetPid)` polling `pg_stat_activity` (`wait_event_type = 'Lock'`) to prove a competing transaction is genuinely blocked on a lock before crossing an expiry boundary.
- `withDeadlockRetry` bounded retry wrapper (max 3 attempts with jitter) for `40P01` / `55P03` / `40001`.

## 4. Scenarios Covered (S1–S11)

| Scenario | Description                                              | Iterations / Connections                        | Key Invariants Proven                                                                                          |
| -------- | -------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **S1**   | Order lock held across offer expiration                  | 2 competing connections + 1 probe               | `clock_timestamp()` rejects late accept; expiry releases reservation once                                      |
| **S2**   | 20 riders competing for 1 `READY` order                  | 20 connections (direct + locked tx)             | Exactly 1 active claim (`23505` / `ALREADY_CLAIMED` on the other 19)                                           |
| **S3**   | 10 `READY` orders competing for 1 rider (`capacity = 2`) | 10 connections                                  | Exactly 2 reservations (`23514` on 8); accept moves `0/2`; 3rd rejected                                        |
| **S4**   | Controlled expiry-boundary acceptance vs. expiration     | 100 iterations (2 connections)                  | `accepted=50, expired=50`; every accepted offer has `accepted_at < expires_at`                                 |
| **S5**   | Cancellation vs. acceptance                              | 200 iterations (2 connections)                  | Both orderings observed; order ends `CANCELLED`, 0 leaked capacity                                             |
| **S6**   | Stale dispatch worker (`dispatch_round` / `version`)     | 2 connections (`recovery.test.ts`)              | Stale retry/offer blocked by guarded `dispatch_round` + `version` check                                        |
| **S7**   | Concurrent idempotent order creation                     | 20 connections + rollback/diff cases            | Exactly 1 persisted order (`ON CONFLICT DO NOTHING`); rollback unblocks waiter                                 |
| **S8**   | Concurrent payment events                                | 20 connections + mismatch/cancel race           | 1 `PROCESSED`, 19 duplicates; `AMOUNT_MISMATCH` (`23514`); post-cancel & race set `refund_status = REQUIRED`   |
| **S9**   | Randomized locking & deadlock smoke (all 6 operations)   | 240 ops (seed `20261221`, max concurrency `10`) | `stateChanges=41, noOps=174, expectedConflicts=25, deadlocks=0, lockTimeouts=0, retries=0, unexpectedErrors=0` |
| **S10**  | Rider lock held across expiration                        | 2 competing connections + 1 probe               | `clock_timestamp()` evaluated after acquiring Order -> Offer -> Rider locks                                    |
| **S11**  | Cancellation vs. new offer creation                      | 100 iterations (2 connections)                  | Both orderings observed; cancelled order retains 0 active offers                                               |

## 5. Observed Benchmark Runs (`npm run test:race` & `npm run test:db`)

- **Run 1 (initial S1–S11 suite)**: 10/10 passed in `87.45s` (`0` double assignments, `0` capacity violations, `0` counter mismatches, `0` deadlocks, `0` lock timeouts, `0` retries, `0` unexpected errors).
- **Run 2 (independent re-run)**: 10/10 passed in `86.65s` (`0` double assignments, `0` capacity violations, `0` counter mismatches, `0` deadlocks, `0` lock timeouts, `0` retries, `0` unexpected errors).
- **Run 3 (after adding S4/S5/S8/S9/S11 coverage & `I12` enhancement)**: 10/10 passed in `88.60s` (`0` double assignments, `0` capacity violations, `0` counter mismatches, `0` deadlocks, `0` lock timeouts, `0` retries, `0` unexpected errors).
- **Run 4 (Phase 3.2 — S9 expanded to all 6 ops + D14–D24 constraint suite)**: `test:db` 7/7 passed (`5.65s`); `test:race` 10/10 passed (`90.63s`, S9 per-op state changes: `offer=8, accept=6, expire=0, cancel=16, pickup=3, deliver=8`; `0` deadlocks, `0` lock timeouts, `0` retries, `0` unexpected errors).

## 6. Counter & Invariant Verification Queries (I1–I15)

After every scenario, `assertAllInvariantsHold()` runs 15 SQL checks verifying:

- `I1`: At most 1 `holds_slot IS TRUE` claim per order.
- `I2–I5`: No rider exceeds `capacity`, no negative counters, `reserved == COUNT(PENDING)`, `active_load == COUNT(ACCEPTED)`.
- `I6–I8`: `CANCELLED`/`DELIVERED` orders have no active claims; `PICKED_UP` orders have an `ACCEPTED` claim.
- `I9–I15`: `SUCCEEDED` payment amounts equal `total_paise`; `holds_slot` is `TRUE` iff `PENDING`/`ACCEPTED`; no accepted offer (including `COMPLETED` or later `CANCELLED` with non-null `accepted_at`) has `accepted_at >= expires_at`; non-`READY` orders have `next_dispatch_at IS NULL`.

## 7. Reproducibility & Fresh Setup (Windows CMD)

1. Copy `.env.example` to `.env` and replace placeholder passwords with local credentials for `DATABASE_URL` and `TEST_DATABASE_URL`:

```cmd
copy .env.example .env
```

2. Start PostgreSQL and Redis, create `tomato_live_test`, and replay committed Prisma migrations:

```cmd
docker compose up -d
echo CREATE DATABASE tomato_live_test; | docker compose exec -T postgres psql -U <POSTGRES_USER> -d postgres
set "DATABASE_URL=<your TEST_DATABASE_URL>"
npx prisma migrate deploy
```

3. Run the database constraint, recovery, and concurrency suites:

```cmd
npm run test:db
npm run test:race
```

## 8. Known Limitations & Application Responsibilities

- These tests verify **PostgreSQL schema, constraints, triggers, and transaction locking patterns** directly via `pg`. They do **not** represent the future HTTP API, BullMQ workers, Redis GEO matching, or the 300-order evaluation simulator.
- Future application services must still enforce: explicit global lock ordering (`Order -> PaymentEvent -> DispatchOffer -> Rider`), role/ownership authorization, `dispatch_round` / `version` stale-worker guards, and never modifying `riders.reserved` or `riders.active_load` directly.
