# Tomato Live — Rider Offer Discovery & Atomic Acceptance (Phase 7C)

## 1. Endpoints & Authentication

Both endpoints require a valid `Bearer <JWT>` with role `RIDER`, PostgreSQL user existence verification, and `auth.id === :id` (`403 FORBIDDEN` otherwise; `404 OFFER_NOT_FOUND` if an offer belongs to another rider).

### `GET /api/riders/:id/offers`

- **Authoritative source**: Read-only PostgreSQL query (`dispatch_offers` joined with `orders`) returning unexpired `PENDING` (`holds_slot IS TRUE`, `expires_at > clock_timestamp()`) offers attached to `READY` orders, ordered deterministically by `expires_at ASC, offered_at ASC, id ASC`.
- **Headers**: `Cache-Control: no-store`.
- **Response (`200 OK`)**:

```json
{
  "offers": [
    {
      "offer_id": "11111111-1111-4111-8111-111111111111",
      "order_id": "22222222-2222-4222-8222-222222222222"
    }
  ]
}
```

Returns `{ "offers": [] }` when no active pending offers exist.

### `POST /api/riders/:id/offers/:offerId/accept`

- **Request body**: Empty body or `{}` (identity is derived exclusively from JWT and URL).
- **Headers**: `Cache-Control: no-store`.
- **Response (`200 OK`)**:

```json
{
  "offer_id": "11111111-1111-4111-8111-111111111111",
  "order_id": "22222222-2222-4222-8222-222222222222",
  "rider_id": "33333333-3333-4333-8333-333333333333",
  "status": "ACCEPTED",
  "accepted_at": "2026-12-24T06:00:00.000Z"
}
```

## 2. Lifecycle & Concurrency Semantics

1. **Global Lock Order**: Non-locking scoped lookup (`id, rider_id`) resolves `order_id`, then transaction locks `Order FOR UPDATE -> DispatchOffer FOR UPDATE -> Rider FOR UPDATE`.
2. **PostgreSQL Clock**: Acceptance checks `expires_at > clock_timestamp()` after acquiring all row locks, preventing TOCTOU races and enforcing `TL001` (`409 OFFER_EXPIRED`) at/after the 30s deadline.
3. **Capacity Transfer**: `tl_apply_offer_capacity()` transfers `reserved - 1` and `active_load + 1` automatically without consuming an extra capacity slot (so `capacity=2, reserved=2, active_load=0` accepts both offers cleanly).
4. **Idempotent Acceptance**: Replaying `POST /accept` on an `ACCEPTED` or `COMPLETED` offer owned by the same rider returns `200 OK` with persisted `accepted_at` (even if `expires_at` has since passed), with zero duplicate events or counter changes.
5. **Redis Independence (Offline Policy A)**: Neither `GET /offers` nor `POST /accept` depends on Redis availability or fresh GPS pings once the offer exists.
6. **Delivery & Cancellation**: Order stays `READY` on acceptance; `POST /api/orders/:id/status` transitions `READY -> PICKED_UP -> DELIVERED` (`dispatch_offers` becomes `COMPLETED` and `active_load` releases once). Cancellation before pickup releases the `ACCEPTED` claim and sets `refund_status = REQUIRED`.

```mermaid
sequenceDiagram
  participant W as Worker
  participant PG as PostgreSQL 16
  participant R as Rider (HTTP)
  participant C as Customer (HTTP)

  W->>PG: T2 INSERT PENDING offer (reserved + 1)
  R->>PG: GET /api/riders/:id/offers (read-only)
  PG-->>R: 200 { offers: [{ offer_id, order_id }] }
  R->>PG: POST /api/riders/:id/offers/:offerId/accept
  PG-->>R: 200 { status: ACCEPTED, accepted_at } (reserved - 1, active_load + 1)
  C->>PG: GET /api/orders/:id -> status READY, rider_id
  R->>PG: POST /api/orders/:id/status (PICKED_UP -> DELIVERED)
  PG-->>R: 200 DELIVERED (offer COMPLETED, active_load - 1)
```

```mermaid
sequenceDiagram
  participant R1 as Rider A (HTTP)
  participant PG as PostgreSQL 16
  participant REC as Reconciler + Worker
  participant R2 as Rider B (HTTP)

  PG-->>R1: PENDING offer (30s expires_at)
  Note over R1,PG: 30 seconds pass without acceptance
  R1->>PG: GET /api/riders/:id/offers -> { offers: [] }
  R1->>PG: POST /accept -> 409 OFFER_EXPIRED
  REC->>PG: T1 EXPIRED (reserved - 1, round + 1) -> T2 Rider B PENDING
  R2->>PG: GET /api/riders/:id/offers -> POST /accept -> 200 ACCEPTED
```

## 3. Error Codes

| HTTP  | Code                     | Meaning                                                                                                                 |
| ----- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `400` | `VALIDATION_ERROR`       | Malformed UUID or non-object body                                                                                       |
| `401` | `UNAUTHORIZED`           | Missing, invalid, or expired JWT                                                                                        |
| `403` | `FORBIDDEN`              | Non-RIDER role or mismatched `:id`                                                                                      |
| `404` | `OFFER_NOT_FOUND`        | Unknown offer or owned by another rider                                                                                 |
| `409` | `OFFER_EXPIRED`          | Offer deadline passed (`clock_timestamp() >= expires_at` or `EXPIRED`)                                                  |
| `409` | `OFFER_NOT_ACTIVE`       | Offer `CANCELLED` or `REJECTED`                                                                                         |
| `409` | `ORDER_NOT_DISPATCHABLE` | Order no longer `READY`                                                                                                 |
| `503` | `DATABASE_CONTENTION`    | Database lock/statement/pool/tx timeout (`SET LOCAL lock_timeout = '2000ms'`); client may retry if offer is still valid |

### `409 OFFER_EXPIRED` vs `503 DATABASE_CONTENTION`

- **`409 OFFER_EXPIRED`**: Authoritative PostgreSQL `clock_timestamp()` is at or past `expires_at` (or offer status is `EXPIRED`). Do not retry the same offer.
- **`503 DATABASE_CONTENTION`**: The database could not safely acquire required row locks within the `2000ms` acceptance wait budget (`55P03`), or experienced a statement/pool/confirmed transaction timeout (`57014`, `P2024`, `P2028`). Deadlocks (`40P01`) and serialization failures (`40001`) retry up to 3 attempts, while `55P03` returns `503` immediately without retry amplification so the client can safely retry while the offer remains valid.

### Timestamp Precision Note

PostgreSQL stores `accepted_at` and `expires_at` as `TIMESTAMPTZ(3)` (millisecond precision), while acceptance eligibility (`expires_at > clock_timestamp()`) is evaluated at sub-millisecond precision inside PostgreSQL. In rare sub-millisecond boundary cases, a valid `accepted_at` rounded to `TIMESTAMPTZ(3)` can equal the stored `expires_at` even though `clock_timestamp() < expires_at` held at execution time.

## 4. Windows CMD Commands

```cmd
npm run test:offers
npm run verify:offers
npm run benchmark:offers
```
