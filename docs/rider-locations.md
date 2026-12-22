# Tomato Live — Rider Locations, Redis GEO & Nearest Search (Phase 6 / 6.1)

## 1. Location Ingestion Endpoint

- **Endpoint**: `POST /api/riders/:id/location`
- **Authentication**: `Authorization: Bearer <rider-jwt>` (only the authenticated `RIDER` matching `:id` may update their location; customers, restaurants, other riders, and admins receive `403 FORBIDDEN`).
- **Request Body**: `{ "lat": 25.61, "lng": 85.12 }` (requires one of `lat`/`latitude` and one of `lng`/`longitude`; rejects conflicting aliases, invalid types, and coordinates outside Redis GEO bounds `lat [-85.05112878, 85.05112878]`, `lng [-180, 180]`).
- **Response (`200 OK`)**:

```json
{
  "rider_id": "11111111-1111-4111-8111-111111111111",
  "online": true,
  "location": { "lat": 25.61, "lng": 85.12 },
  "last_seen_at": "2026-12-22T09:00:00.000Z"
}
```

## 2. Redis Data Model & Atomic Ingestion

All keys share the `{riders}` hash slot (`REDIS_KEY_PREFIX` defaults to `tomato-live`; tests use isolated `tomato-live-test` / `tl-test-*` prefixes, and benchmarks use unique `tl-bench-loc-*` prefixes):

- `<prefix>:{riders}:geo` — Redis GEO sorted set (`GEOADD` with `lng` first, `lat` second). Never expires globally.
- `<prefix>:{riders}:last-seen` — Sorted set with `score = server_time_ms` from Redis `TIME`.
- `<prefix>:{riders}:location:<riderId>` — Hash (`lat`, `lng`, `last_seen_ms`) with per-rider `EXPIRE` (`max(offlineAfterSeconds * 2, 120)`).

Updates execute in **1 Redis round trip** via `UPDATE_LOCATION_LUA` (`EVALSHA` with `NOSCRIPT` fallback to `EVAL`), using Redis `TIME` as the authoritative freshness clock so multiple API instances agree on rider age. Before mutating any key, `UPDATE_LOCATION_LUA` validates all arguments, coordinate bounds, and existing Redis key `TYPE`s so malformed inputs fail before any partial write. Pings are **not** written to PostgreSQL to avoid high-frequency write contention.

## 3. 60-Second Offline Detection & Bounded Stale Cleanup

- A rider is online iff `lastSeenMs <= nowMs` and `nowMs - lastSeenMs < 60,000 ms` (`RIDER_OFFLINE_AFTER_SECONDS=60`). At age `>= 60,000 ms`, the rider is immediately offline at query time even before cleanup runs.
- `CLEANUP_STALE_RIDERS_LUA` atomically scans a bounded batch (`ZRANGEBYSCORE ... LIMIT 0 <batchSize>`), rechecks `ZSCORE`, and removes stale members from the two statically declared index keys (`geo` and `last-seen`) without dynamically constructing keys in Lua. Per-rider `location:<id>` hashes expire naturally via `EXPIRE`, and absent `last-seen` scores immediately mark the rider offline in `getLatestLocationsBatch()`.
- `src/server.ts` starts the unref'd cleanup interval and stops it cleanly during graceful shutdown.

## 4. Nearest Eligible Rider Search & Revalidation (`RiderSearchService`)

- Uses `GEOSEARCH ... FROMLONLAT <lng> <lat> BYRADIUS <km> km ASC WITHDIST COUNT <n>` (never `COUNT ANY`) with **progressive candidate expansion** starting at `max(RIDER_SEARCH_INITIAL_COUNT, limit * 4)` and doubling up to `RIDER_SEARCH_MAX_SCAN_COUNT` (default `10,000`).
- `getLatestLocationsBatch()` and `findRiderCapacities()` execute in bounded chunks (`200` riders per batch).
- **Movement consistency**: Returned `distanceMeters` values are always recomputed via great-circle Haversine (`R = 6,371,000 m`, shortest antimeridian wraparound across `±180°`) from the latest validated Redis coordinates—never combined with stale `GEOSEARCH` distances. Candidates that moved outside `radiusKm` or became stale between `GEOSEARCH` and `getLatestLocationsBatch()` are excluded, and remaining candidates are re-sorted by `(distanceMeters ASC, riderId ASC)`.
- **Exhaustion vs truncation**: `findNearestEligibleRidersWithMeta()` reports `radiusExhausted` and `searchTruncated`; `findNearestEligibleRiders()` throws `503 RIDER_SEARCH_SCAN_LIMIT_REACHED` if the scan budget is reached with 0 eligible candidates before exhausting the radius.
- **Pre-offer revalidation**: `revalidateCandidateForPickup()` re-checks current Redis freshness, Haversine distance against pickup/radius, and PostgreSQL capacity without holding DB locks across Redis. A residual movement race still exists between discovery/revalidation and final PostgreSQL offer creation; Phase 7 will re-lock and verify capacity in PostgreSQL before assigning an order.

## 5. Redis Connection Reliability, Outage & Privacy

- `createRedisClient()` (used by generic `getRedisClient()`) defaults to `enableOfflineQueue: true` and `autoResendUnfulfilledCommands: true` for general infrastructure compatibility.
- `getLocationRedisClient()` explicitly configures `enableOfflineQueue: false`, `autoResendUnfulfilledCommands: false`, `commandTimeout: 2000`, `connectTimeout: 2000`, and `maxRetriesPerRequest: 1`, so Redis outages fail fast with `503 LOCATION_SERVICE_UNAVAILABLE` and never queue or resend stale GPS writes upon reconnection. Note: a client `commandTimeout` bounds caller wait time but does not guarantee Redis did not execute an in-flight command before the socket dropped (ambiguous write outcome).
- `ensureRedisConnected(redis)` serializes concurrent first-use `connect()` calls per client with a bounded timeout and clears rejected promises/listeners cleanly.
- `getLatestLocationsBatch()` and `searchGeoRadius()` propagate Redis command, pipeline, and unexpected-reply errors as `503 LOCATION_SERVICE_UNAVAILABLE` rather than misreporting outages as 0 riders.
- Exact GPS coordinates are never logged at normal log levels.

## 6. Windows CMD Commands

```cmd
npm run test:locations
npm run benchmark:locations
npm run verify:locations
```
