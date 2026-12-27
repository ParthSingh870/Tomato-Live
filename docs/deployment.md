# Tomato Live — Production Deployment Guide (Railway)

## 1. Production Docker Build

The repository includes a multi-stage [Dockerfile](../Dockerfile) based on `node:22-bookworm-slim` and [.dockerignore](../.dockerignore):

- **Builder stage**: Installs dependencies with `npm ci` (using a build-only placeholder `DATABASE_URL` for `postinstall: prisma generate`), then runs `npm run build` (`prisma generate && tsc -p tsconfig.build.json`).
- **Production dependencies stage**: Runs `npm ci --omit=dev` (including `prisma` CLI from `dependencies` so `prisma migrate deploy` runs offline without network package downloads at startup).
- **Runner stage**: Copies `node_modules`, `dist/`, `prisma/`, `prisma.config.ts`, and `package.json`, sets `NODE_ENV=production`, switches to non-root user `node`, and defaults to `CMD ["node", "dist/server.js"]`.

## 2. Production Commands

- **Build**: `docker build -t tomato-live-prod .` (or Railway Dockerfile builder)
- **Migration pre-deploy**: `./node_modules/.bin/prisma migrate deploy` (or `npx prisma migrate deploy`)
- **API start**: `node dist/server.js` (`npm start`) — binds dynamically on `0.0.0.0:$PORT`
- **Worker start**: `node dist/worker.js` (`npm run worker:start`)

> Never run migrations inside every API/worker startup; run `prisma migrate deploy` once per release as a pre-deploy command.

## 3. Railway Service Topology

Deploy **four** services in one Railway project using the same GitHub repository:

1. **API Service** (Public HTTPS):
   - Start command: `node dist/server.js`
   - Pre-deploy command: `./node_modules/.bin/prisma migrate deploy`
   - Healthcheck path: `/ready` (returns `200` when PostgreSQL and Redis are healthy; `/health` is liveness-only)
2. **Worker Service** (Private, always-running):
   - Start command: `node dist/worker.js`
   - No public domain and **no** HTTP healthcheck (worker does not expose an HTTP server)
   - Runs BullMQ `tl-dispatch` worker (`DISPATCH_WORKER_CONCURRENCY`) and 1s PostgreSQL `DispatchReconciler`
3. **PostgreSQL 16** (Railway managed PostgreSQL with persistent volume)
4. **Redis 7.4** (Railway managed Redis with verified persistence settings and `maxmemory-policy noeviction`)

> Do **not** use a shared `railway.json` that forces the same start command or HTTP healthcheck path onto both API and Worker services; configure each service independently in the Railway dashboard.

## 4. Environment Variables (Names Only)

### Required (API & Worker)

- `NODE_ENV=production`
- `DATABASE_URL` (PostgreSQL connection string; supports encoded credentials and `sslmode=...`)
- `REDIS_URL` (`redis://` or `rediss://`; supports embedded URL auth and encoded passwords)
- `JWT_SECRET` (minimum 32 characters; placeholder/repeated secrets are rejected in `NODE_ENV=production`)
- `PAYMENT_WEBHOOK_SECRET` (non-empty; placeholder/repeated secrets are rejected in `NODE_ENV=production`)
- `PORT` (injected by Railway for the API service; defaults to `3001`)

### Optional & Safe Production Defaults

- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `REDIS_PASSWORD` (optional; only needed for local `compose.yaml`)
- `DATABASE_POOL_MAX` (default `10`; set `5` per service on constrained DB tiers)
- `LOG_LEVEL` (default `info`)
- `ENABLE_EVAL_ACTORS` (default `false`; set `true` only during competition evaluation)
- `LLM_PROVIDER` (`gemini` | `disabled`, default `gemini`)
- `GEMINI_API_KEY` (optional; deterministic grounded fallback activates if unset or `disabled`)
- `GEMINI_MODEL` (default `gemini-3.1-flash-lite`)
- `AI_SUPPORT_TIMEOUT_MS` (`12000`), `AI_SUPPORT_RATE_LIMIT_MAX` (`20`), `AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS` (`60`)

## 5. Connection Limits & Redis Eviction Policy

- **PostgreSQL**: Each process opens a `pg.Pool` capped at `DATABASE_POOL_MAX` (default `10`, recommended `5` per service = `10` combined API + Worker, plus `1`–`2` transient connections during pre-deploy migrations).
- **Redis**: API + Worker combined maintain ~`7` persistent Redis clients (general cache/rate-limit, rider GEO/location, BullMQ producer, BullMQ blocking worker, SSE Pub/Sub subscriber).
- **Redis Eviction Policy**: Provision Redis with **`maxmemory-policy noeviction`**. Local Docker Compose enables AOF persistence (`--appendonly yes`); the recorded Railway deployment used `noeviction` and RDB snapshots with AOF disabled. Evicting keys under memory pressure can corrupt BullMQ job locks or drop active rider GEO/location state.

## 6. SSE Reconnect, Graceful Shutdown & Rollback

- **SSE**: `GET /api/orders/:id/track` sets `X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`, `retry: 3000`, and `15s` `: ping` heartbeats. Clients reconnecting with `Last-Event-ID` receive an authoritative PostgreSQL snapshot.
- **Graceful Shutdown**: Both `dist/server.js` and `dist/worker.js` handle `SIGTERM`/`SIGINT` cleanly (closing HTTP server, BullMQ worker/reconciler within bounded timeouts, PostgreSQL pools, and Redis clients).
- **Migration Rollback**: Prisma migrations are forward-only (`prisma/migrations/*`). Take a database snapshot before `prisma migrate deploy` and roll back via snapshot restore or a new corrective migration rather than editing applied migrations.

## 7. Local Production Container Verification

Run `npm run verify:prod-containers` using [compose.production-test.yaml](../compose.production-test.yaml) to build the production image, deploy migrations to a fresh isolated database, verify all 25 E2E checks + worker/API/Redis restart recovery + `SIGTERM` shutdown, and clean up isolated test volumes.
