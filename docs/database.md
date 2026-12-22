# Tomato Live — Database Architecture & Invariants

## 1. Final Entities (11 Tables, 9 Enums)

| Table             | Role                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------- |
| `users`           | Shared authentication identity (`id`, `role`, optional `email`/`password_hash`, `display_name`, `is_eval`)     |
| `customers`       | Customer profile linked via composite FK `(id, role) -> users(id, role)` and default drop coordinates          |
| `restaurants`     | Restaurant profile linked via composite FK `(id, role) -> users(id, role)` and pickup coordinates              |
| `riders`          | Rider profile linked via composite FK `(id, role) -> users(id, role)`, `capacity`, `reserved`, `active_load`   |
| `menu_items`      | Restaurant menu catalog with integer paise pricing (`price_paise`)                                             |
| `orders`          | Order state machine, payment/refund fields, customer-scoped idempotency, dispatch queue metadata, `version`    |
| `order_items`     | Line-item price/quantity snapshots (`PK (order_id, line_no)`)                                                  |
| `dispatch_offers` | Combined offer & assignment lifecycle (`PENDING`, `ACCEPTED`, `COMPLETED`, `EXPIRED`, `REJECTED`, `CANCELLED`) |
| `payment_events`  | External provider event ID deduplication and webhook outcome audit                                             |
| `order_events`    | Chronological order timeline (`clock_timestamp()`)                                                             |
| `support_logs`    | Grounded AI support Q&A log with `tools_called` JSONB                                                          |

## 2. Migration Execution Order

1. `20261221165639_init_business_schema` — Prisma-generated baseline tables, enums, FKs, unique constraints, and secondary indexes.
2. `20261221165700_db_invariants` — Custom PostgreSQL `CHECK` constraints (60 total) and 4 PL/pgSQL triggers (`riders_touch_updated_at`, `orders_guard`, `dispatch_offers_guard`, `dispatch_offers_capacity`).

## 3. State Machines & Invariants

### Order State Machine (`tl_guard_order`)

- **Initial INSERT guard**: New orders must start with `status = 'PLACED'`, `payment_status = 'PENDING'`, `refund_status = 'NONE'`, `dispatch_round = 0`, `version = 0`, and all lifecycle/payment/cancellation/delay fields `NULL`.
- **Legal transitions**: `PLACED -> ACCEPTED`, `ACCEPTED -> READY`, `READY -> PICKED_UP`, `PICKED_UP -> DELIVERED`, plus `PLACED|ACCEPTED|READY -> CANCELLED`.
- **Preconditions**: `ACCEPTED` requires `payment_status = 'SUCCEEDED'`; `PICKED_UP` requires an `ACCEPTED` claim; `DELIVERED` requires a `COMPLETED` claim and no active `holds_slot`; `CANCELLED` requires all active claims released first and sets `refund_status = 'REQUIRED'` if paid.
- **Immutability**: Identity/total/coordinate columns, recorded `SUCCEEDED` payment details (`paid_at`, `paid_amount_paise`), and historical lifecycle timestamps cannot be rewritten; direct `DELETE` is blocked (`TL006`).

### Offer / Assignment State Machine (`tl_guard_dispatch_offer`) & Capacity (`tl_apply_offer_capacity`)

- **Active claim uniqueness**: `holds_slot` is `TRUE` for `PENDING` and `ACCEPTED`, and `NULL` for terminal states (`COMPLETED`, `EXPIRED`, `REJECTED`, `CANCELLED`). Because PostgreSQL treats `NULL`s as distinct in unique indexes, `UNIQUE(order_id, holds_slot)` enforces at most one active offer or assignment per order.
- **Wall-clock time (`clock_timestamp()`)**: Offer creation, acceptance expiry checks (`now_ts >= OLD.expires_at -> TL001`), and lifecycle timestamps use `clock_timestamp()` rather than transaction-start `now()`.
- **Capacity counters**: `tl_apply_offer_capacity` atomically updates `riders.reserved` and `riders.active_load` on `INSERT` and `UPDATE OF status` (`ROW_COUNT = 1` enforced, else `TL900`), and `riders_capacity_not_exceeded` (`active_load + reserved <= capacity`) aborts overflow (`23514`). Application services must never modify `reserved` or `active_load` directly.

## 4. Application Locking Protocol (Required in Later Phases)

Triggers enforce invariants on the rows they inspect, **but application transactions must still lock explicitly** in global order:

`Order -> PaymentEvent (webhook only) -> DispatchOffer -> Rider`

- **Create offer**: Lock `Order FOR UPDATE`, verify `READY` and no `holds_slot` claim, `INSERT` `dispatch_offers` (trigger locks `Rider`).
- **Accept offer**: Lock `Order FOR UPDATE`, lock `DispatchOffer FOR UPDATE`, then `UPDATE ... WHERE status = 'PENDING' AND expires_at > clock_timestamp()` (trigger re-checks `clock_timestamp()` and locks `Rider`).
- **Expire offer**: Lock `Order FOR UPDATE`, `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= clock_timestamp()`.
- **Cancel order**: Lock `Order FOR UPDATE`, cancel any active `PENDING`/`ACCEPTED` claim (`end_reason = 'ORDER_CANCELLED'`), then `UPDATE orders SET status = 'CANCELLED'`.
- **Complete delivery**: Lock `Order FOR UPDATE`, `UPDATE dispatch_offers SET status = 'COMPLETED'`, then `UPDATE orders SET status = 'DELIVERED'`.
- **Stale-worker protection**: Future dispatch/recovery transactions must verify expected `dispatch_round`, expected `version`, `READY` status, absence of an active claim, and `next_dispatch_at <= clock_timestamp()`.

## 5. Fresh Database Deployment (Windows CMD)

```cmd
npx prisma migrate deploy
npx prisma generate
```

## 6. Remaining Limitations (Phase 2B.2)

- Automated database constraint tests (`tests/database/constraints.test.ts`, including D14–D24 offer/assignment/delivery/cancellation/immutability checks) and concurrency tests (`tests/database/concurrency.test.ts`, S1–S11) verify schema, trigger, and row-locking invariants against `tomato_live_test`.
- Application-level responsibilities (enforcing `Order -> PaymentEvent -> DispatchOffer -> Rider` lock order, idempotent HTTP/webhook handlers, and `dispatch_round` / `version` guards) remain in the future Phase 4–6 service implementations.
