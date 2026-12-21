# Technical Decision Log — Tomato Live

## Phase 1: Project Foundation

### 1. NodeNext ESM + Strict TypeScript

- **Decision**: Use `"type": "module"` in `package.json` with `"module": "NodeNext"` and `"moduleResolution": "NodeNext"` in `tsconfig.json`, plus `strict: true`, `noUncheckedIndexedAccess: true`, and `exactOptionalPropertyTypes: true`.
- **Reason**: Matches Node.js 22 native ESM execution and catches nullability/index edge cases at compile time.

### 2. Zod v4 for Environment Validation

- **Decision**: Use `zod@^4.6.7` and Node.js 22 native `process.loadEnvFile()`.
- **Reason**: Avoids the high-severity advisory reported on `zod@3.25.76` and loads `.env` natively while preserving `process.env` precedence.

### 3. Separate Express App Factory and Server Entry Point

- **Decision**: Separate `createApp()` in `src/app.ts` from `app.listen()` in `src/server.ts`.
- **Reason**: Enables deterministic Supertest integration tests without binding TCP ports or opening database/Redis connections during app construction.

### 4. Route-Specific Raw Body Preparation for Future Webhooks

- **Decision**: Mount `express.raw({ type: 'application/json', limit: '64kb' })` strictly on `POST /api/payments/webhook` before global `express.json({ limit: '100kb' })`.
- **Reason**: Signed payment webhook verification (Phase M6) requires exact unparsed bytes while avoiding raw `Buffer` retention on unrelated endpoints.

### 5. Pino Structured Logging with Explicit Redaction & Service Naming

- **Decision**: Support configurable `service` in `createLogger()` (`tomato-live-api` vs. `tomato-live-worker`) with `REDACTED_PATHS` censoring sensitive headers and fields.
- **Reason**: Ensures every log entry has a single `service` key and prevents credential leakage.

---

## Phase 2A: Local Infrastructure Foundation

### 6. PostgreSQL as Source of Truth

- **Decision**: Use PostgreSQL 16 (`postgres:16-alpine` on host port `5433`) via Prisma 7 + `@prisma/adapter-pg` (`pg.Pool`).
- **Reason**: Relational ACID transactions, row-level locking, and unique constraints are required in later phases to guarantee zero double assignments and zero rider capacity violations.

### 7. Redis 7.4 for Fast Geospatial Operations & Queues

- **Decision**: Use Redis 7.4 (`redis:7.4-alpine` on host port `6380`) with AOF persistence (`--appendonly yes`) and `--maxmemory-policy noeviction`.
- **Reason**: Redis GEO (`GEOADD`/`GEOSEARCH`) provides sub-millisecond nearby-rider lookups, and `noeviction` is required by BullMQ so queued jobs and locks are never silently evicted under memory pressure.

### 8. Connection Reuse & Bounded Timeouts

- **Decision**: Use lazy singletons (`getPrismaClient()`, `getRedisClient()`) with bounded pool/command timeouts (`2000ms`–`5000ms`), `maxRetriesPerRequest: 1`, and error listeners.
- **Reason**: Creating a new pool or Redis socket per HTTP request exhausts file descriptors and connections under load; bounded timeouts prevent dependency outages from hanging HTTP requests indefinitely.

### 9. Future Dedicated Redis Connections Strategy

- **Decision**: Keep a single application Redis connection for Phase 2A, while exposing `createRedisClient()` for future dedicated connections.
- **Reason**: In future phases, BullMQ workers require `maxRetriesPerRequest: null` (blocking commands), and Redis Pub/Sub subscribers enter subscriber mode and cannot run regular `GET`/`GEO` commands on the same socket.

### 10. Liveness (`/health`) vs. Readiness (`/ready`)

- **Decision**: Keep `GET /health` dependency-free (`200` when process is alive) and add `GET /ready` running concurrent bounded checks against PostgreSQL and Redis (`200` or `503`).
- **Reason**: Prevents orchestrators from killing and restarting a healthy API process during a transient database or Redis outage while still stopping traffic routing to unready instances.

### 11. Prisma 7 Configuration & TypeScript Compatibility Fixes

- **Encountered Issues & Fixes**:
  - `prisma@latest` resolved to `8.0.0-rc.45`; pinned `prisma@7.10.1`, `@prisma/client@7.10.1`, and `@prisma/adapter-pg@7.10.1` to align on stable v7.
  - `ioredis` `RedisOptions` conflicted with `exactOptionalPropertyTypes: true`; fixed by passing the options literal directly to `new Redis(url, { ... })`.
  - `npm audit` (full) flagged `effect <=3.22.0` (GHSA-7589-6fvf-x4pw) inside `@prisma/config@7.10.1` (dev-only CLI), while production dependencies (`npm audit --omit=dev`) had 0 vulnerabilities.
  - **Resolution**: Added a narrowly scoped `overrides` entry in `package.json` (`"@prisma/config": { "effect": "3.22.1" }`) because `7.10.1` is the latest stable Prisma 7 release and no official Prisma 7 patch updates `effect` yet.
  - **Removal Condition**: Remove this override once an official stable `prisma` / `@prisma/config` release ships with `effect >= 3.22.1`.
