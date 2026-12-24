# Phase 8 — Real-Time Order Tracking (SSE) & Dynamic Delivery ETA

## Endpoint Contract

`GET /api/orders/:id/track`

- **Protocol**: Server-Sent Events (`Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, `Connection: keep-alive`).
- **Authentication**: `Authorization: Bearer <JWT>` header only (no query-parameter JWTs).
- **Authorization Matrix**:
  - Owning `CUSTOMER`: `200` SSE stream
  - `ADMIN`: `200` SSE stream
  - Other `CUSTOMER`: `403 FORBIDDEN`
  - `RIDER`: `403 FORBIDDEN`
  - `RESTAURANT`: `403 FORBIDDEN`
  - Missing/invalid JWT: `401 UNAUTHORIZED`
  - Invalid order UUID: `400 VALIDATION_ERROR`
  - Missing order: `404 ORDER_NOT_FOUND`

## SSE Event Types & Framing

- Initial retry recommendation: `retry: 3000`
- Heartbeat comment every ~15s: `: ping`
- Event types: `snapshot`, `status`, `assigned`, `location`, `eta`, `offline`, `error` (`TOKEN_EXPIRED`).
- Example `location` frame:

```text
id: 469ba47a-2e9f-41f6-940b-d4b855f77905:10
event: location
data: {"order_id":"469ba47a-2e9f-41f6-940b-d4b855f77905","status":"READY","payment_status":"SUCCEEDED","dispatch_state":"ASSIGNED","rider":{"id":"7c5bbdbe-c146-4bf9-8126-28b3888e157f","lat":25.612,"lng":85.12,"last_seen_at":"2026-12-24T12:47:25.985Z","online":true,"location_status":"LIVE"},"eta":{"minutes":14,"estimated_at":"2026-12-24T13:01:25.988Z","confidence":"MEDIUM","method":"PREP_PLUS_DISTANCE"},"version":4,"timestamp":"2026-12-24T12:47:25.988Z"}
```

## Architecture & Recovery

- **Authoritative Sources**: PostgreSQL (`orders`, `restaurants.avg_prep_minutes`, `dispatch_offers` where `status = 'ACCEPTED'`) is authoritative for active order state and assignment; `PENDING` candidate offers are never exposed. Terminal orders (`DELIVERED`, `CANCELLED`) set `rider: null`, never subscribe to live rider channels, and never read Redis rider locations. Redis is authoritative for active rider location and freshness (`RIDER_OFFLINE_AFTER_SECONDS=60`).
- **Cross-Instance Redis Pub/Sub**: Post-commit best-effort notifications publish to `${REDIS_KEY_PREFIX}:track:order:<orderId>` and `${REDIS_KEY_PREFIX}:track:rider:<riderId>`. Each API process maintains **1 shared Redis subscriber** (`TrackingSubscriber`) with reference-counted channels (with async connect/release orphan prevention), **1 shared heartbeat/sweep registry** (`TrackingRegistry`), batched `getOrdersForTrackingBatch` queries (1 DB query per unique order per GPS ping regardless of subscriber count), monotonic `version` & GPS timestamp guards (for both Pub/Sub and periodic/offline snapshot reconciliation), emission-time `jwtExpMs` checks (before initial snapshot, before protected emission, and before flushing queued frames on `drain`), and a bounded critical-frame queue (`4` frames) so backpressure never drops terminal/status/assigned events. When a terminal event (`DELIVERED`/`CANCELLED`) arrives during backpressure, the stream enters `closing`, discards obsolete coalesced GPS frames, releases Redis subscriptions immediately, waits up to `slowConsumerTimeoutMs` (5s) for `drain` to flush the terminal status frame before ending the response, and falls back to forced cleanup + authoritative reconnect snapshot recovery if the network remains blocked.
- **Snapshot-Based Reconnection**: Every connect/reconnect (including `Last-Event-ID` hints) reads authoritative PostgreSQL + Redis state and emits a fresh `snapshot`. Periodic 15s resync and Redis `'ready'` reconnect handlers heal missed Pub/Sub events. `Last-Event-ID` is a hint only—no durable replay of every intermediate event is claimed.
- **Offline vs Redis Outage**: Stale >60s riders emit `offline` with `location_status: "OFFLINE"` and `lat: null, lng: null`. Redis outages yield `location_status: "LOCATION_UNAVAILABLE"` without falsely marking riders offline.
- **Terminal Streams**: `DELIVERED` (`eta.minutes = 0`) and `CANCELLED` (`eta.confidence = "UNAVAILABLE"`) emit their final event, release subscriptions, and close the stream cleanly; clients should not retry after terminal business events.

## Dynamic ETA & EWMA Speed Estimation

- **Formula**: Haversine distance × `ETA_ROAD_FACTOR` (`1.3`) divided by effective speed (`ETA_MIN_SPEED_KMH=8` to `ETA_MAX_SPEED_KMH=40`, default `18 km/h`), smoothed via EWMA (`alpha=0.3`).
- **Outlier Guards**: Ignores zero/negative `dt`, samples older than `120s`, stationary GPS jitter (5-sample bounded window requiring net displacement `>= 25m` and straightness ratio `>= 0.45`), and impossible jumps `>120 km/h`. Speed history is maintained per-rider in bounded process-local memory for tracked streams (resets on API restart or cross-instance reconnect, falling back to `ETA_DEFAULT_SPEED_KMH`). Estimates do not include live road traffic or multi-stop routing.

## Phase 8.1 SSE Benchmark Results (2 Compiled APIs + 1 Worker)

| Stage (`10 orders x N`)     | Sustained (ms) | Ping Rounds |  Deliveries | Loc p50 / p95 (ms) | Missing / Dup / Wrong |
| --------------------------- | -------------: | ----------: | ----------: | -----------------: | --------------------- |
| `10` subscribers (`10x1`)   |          6,616 |           1 |     10 / 10 |      67.71 / 89.60 | 0 / 0 / 0             |
| `50` subscribers (`10x5`)   |          6,620 |           1 |     50 / 50 |      72.04 / 77.93 | 0 / 0 / 0             |
| `100` subscribers (`10x10`) |         60,617 |          12 | 1200 / 1200 |     77.45 / 112.25 | 0 / 0 / 0             |
| `300` subscribers (`10x30`) |         15,625 |           3 |   900 / 900 |    113.81 / 154.73 | 0 / 0 / 0             |

## Local Testing & Streaming Examples

### Windows CMD (`curl -N`)

```cmd
curl -N -H "Authorization: Bearer YOUR_CUSTOMER_JWT" http://127.0.0.1:3001/api/orders/ORDER_UUID/track
```

### Browser Authenticated `fetch` Streaming

```js
const res = await fetch('/api/orders/ORDER_UUID/track', {
  headers: { Authorization: `Bearer ${jwt}`, Accept: 'text/event-stream' },
});
const reader = res.body.getReader();
const decoder = new TextDecoder();
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  console.log(decoder.decode(value, { stream: true }));
}
```

### Verification & Benchmark Commands

```cmd
npm run test:tracking
npm run verify:tracking
npm run benchmark:tracking
```
