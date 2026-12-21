# Tomato Live — Food Delivery Backend

Competition-grade food delivery backend for **AccioJob India AI Open 2026 Round 2** (Track: Software Engineer — Backend).

## Problem Statement Summary

Build a reliable, concurrency-safe food delivery backend capable of handling high-throughput order creation, real-time rider tracking, queue-driven dispatch with zero double assignments or capacity violations, live SSE updates, signed payment webhooks, and AI-assisted support.

## Technology Stack

### Implemented in Phase 1 (Foundation)

- **Runtime**: Node.js `22.14.0` (NodeNext ESM)
- **Language**: TypeScript (strict mode)
- **HTTP Framework**: Express.js v5
- **Security**: Helmet, JSON body limits, Pino log redaction
- **Validation**: Zod v4
- **Logging**: Pino structured JSON logging
- **Testing**: Vitest + Supertest
- **Code Quality**: ESLint 10 (`typescript-eslint`), Prettier

### Planned for Subsequent Phases

- **Database**: PostgreSQL (port `5433`) via Prisma + targeted raw SQL
- **Cache / GEO / PubSub**: Redis (port `6380`) + Redis GEO
- **Queue / Worker**: BullMQ
- **Real-time**: Server-Sent Events (SSE)
- **API Docs**: OpenAPI at `/docs`
- **Containerization & CI**: Docker Compose, GitHub Actions

## Planned Architecture

Modular monolith with two separate entry points:

1. **API Process** (`src/server.ts`) — handles HTTP requests, validation, auth, SSE streams, and webhook verification.
2. **Background Worker Process** (`src/worker.ts`) — handles asynchronous queue-driven dispatch, rider offer timeouts, and offline detection.

PostgreSQL will own business correctness and transactional invariants; Redis will handle fast geospatial lookups, queue infrastructure, and real-time event distribution.

## Local Installation (Windows CMD)

```cmd
npm install
copy .env.example .env
```

Default environment configuration in `.env`:

```env
NODE_ENV=development
PORT=3001
LOG_LEVEL=info
```

## Available Commands (Windows CMD)

| Command                 | Description                                     |
| ----------------------- | ----------------------------------------------- |
| `npm run dev`           | Start API server in watch mode using `tsx`      |
| `npm run build`         | Compile TypeScript (`src/`) to `dist/`          |
| `npm start`             | Run compiled API server (`node dist/server.js`) |
| `npm run worker`        | Run background worker entry point via `tsx`     |
| `npm run typecheck`     | Type-check `src/` and `tests/` without emitting |
| `npm run lint`          | Run ESLint across the repository                |
| `npm run format`        | Format files with Prettier                      |
| `npm run format:check`  | Check formatting without modifying files        |
| `npm test`              | Run Vitest unit and integration tests           |
| `npm run test:coverage` | Run tests with V8 coverage report               |

## Current Endpoints (Phase 1)

| Method | Path      | Description                                                 |
| ------ | --------- | ----------------------------------------------------------- |
| `GET`  | `/`       | Basic service metadata                                      |
| `GET`  | `/health` | Liveness check (`status`, `service`, `timestamp`, `uptime`) |

## Implementation Progress

- **Phase 1 — Project Foundation**: **Implemented** (strict TypeScript ESM, Zod v4 env validation, Express 5 app/server separation, Pino structured logging with redaction, Helmet, request IDs, centralized error contract, liveness endpoint, worker stub, unit & integration tests).
- **M1 — Auth & RBAC**: Planned
- **M2 — Order State Machine & Idempotency**: Planned
- **M3 — Redis GEO & Offline Detection**: Planned
- **M4 — Queue-Driven Dispatch**: Planned
- **M5 — SSE Live Tracking & ETA**: Planned
- **M6 — Signed Payment Webhooks**: Planned
- **M7 — AI Support Tools**: Planned
