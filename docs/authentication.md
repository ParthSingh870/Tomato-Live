# Tomato Live — Authentication, RBAC & Evaluation Actors (Phase 3 / 3.1)

## 1. JWT Authentication Flow

- **Library**: `jose` (`SignJWT` / `jwtVerify`), HS256 with a >= 32-byte `JWT_SECRET`.
- **Required Claims**: `sub` (User UUID), `role` (`CUSTOMER | RESTAURANT | RIDER | ADMIN`), `iss`, `aud`, `jti`, `iat`, `exp` (default `JWT_EXPIRES_IN_SECONDS = 43200`, 12 hours).
- **Middleware (`src/middleware/authenticate.ts`)**:
  - Supports case-insensitive `Bearer` scheme (`Bearer`, `bearer`, `BEARER`) and rejects malformed multi-segment headers.
  - Verifies signature, `HS256` algorithm, expiration, issuer, audience, UUID `sub`, and `role`.
  - Queries PostgreSQL (`users` table) to confirm the user exists and `user.role === claims.role`, attaching `req.user` (`{ id, role, displayName, jti }`).
  - Returns `401 UNAUTHORIZED` / `TOKEN_EXPIRED` / `INVALID_TOKEN` on failure without leaking token contents.

## 2. Role-Based Authorization (`src/middleware/authorize.ts`)

- `requireRoles(...roles)`: returns `401` if unauthenticated, `403 FORBIDDEN` if `req.user.role` is not in `roles`.
- `requireSelfOrAdmin(getTargetUserId)`: allows `ADMIN` or requests where `req.user.id === getTargetUserId(req)`, returning `403 FORBIDDEN` otherwise.

## 3. Credentialed Login & Local Admin Seeding

- `POST /api/auth/login`: verifies email + `scrypt` salted password hash (`timingSafeEqual`), returning `{ token, user: { id, role, display_name } }` or a non-revealing `401 INVALID_CREDENTIALS`.
- `GET /api/auth/me`: returns `{ id, role, display_name }` for the authenticated principal.
- `scripts/seed-admin.ts`: idempotent CLI (`npm run seed:admin`) reading `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` from env, no-op on existing `ADMIN`, explicit failure if an existing non-admin shares the email (never promotes), and blocked in production without `ALLOW_PROD_SEED=true`.

## 4. Evaluation Actor Creation (`POST /api/eval/actors`)

- Controlled by `ENABLE_EVAL_ACTORS` (explicit `'true'`/`'false'`, defaults to `false`, returning `404 NOT_FOUND` when disabled).
- **Compatibility Extension**: `rider_capacity` defaults to `2` when omitted (while invalid explicit capacities are rejected), and harmless unknown metadata keys are stripped while protected identity/role fields (`admins`, `admin`, `isAdmin`, `role`, `roles`, `passwordHash`, `isEval`, `permissions`) are explicitly rejected.
- **Transaction Order**: Request validated -> actor IDs, 2D coordinates, and 3 menu items per restaurant prepared -> JWTs signed in memory -> response validated -> atomic `prisma.$transaction` (`users`, `riders`, `restaurants`, `customers`, `menu_items`) -> tokens returned only after `COMMIT`.
- **2D Geographical Distribution**: Restaurant #1 is placed at `near`; remaining restaurants and all customers are sampled uniformly in a 2 km disk around `near` (with pole cosine guard and coordinate clamping/wrapping).
- **Menu Items & Phase 4 Discovery**: Each evaluation restaurant receives 3 server-controlled `MenuItem` rows (`Veg Thali`: `35000`, `Paneer Roll`: `18000`, `Masala Chai`: `3000` paise). Because `POST /api/eval/actors` does not return menu item IDs, Phase 4 will expose a restaurant menu endpoint (e.g., `GET /api/restaurants/:id/menu`) for discovery.
- **Initial Rider Location**: Riders are created with `reserved = 0`, `active_load = 0`, and are **not** marked online in Redis in Phase 3 (Redis GEO ingestion is deferred to Phase 6).

### Local Loopback Integration Benchmark (`npm run benchmark:eval`, `tomato_live_test`)

_Note: Local loopback integration benchmark on `tomato_live_test` (`100` riders, `10` restaurants, `300` customers, `30` menu items; 1 warm-up + 20 measured runs; nearest-rank `ceil(0.95 * N)` P95) — not a production performance claim._

- **Samples**: `20` (`0` failed)
- **Min**: `284.11 ms`
- **Median**: `350.09 ms`
- **P95**: `409.19 ms`
- **Max**: `438.85 ms`

## 5. OpenAPI Documentation

- `GET /openapi.json`: serves OpenAPI 3.0.3 JSON generated from Zod v4 schemas (`z.toJSONSchema`), using `io: 'input'` for request schemas (so defaulted fields like `rider_capacity` are optional and metadata stripping is reflected accurately) and output semantics for response schemas.
- `GET /docs` / `GET /docs/`: serves Swagger UI with a route-scoped Helmet CSP allowing Swagger UI assets without relaxing global security headers.

## 6. Security Limitations

- Stateless JWTs cannot be individually revoked before expiration without adding a token blocklist in a later phase.
- `POST /api/eval/actors` has no caller authentication when `ENABLE_EVAL_ACTORS=true` (per competition spec) and relies on strict count caps (`EVAL_MAX_RIDERS`, `EVAL_MAX_RESTAURANTS`, `EVAL_MAX_CUSTOMERS`) and disabling the flag outside evaluation.
