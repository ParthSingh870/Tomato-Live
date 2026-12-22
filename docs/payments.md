# Tomato Live — Signed Payment Webhooks & Idempotency (Phase 5)

## 1. Webhook Endpoint & Contract

- **Endpoint**: `POST /api/payments/webhook` (no JWT authentication; authenticated via `X-Signature`).
- **Required Header**: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`
- **Signed Message**: `<timestamp>.<exact raw request bytes>` signed with `PAYMENT_WEBHOOK_SECRET` using HMAC-SHA256 and verified with `crypto.timingSafeEqual`.
- **Required JSON Body**:

```json
{
  "id": "evt_payment_001",
  "type": "payment.succeeded",
  "data": {
    "order_id": "11111111-1111-4111-8111-111111111111",
    "amount": 530
  }
}
```

## 2. Raw Body & Security Rules

- `express.raw({ type: () => true, limit: '64kb', inflate: false })` runs before `express.json()`, preserving exact UTF-8 bytes regardless of `Content-Type` (including missing `Content-Type` and `charset=utf-8`).
- Compressed bodies (`Content-Encoding: gzip`, etc.) are rejected with `415 UNSUPPORTED_CONTENT_ENCODING` rather than mutating signed bytes.
- Bodies over 64 KB return `413 PAYLOAD_TOO_LARGE`.
- Duplicate `X-Signature` headers, duplicate `t` / `v1` components, negative/malformed timestamps, and timestamps outside `±PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default `300s`) return `401 INVALID_SIGNATURE`.
- Signatures, secrets, and raw bodies are never logged or returned in error messages.

## 3. Monetary Units & Verification

- `PAYMENT_AMOUNT_UNIT` defaults to `RUPEES` (matching public order totals) and supports `PAISE`.
- Accepts numeric amounts (`530`, `530.25`) or strictly validated decimal strings (`"530"`, `"530.00"`, `"530.25"` in `RUPEES`; positive integer strings in `PAISE`), normalized to integer paise before comparing `orders.total_paise` or `payment_events.amount_paise`.
- **JSON number parsing note**: Standard `JSON.parse()` converts JSON numeric tokens into IEEE-754 numbers before application validation, so lexically distinct numeric JSON tokens that parse to the same JavaScript number (such as `530` and `5.30e2`) cannot be distinguished post-parse; string amounts (`"5.3e2"`) are strictly rejected without scientific notation.
- Normalized paise must equal `orders.total_paise` exactly (the order total is the authoritative external amount); underpayments and overpayments persist an `AMOUNT_MISMATCH` `payment_events` row and return `409 AMOUNT_MISMATCH` without modifying `orders`.
- **Opaque event IDs**: `id` is case-sensitive and must match `^[\x21-\x7E]{1,255}$` with no trimming (leading/trailing whitespace is rejected).
- **Unknown-order & rejected event policy**: `UNKNOWN_ORDER` and `AMOUNT_MISMATCH` events are recorded for audit and cannot be reused later to pay an order (`409 PAYMENT_EVENT_CONFLICT` / `409 DUPLICATE_PAYMENT_EVENT`); a new provider event ID is required. Unauthenticated (`401`) or malformed (`400`) requests that fail before transaction persistence never reserve an event ID.

## 4. Transaction Locking, Idempotency & Replay Protection

All webhook processing runs in a short `prisma.$transaction` following the global lock order `Order (FOR UPDATE) -> PaymentEvent`:

1. Lock the target `orders` row (`FOR UPDATE`). If missing, record `UNKNOWN_ORDER` (or detect duplicate/conflict) and return `404 ORDER_NOT_FOUND`.
2. Insert into `payment_events` with `ON CONFLICT (id) DO NOTHING RETURNING id`.
   - On conflict: inspect existing `payment_events` row. Same `order_ref` + `amount_paise` returns `409 DUPLICATE_PAYMENT_EVENT`; different `order_ref` or `amount_paise` returns `409 PAYMENT_EVENT_CONFLICT`.
   - On insert:
     - `AMOUNT_MISMATCH`: commits audit row, returns `409 AMOUNT_MISMATCH` (reusing that event ID later with a corrected amount returns `409 PAYMENT_EVENT_CONFLICT`; a new event ID can still pay the order).
     - `ALREADY_PAID`: commits audit row without altering `paid_at` or `paid_amount_paise`, returns `409 ALREADY_PAID`.
     - `PROCESSED` / `ORDER_CANCELLED`: updates `orders` (`payment_status = 'SUCCEEDED'`, `paid_at = clock_timestamp()`, `paid_amount_paise = total_paise`) and inserts `PAYMENT_SUCCEEDED` into `order_events`.
3. Successful payment keeps `status = 'PLACED'` (does not auto-accept); if the order was already `CANCELLED`, `tl_guard_order()` sets `refund_status = 'REQUIRED'` without resurrecting the order.

## 5. Environment Configuration, Deployment Checklist & Local Simulator

- `PAYMENT_WEBHOOK_SECRET` (required, non-empty; fail-closed in all environments)
- `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default `300`, integer `1..86400`)
- `PAYMENT_AMOUNT_UNIT` (`RUPEES` | `PAISE`, default `RUPEES`)

**Evaluation Deployment Checklist**:

- Set `ENABLE_EVAL_ACTORS=true` in the deployment environment.
- Set `PAYMENT_WEBHOOK_SECRET` in the deployment environment using the competition-provided test credential (never commit the secret to Git).

Local simulator (Windows CMD, restricted to `127.0.0.1` / `localhost`):

```cmd
npm run payment:simulate -- --order-id <ORDER_UUID> --amount 530
```
