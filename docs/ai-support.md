# Phase 9 — AI Customer Support (`POST /api/support/ask`)

## Architecture Overview

`POST /api/support/ask` provides database-grounded AI customer support using the official `@google/genai` SDK (`gemini-3.1-flash-lite`) with native read-only function calling and a deterministic fallback engine.

- **Authentication & Authorization**: `Authorization: Bearer <JWT>` required (`401` on missing/invalid/expired JWT). Only the owning `CUSTOMER` or `ADMIN` is permitted (`403` for unrelated customers, restaurants, and riders; `404` for missing orders). Authorization completes **before** any Gemini call or order context retrieval.
- **Server-Bound Order Identity**: None of the 5 AI tools accept an `order_id` parameter. All tool execution is bound on the server to the authorized `order_id`, preventing prompt-injection cross-order access.

## Read-Only Native Tools

1. `getOrderStatus()` — Authoritative PostgreSQL order lifecycle status, payment status, refund status, and dispatch offer summary.
2. `getRiderLocation()` — Customer-safe rider assignment, online freshness, and approximate distance in km (`approx_distance_km`) via Redis GEO. Never exposes raw GPS coordinates, rider UUIDs, phone numbers, or terminal rider locations (`TERMINAL_HIDDEN`).
3. `getEstimatedArrival()` — Reuses the Phase 8 Haversine + EWMA speed ETA engine (`calculateDynamicEta`).
4. `getOrderTimeline()` — Bounded chronological `OrderEvent` timeline excluding internal actor IDs and private metadata.
5. `getDelayReason()` — Deterministic delay classification (`classifyOrderDelay`).

## Delay Classification Thresholds (`DelayReason`)

| `DelayReason`                 | Condition & Threshold                                                                                                                                                         | Confidence                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `PAYMENT_PENDING`             | `PLACED` + `paymentStatus === 'PENDING'`                                                                                                                                      | `CONFIRMED`                |
| `RESTAURANT_ACCEPTANCE_DELAY` | `PLACED` + `SUCCEEDED` > `5 min` after `paidAt`                                                                                                                               | `CONFIRMED`                |
| `PREPARATION_DELAY`           | `ACCEPTED` > `avgPrepMinutes + 5 min` after `acceptedAt`                                                                                                                      | `CONFIRMED`                |
| `OFFERS_TIMED_OUT`            | `READY` unassigned with expired offers (`CONFIRMED`), or pending offer > `3 min` (`POSSIBLE`)                                                                                 | `CONFIRMED` / `POSSIBLE`   |
| `NO_RIDER_AVAILABLE`          | `READY` unassigned > `2 min`, latest relevant `DISPATCH_WAITING` (`NO_ELIGIBLE_RIDER`, `search_truncated: false`), and retry freshness (`next_dispatch_at` <= `15s` overdue)  | `CONFIRMED`                |
| `RIDER_GPS_STALE`             | Assigned rider `OFFLINE` (`>= 60s` stale; fresh `< 60s`) or `NEVER_RECEIVED` with `assignedAgeMs > 60s` (if `<= 60s` and missing in Redis, returns `UNKNOWN` / `UNAVAILABLE`) | `CONFIRMED`                |
| `RIDER_TO_RESTAURANT_DELAY`   | `READY` with assigned rider > `10 min`                                                                                                                                        | `CONFIRMED`                |
| `IN_TRANSIT_DELAY`            | `PICKED_UP` > `35 min` (`CONFIRMED`) or `eta_minutes > 25` (`POSSIBLE`)                                                                                                       | `CONFIRMED` / `POSSIBLE`   |
| `UNKNOWN`                     | Redis unavailable, truncated search, contention, stalled retry, or missing GPS `<= 60s`                                                                                       | `UNAVAILABLE` / `POSSIBLE` |
| `NONE`                        | Within expected window or terminal (`DELIVERED`, `CANCELLED`)                                                                                                                 | `CONFIRMED`                |

## Timeout, Grounding, Fallback & Rate Limiting

- **Provider Budget**: Configurable `AI_SUPPORT_TIMEOUT_MS=12000`, single-turn native Gemini tool selection (`attempts: 1`, `FunctionCallingConfigMode.ANY`), and server-controlled factual rendering from `SupportOrderFacts`, `SupportRiderLocationFacts`, `SupportEtaFacts`, and `SupportDelayClassification`. No PostgreSQL transactions or row locks are held while waiting for Gemini.
- **Hallucination & Stale-State Guards**: Re-fetches `SupportOrderFacts` after Gemini responds and rebuilds a fresh `SupportRequestFactsContext` so answers always reflect current DB/Redis/clock facts. `buildSupportOrderFingerprint` tracks semantic order/offer/wait changes (ignoring routine `orders.version` increments and normal GPS pings); if a material change occurred mid-flight, discards stale LLM output and renders fresh deterministic fallback.
- **Deterministic Fallback**: Serves real DB/Redis facts (`source: "fallback"`, `model: null`) on `LLM_PROVIDER=disabled`, missing `GEMINI_API_KEY`, `429`, timeout, `5xx`, empty/malformed/ungrounded answers, or Redis rate-limiter outage.
- **Rate Limiting**: Atomic Redis Lua script (`SUPPORT_RATE_LIMIT_LUA`, `INCR` + atomic `EXPIRE` on initial/missing TTL, returning `{ current, ttl }`) per `userId` (`AI_SUPPORT_RATE_LIMIT_MAX=20` per `AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS=60`). Exceeding the limit returns `429 RATE_LIMIT_EXCEEDED` with a `Retry-After` integer header (`>= 1`s) and invokes 0 Gemini calls; Redis outages fail closed on LLM usage and serve deterministic fallback. For safe local rate-limit verification without consuming Gemini quota, use isolated `tomato_live_test` accounts with `LLM_PROVIDER=disabled` or a mocked `SupportLlmClient` (e.g., `npm run test:support`).
- **Structured Grounding & Cancellation**: Single-turn Gemini invocation selects native read-only tools (`FunctionCallingConfigMode.ANY`). The server validates tool calls and arguments (`validateToolArgs`), derives and validates the structured plan (`validateStructuredLlmPlan` / `llmStructuredPlanSchema`), grounds answers in authoritative PostgreSQL/Redis facts, and renders all customer-facing text (`renderAuthoritativeSupportAnswer`), with intent-aware section gating (`shouldIncludePaymentSection` / `shouldIncludeRefundSection`) and multilingual safety checks (`en`, `hi`, `hinglish`). Deterministic fallback (`buildDeterministicFallbackAnswer`) handles provider or validation failures, and one overall `AbortController` (`abortSignal`) cancels Gemini requests on timeout (`AI_SUPPORT_TIMEOUT_MS=12000`).
- **Shared ETA History**: Both `TrackingService` and `SupportService` share `sharedEtaSpeedTracker` within the API process (process-local EWMA history; resets across restarts or separate API instances).
- **Admin Delay Overview**: `GET /api/admin/delays` (`ADMIN` only, bounded `page` & `page_size` up to 50) returns active orders with deterministic `DelayReason`, `confidence`, `evidence`, and page-level `counts_by_reason` (`counts_scope: "page"`), without calling Gemini or mutating orders.
- **SupportLog Policy**: Persists sanitized `question` (stripping JWTs, API keys, emails, phone numbers), `answer`, `source`, `model`, `toolsCalled`, and `latencyMs` to `support_logs`. Logging failures emit a sanitized warning without failing the customer's support response.

## API Example (Windows CMD)

```cmd
curl -X POST http://127.0.0.1:3001/api/support/ask -H "Authorization: Bearer YOUR_CUSTOMER_JWT" -H "Content-Type: application/json" -d "{\"order_id\":\"ORDER_UUID\",\"question\":\"Where is my order?\"}"
```

## Known Limitations

- Controlled provider test doubles are used in `npm run test:support` (`npm test`) so automated unit/integration test runs never depend on live Gemini quota. Live end-to-end Gemini verification was completed separately in local Phase 9C/9C.2 (`verify-ai-support`) and production Phase 10D.5 on commit `7b65733` (`4/4` `source: "llm"` responses on `gemini-3.1-flash-lite`); `source: "llm"` responses remain explicitly distinguished from deterministic `source: "fallback"` responses.
- Multi-language support (`en`, `hi`, `hinglish`) is supported in both `source: "llm"` and deterministic `source: "fallback"` responses (`buildDeterministicFallbackAnswer`).

## Phase 9B.2 & Phase 9C Hardening & Live Verification

- **Authoritative Renderer Completeness**: `renderAuthoritativeSupportAnswer` renders non-empty customer-safe responses for all `factual_sections`, including `TIMELINE` (chronological order events), `DELAY` when `delayReason === 'NONE'` (without promising on-time delivery), `REFUND` on non-cancelled orders, and terminal `DELIVERED`/`CANCELLED` `ETA`/`RIDER` queries. If rendered output is ever empty, `SupportService.askSupport` falls back to `source: "fallback"`.
- **Offer Deadline & Stale GPS Accuracy**: `classifyOrderDelay` checks `latestPendingOffer.expiresAt.getTime() <= nowMs` so expired `PENDING` offers are classified as `OFFERS_TIMED_OUT` (`CONFIRMED`) rather than active offers, and treats `OFFLINE` / `NEVER_RECEIVED` rider location on `PICKED_UP` orders as `RIDER_GPS_STALE`.
- **Extended Sanitization & Hindi Script Intent**: `sanitizeUserQuestion` redacts `lat`/`lng`/`latitude`/`longitude` coordinates, space-separated phone numbers, and street addresses. `classifySupportIntent` supports Devanagari Hindi phrases alongside English and Hinglish.
- **Batched Admin Delay Lookups**: `getAdminDelays` batches unique assigned rider location lookups via `RiderLocationRepository.getLatestLocationsBatch` (single Redis pipeline) with graceful per-order fallback.
- **Live End-to-End Verification (`npm run verify:ai-support`)**: Verified against compiled `dist/server.js` + `dist/worker.js`, `tomato_live_test`, isolated Redis namespace, real BullMQ dispatch, SSE ETA consistency, and live `@google/genai` (`gemini-3.1-flash-lite`) with SDK retries disabled (`retryOptions: { attempts: 1 }`).
- **Architecture**: Gemini interprets the question, selects authorized read-only tools and plans the response. The backend validates the plan and renders customer-visible facts from authoritative order and tracking data.
- **Phase 9C.1 Hardening & Live Campaign Results**:
  - Contextual `sanitizeUserQuestion` preserves ordinary words (`road`, `pin`, `block`, `street`, `sector`, `floor`, `lane`, `house`, `park`) while redacting `House 42`, `Flat 3B`, `Plot 12`, `Sector 5`, `123 Example Street`, 6-digit PIN codes, phones, emails, tokens, and coordinates.
  - Terminal `DELIVERED`/`CANCELLED` rendering produces concise single confirmations without duplicate sentences or unconfirmed refund completion promises; `TIMELINE` maps internal PostgreSQL events to up to 6 customer-friendly milestones (`ORDER_*`/`OFFER_*` hidden); `DELAY` avoids raw `delay.evidence` or infrastructure terminology.
  - Server-detected intent completeness ensures required sections are rendered using real executed read-only tools.
  - Supported languages: English, Roman Hinglish, and Devanagari Hindi input (Hindi-script input may receive Roman Hinglish or English authoritative output).
  - Live campaign (`verify-ai-support-2026-12-25T04-50-29-591Z.json`): `4` support questions sent, `10` provider attempts (`9` ok, `1` `AbortError` at `19151 ms` on AI4 Turn 2 under `AI_SUPPORT_TIMEOUT_MS=20000`), `3` passed (`AI1` `4405 ms`, `AI2` `2198 ms`, `AI3` `5786 ms` matching SSE ETA `8` min), `1` failed (`AI4` served grounded `fallback` after `62506 ms` real GPS inactivity with `RIDER_GPS_STALE`), `2` `NOT_RUN` (`AI5`, `AI6`), `0` unauthorized provider calls across all auth/RBAC checks, controlled `LLM_PROVIDER=disabled` fallback passed, `0` cleanup errors.
  - Phase 9C.2 targeted recovery (`verify-ai-support-recovery-2026-12-25T05-15-14-776Z.json`, `--scenarios AI4,AI5,AI6`): `3` support questions sent, `8` provider generation attempts (`7` ok, `1` `PROVIDER_TIMEOUT` on AI4 Turn 3 at `17378 ms` under `AI_SUPPORT_TIMEOUT_MS=20000`), `2` passed (`AI5` `1876 ms`, `AI6` `17182 ms` Devanagari Hindi input), `1` failed (`AI4` served grounded `fallback` after `62502 ms` real GPS inactivity with `RIDER_GPS_STALE`), `accounting_valid: true`, `quota_exhausted: false`, `0` cleanup errors. Combined across both separate runs, `AI1`, `AI2`, `AI3`, `AI5`, and `AI6` passed live LLM grounding while `AI4` exercised real 62s+ GPS inactivity with deterministic fallback on provider timeout.
