# Technical Decision Log — Tomato Live

## Phase 1: Project Foundation

### 1. NodeNext ESM + Strict TypeScript

- **Decision**: Use `"type": "module"` in `package.json` with `"module": "NodeNext"` and `"moduleResolution": "NodeNext"` in `tsconfig.json`, plus `strict: true`, `noUncheckedIndexedAccess: true`, and `exactOptionalPropertyTypes: true`.
- **Reason**: Matches Node.js 22 native ESM execution, catches nullability/index edge cases at compile time, and ensures compiled output in `dist/` runs directly with `node dist/server.js`.
- **Split Config**: `tsconfig.json` (`noEmit: true`) type-checks both `src/` and `tests/`, while `tsconfig.build.json` compiles only `src/` into `dist/`.

### 2. Zod v4 for Environment Validation

- **Decision**: Use `zod@^4.6.7` instead of Zod v3.
- **Reason**: Avoids the high-severity advisory reported on `zod@3.25.76` while providing strict runtime validation for `NODE_ENV`, `PORT` (strict integer check `1..65535`), and `LOG_LEVEL`.

### 3. Separate Express App Factory and Server Entry Point

- **Decision**: Separate `createApp()` in `src/app.ts` from `app.listen()` and signal handling in `src/server.ts`.
- **Reason**: Enables fast, deterministic Supertest integration tests against real Express middleware without binding TCP ports or leaking open handles.

### 4. Route-Specific Raw Body Preparation for Future Webhooks

- **Decision**: Mount `express.raw({ type: 'application/json', limit: '64kb' })` on `/webhooks` before the global `express.json({ limit: '100kb' })` middleware.
- **Reason**: Signed payment webhook verification (Phase M6) requires the exact unparsed raw request body. Scoping raw parsing to `/webhooks` avoids retaining raw `Buffer` copies in memory for unrelated API requests.

### 5. Pino Structured Logging with Explicit Redaction

- **Decision**: Use `pino` with a central `REDACTED_PATHS` list censoring `authorization`, `cookie`, `x-api-key`, `x-webhook-signature`, `password`, `token`, `secret`, and `apiKey` to `[REDACTED]`.
- **Reason**: Prevents accidental credential leakage in structured logs while keeping request metadata (`request_id`, `method`, `path`, `status_code`, `duration_ms`) observable.

### 6. Consistent Error Response Contract

- **Decision**: Standardize all error responses to `{ error: { code, message, request_id, details? } }` and hide internal error messages/details when `NODE_ENV=production`.
- **Reason**: Gives clients and automated tests a predictable contract and prevents leaking internal stack traces or infrastructure details in production.
