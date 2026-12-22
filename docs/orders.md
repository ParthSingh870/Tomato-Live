# Tomato Live — Order Management, State Machine & Idempotency (Phase 4)

## 1. Implemented Endpoints

| Method | Path                        | Roles Allowed                                              | Description                                                |
| ------ | --------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------- |
| `GET`  | `/api/restaurants/:id/menu` | `CUSTOMER`, `RESTAURANT` (own), `ADMIN`                    | Discover active menu items and server-side prices (rupees) |
| `POST` | `/api/orders`               | `CUSTOMER`                                                 | Create an order idempotently (`Idempotency-Key` required)  |
| `GET`  | `/api/orders/:id`           | Owner `CUSTOMER` / `RESTAURANT`, assigned `RIDER`, `ADMIN` | Retrieve order details and lifecycle timestamps            |
| `POST` | `/api/orders/:id/status`    | Role-guarded per transition                                | Advance or cancel an order through the state machine       |

All endpoints require `Authorization: Bearer <jwt>` and return standard errors (`{ error: { code, message, request_id } }`).

## 2. Monetary Units & Server-Side Pricing

- PostgreSQL stores all monetary values as **integer paise** (`menu_items.price_paise`, `orders.total_paise`, `order_items.unit_price_paise`, max `10_000_000` paise = ₹1,00,000).
- Public API responses return numeric **rupees** (`paiseToRupees(paise)`, e.g., `53000` paise → `530`).
- `rupeesToPaise()` uses exact decimal string parsing (rejecting >2 decimal places, scientific notation, negative/non-finite numbers, and unsafe integers rather than silently rounding). Note for future Phase 5 JSON webhooks: standard `JSON.parse()` converts numbers to IEEE-754 doubles, so extreme values in scientific notation are rejected unless sent within standard 2-decimal numeric range.
- **Canonical request**: `restaurant_id`, `items: [{ menu_item_id, quantity }]`, optional `delivery_location: { lat, lng }`.
- **Supported compatibility aliases**:
  - Restaurant: `restaurant_id`, `restaurantId`
  - Menu item: `menu_item_id`, `menuItemId`, `item_id`, `id`, or `name` (trimmed, case-insensitive within the selected restaurant; ambiguous matches return `409 AMBIGUOUS_MENU_ITEM`; conflicting ID/name or conflicting aliases return `400 VALIDATION_ERROR`)
  - Quantity: `quantity`, `qty` (defaults to `1` when omitted; integer `1..50`)
  - Delivery coordinates: `delivery_location`, `deliveryLocation`, `dropoff`, `drop_location`, `delivery`
- **Server-authoritative pricing**: All totals are computed server-side from database `menu_items` rows using integer arithmetic (`computeOrderTotalPaise`). Optional client-supplied `price`, `unit_price`, `total`, or `amount` metadata is ignored for pricing; protected fields (`status`, `payment_status`, `refund_status`, `customer_id`, `rider_id`, `isAdmin`, etc.) are rejected with `400 VALIDATION_ERROR`.
- `order_items` snapshots `name` and `unit_price_paise` at creation time so subsequent menu price changes, renames, or item deactivation do not alter existing orders.

## 3. Idempotent Order Creation (`Idempotency-Key`)

- **Header rules**: `Idempotency-Key` is required, case-sensitive, must not be duplicated in `rawHeaders`, must not be blank/whitespace, and must match `^[\x21-\x7E]{1,255}$`.
- **UUID normalization**: `restaurant_id`, `menu_item_id`, and `:id` path parameters are normalized to lowercase before aggregation, lookup, and hashing; `Idempotency-Key` remains opaque and case-sensitive.
- **Canonical SHA-256 hash**: Computed over normalized client-provided inputs only (`restaurant_id`, aggregated & sorted `items`, and `delivery_location` or explicit `null` when omitted). Equivalent aliases (`restaurant_id`/`restaurantId`, `menu_item_id`/`menuItemId`/`item_id`/`id`, `quantity`/`qty`, `delivery_location`/`deliveryLocation`, uppercase/lowercase UUIDs) produce identical fingerprints. Name-based and ID-based representations remain semantically distinct in the hash so replay never requires mutable menu resolution, while resolved items are re-aggregated by database `menu_item_id` inside the transaction to prevent mixing ID and name to bypass the 50-item cap.
- **Customer cancellation policy**: Customers may cancel their own orders while in `PLACED`, `ACCEPTED`, or `READY` (releasing any `PENDING` or `ACCEPTED` claim atomically); cancellation after `PICKED_UP` is rejected (`409`).
- **Menu snapshot consistency**: When creating a new order, `menu_items` rows are locked with `FOR SHARE` in deterministic `id` order inside the order creation transaction so concurrent price or availability updates cannot produce inconsistent snapshots.
- **Outcomes**:
  - First request: inserts `orders`, `order_items`, and `ORDER_CREATED` `order_events` atomically in a single transaction, returning **HTTP 201**.
  - Same customer + same key + same normalized payload (even after menu price changes, item deactivation, or order status updates): returns the current order state with **HTTP 200** and zero duplicate events.
  - Same customer + same key + different payload: returns **HTTP 409 `IDEMPOTENCY_CONFLICT`**.
  - Different customer + same key: independent order (**HTTP 201**).
- **Concurrency authority**: `INSERT INTO orders (...) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING id, request_hash` followed by `SELECT` under `READ COMMITTED` ensures at most one order is persisted under simultaneous identical/conflicting requests.

## 4. Legal State Machine & Role Authorization

| Transition                           | Allowed Roles                                     | Additional Preconditions                                                                           |
| ------------------------------------ | ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PLACED -> ACCEPTED`                 | `RESTAURANT` (owner)                              | `payment_status === 'SUCCEEDED'` (else `409 PAYMENT_REQUIRED`)                                     |
| `ACCEPTED -> READY`                  | `RESTAURANT` (owner)                              | Trigger stamps `ready_at`, `next_dispatch_at`, `dispatch_round=0`                                  |
| `READY -> PICKED_UP`                 | `RIDER` (assigned `ACCEPTED` offer)               | Trigger verifies `ACCEPTED` offer (else `409 ASSIGNMENT_REQUIRED`)                                 |
| `PICKED_UP -> DELIVERED`             | `RIDER` (assigned `ACCEPTED` offer)               | Completes `DispatchOffer` first, then marks order `DELIVERED`                                      |
| `PLACED/ACCEPTED/READY -> CANCELLED` | `CUSTOMER` (owner), `RESTAURANT` (owner), `ADMIN` | Cancels any active claim first (`ORDER_CANCELLED`); paid orders enter `refund_status = 'REQUIRED'` |

- **Repeated same-status requests**: If the caller is authorized for that target action and the order is already in the target status (excluding `PLACED`), the endpoint returns **HTTP 200** with the current order state without duplicating `order_events` or releasing capacity twice.
- **Pending offer privacy**: A rider with only a `PENDING` offer cannot `GET /api/orders/:id` (`403 FORBIDDEN`); visibility is granted only after `ACCEPTED` / `COMPLETED`.

## 5. Transaction & Locking Strategy

All status transitions run inside `prisma.$transaction` using the global lock order:

`Order (FOR UPDATE)` → `DispatchOffer (FOR UPDATE)` → `Rider (FOR UPDATE)`

Rider `reserved` and `active_load` counters are never updated directly by application code; PostgreSQL triggers (`dispatch_offers_capacity`) maintain them atomically.

## 6. Error Codes

`VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_CONFLICT`, `RESTAURANT_NOT_FOUND`, `MENU_ITEM_NOT_FOUND`, `MENU_ITEM_UNAVAILABLE`, `ORDER_NOT_FOUND`, `PAYMENT_REQUIRED`, `INVALID_ORDER_TRANSITION`, `ASSIGNMENT_REQUIRED`, `FORBIDDEN`, `UNAUTHORIZED`, `DATABASE_CONTENTION`.

## 7. Windows CMD End-to-End Example

```cmd
REM 1. Create evaluation actors (with ENABLE_EVAL_ACTORS=true)
curl -s -X POST http://127.0.0.1:3001/api/eval/actors ^
  -H "Content-Type: application/json" ^
  -d "{\"riders\":1,\"restaurants\":1,\"customers\":1,\"near\":{\"lat\":25.61,\"lng\":85.12}}"

REM 2. Discover restaurant menu (using customer JWT and restaurant ID)
curl -s http://127.0.0.1:3001/api/restaurants/<RESTAURANT_ID>/menu ^
  -H "Authorization: Bearer <CUSTOMER_JWT>"

REM 3. Create order idempotently (HTTP 201)
curl -i -X POST http://127.0.0.1:3001/api/orders ^
  -H "Authorization: Bearer <CUSTOMER_JWT>" ^
  -H "Idempotency-Key: cmd-demo-001" ^
  -H "Content-Type: application/json" ^
  -d "{\"restaurant_id\":\"<RESTAURANT_ID>\",\"items\":[{\"menu_item_id\":\"<VEG_THALI_ID>\",\"quantity\":1},{\"menu_item_id\":\"<PANEER_ROLL_ID>\",\"quantity\":1}]}"

REM 4. Replay same request (HTTP 200) and retrieve order
curl -i -X POST http://127.0.0.1:3001/api/orders ^
  -H "Authorization: Bearer <CUSTOMER_JWT>" ^
  -H "Idempotency-Key: cmd-demo-001" ^
  -H "Content-Type: application/json" ^
  -d "{\"restaurant_id\":\"<RESTAURANT_ID>\",\"items\":[{\"menu_item_id\":\"<VEG_THALI_ID>\",\"quantity\":1},{\"menu_item_id\":\"<PANEER_ROLL_ID>\",\"quantity\":1}]}"

curl -s http://127.0.0.1:3001/api/orders/<ORDER_ID> ^
  -H "Authorization: Bearer <CUSTOMER_JWT>"
```

## 8. Documented Competition Assumptions

- Public monetary fields (`total`, `price`, `unit_price`) are expressed in numeric rupees (`paise / 100`), centralized in `src/shared/money/money.ts`.
- `delivery_location` may be omitted on `POST /api/orders`, falling back to the customer's stored `homeLat`/`homeLng`.
- `POST /api/orders/:id/status` accepts `{ "status": "...", "reason"?: "..." }` and returns `200` on authorized idempotent same-status repeats.
