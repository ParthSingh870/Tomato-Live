import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Redis } from 'ioredis';
import { Client } from 'pg';
import type { OrderStatus, PaymentStatus, RefundStatus } from '../src/generated/prisma/client.js';
import type { EvalActorsResponse } from '../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../src/modules/orders/order.schemas.js';
import type {
  SupportAskResponse,
  SupportToolCallMetric,
} from '../src/modules/support/support.types.js';
import { assertAllInvariantsHold } from '../tests/database/helpers/invariants.js';
import {
  getVerifiedTestDatabaseUrl,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
} from '../tests/database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  removeIsolatedRedisNamespaceKeys,
} from '../tests/database/helpers/test-redis.js';
import {
  evaluateAiSupportVerification,
  evaluateRecoveryVerification,
  type EvaluatedScenarioInput,
  type ProviderErrorCategory,
  type RawResponseFacts,
} from './verify-ai-support-evaluator.js';

const FULL_MAX_QUESTIONS = 6;
const FULL_MAX_ATTEMPTS = 12;
const RECOVERY_MAX_QUESTIONS = 3;
const RECOVERY_MAX_ATTEMPTS = 9;
const GPS_INACTIVITY_WAIT_MS = 62_500;
const ALL_SCENARIOS = ['AI1', 'AI2', 'AI3', 'AI4', 'AI5', 'AI6'] as const;

export type ScenarioId = (typeof ALL_SCENARIOS)[number];

interface VerifyAttemptEvent {
  attempt: number;
  turn: number;
  scenario_id?: string;
  latency_ms: number;
  status: 'ok' | 'error';
  error_category: ProviderErrorCategory | null;
  http_status: number | null;
  prompt_tokens: number | null;
  candidates_tokens: number | null;
  total_tokens: number | null;
}

interface VerifyStatsFile {
  attempts: number;
  max_attempts: number;
  budget_exceeded: boolean;
  events: VerifyAttemptEvent[];
}

export function parseRequestedScenarios(argv: string[]): {
  mode: 'full' | 'recovery';
  requested: ScenarioId[];
} {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--scenarios' && argv[i + 1]) {
      raw = argv[i + 1];
      break;
    }
    if (arg.startsWith('--scenarios=')) {
      raw = arg.slice('--scenarios='.length);
      break;
    }
  }
  if (!raw) {
    return { mode: 'full', requested: [...ALL_SCENARIOS] };
  }
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
  const valid = new Set<string>(ALL_SCENARIOS);
  const requested: ScenarioId[] = [];
  for (const t of tokens) {
    if (!valid.has(t)) {
      throw new Error(`Invalid scenario ID in --scenarios: ${t}`);
    }
    if (!requested.includes(t as ScenarioId)) {
      requested.push(t as ScenarioId);
    }
  }
  if (requested.length === 0) {
    throw new Error('At least one scenario ID must be provided with --scenarios');
  }
  return { mode: 'recovery', requested };
}

function loadEnvDefaults(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    if (
      (k === 'DATABASE_URL' ||
        k === 'TEST_DATABASE_URL' ||
        k === 'REDIS_PASSWORD' ||
        k === 'REDIS_URL' ||
        k === 'LLM_PROVIDER' ||
        k === 'GEMINI_API_KEY' ||
        k === 'GEMINI_MODEL') &&
      process.env[k] === undefined
    ) {
      process.env[k] = t.slice(eq + 1).trim();
    }
  }
}

function signWebhook(rawBody: string, secret: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

async function waitForReady(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/ready`);
      await res.text();
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server at ${baseUrl} did not become ready within ${String(timeoutMs)}ms`);
}

async function stopChild(
  child: ChildProcess | null,
  label: string,
  errors: string[],
): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill('SIGTERM');
    await new Promise<void>((resolveStop) => {
      const t = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        resolveStop();
      }, 8_000);
      t.unref();
      child.once('exit', () => {
        clearTimeout(t);
        resolveStop();
      });
    });
  } catch (err) {
    errors.push(`stopChild(${label}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function apiJson(
  baseUrl: string,
  path: string,
  init: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {
    ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    ...(init.headers ?? {}),
  };
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined
      ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }
      : {}),
  });
  const text = await res.text();
  const parsed: unknown = text.length > 0 ? JSON.parse(text) : null;
  return { status: res.status, body: parsed };
}

function assertStatus(status: number, expected: number, label: string): void {
  if (status !== expected) {
    throw new Error(`${label} expected HTTP ${String(expected)}, got ${String(status)}`);
  }
}

async function fetchSingleSseEta(
  baseUrl: string,
  orderId: string,
  token: string,
): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 5_000);
  try {
    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame
          .split(/\r?\n/)
          .find((line) => line.startsWith('data:'))
          ?.slice(5)
          .trim();
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine) as { eta?: { minutes?: number | null } };
        if (payload.eta) {
          await reader.cancel();
          return payload.eta.minutes ?? null;
        }
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function readStatsFile(statsPath: string, maxAttempts: number): VerifyStatsFile {
  if (!existsSync(statsPath)) {
    return {
      attempts: 0,
      max_attempts: maxAttempts,
      budget_exceeded: false,
      events: [],
    };
  }
  return JSON.parse(readFileSync(statsPath, 'utf8')) as VerifyStatsFile;
}

async function getDevOrderCount(devDbUrl: string | undefined): Promise<number | null> {
  if (!devDbUrl) return null;
  const client = new Client({ connectionString: devDbUrl });
  try {
    await client.connect();
    const r = await client.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM orders');
    return Number(r.rows[0]?.cnt ?? '0');
  } catch {
    return null;
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function runVerification(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadEnvDefaults();
  const { mode, requested } = parseRequestedScenarios(argv);
  const maxQuestions = mode === 'recovery' ? RECOVERY_MAX_QUESTIONS : FULL_MAX_QUESTIONS;
  const maxAttempts = mode === 'recovery' ? RECOVERY_MAX_ATTEMPTS : FULL_MAX_ATTEMPTS;

  const apiKey = process.env['GEMINI_API_KEY'] ?? '';
  const llmProvider = process.env['LLM_PROVIDER'] ?? 'disabled';
  const geminiModel = process.env['GEMINI_MODEL'] ?? 'gemini-3.1-flash-lite';
  if (!apiKey || llmProvider !== 'gemini') {
    throw new Error('GEMINI_API_KEY and LLM_PROVIDER=gemini must be configured in .env');
  }

  const distServer = resolve(process.cwd(), 'dist/server.js');
  const distWorker = resolve(process.cwd(), 'dist/worker.js');
  if (!existsSync(distServer) || !existsSync(distWorker)) {
    throw new Error(
      'Compiled dist/server.js and dist/worker.js are required; run npm run build first',
    );
  }

  const devDbUrl = process.env['DATABASE_URL'];
  const devOrderCountBefore = await getDevOrderCount(devDbUrl);
  const testDbUrl = getVerifiedTestDatabaseUrl();
  const testRedis = getVerifiedTestRedisConfig();
  const prefix = `tl-test-aisupport-${randomUUID().slice(0, 8)}`;
  const primaryPort = '3098';
  const fallbackPort = '3099';
  const primaryUrl = `http://127.0.0.1:${primaryPort}`;
  const fallbackUrl = `http://127.0.0.1:${fallbackPort}`;
  const webhookSecret = 'phase9c_webhook_secret_1234567890123456';
  const jwtSecret = 'phase9c_test_jwt_secret_1234567890123456';

  const outDir = resolve(process.cwd(), 'tmp/ai-support');
  mkdirSync(outDir, { recursive: true });
  const statsPath = resolve(outDir, `provider-stats-${randomUUID().slice(0, 8)}.json`);

  process.env['DATABASE_URL'] = testDbUrl;
  process.env['TEST_DATABASE_URL'] = testDbUrl;
  process.env['JWT_SECRET'] = jwtSecret;

  const { closePrismaClient, getPrismaClient } =
    await import('../src/infrastructure/database/prisma.js');
  const { createJwtService } = await import('../src/modules/auth/jwt.service.js');

  const redisPassword = process.env['REDIS_PASSWORD'];
  const dbClient = await openTestClient();
  const redisClient = new Redis(testRedis.url, {
    ...(redisPassword ? { password: redisPassword } : {}),
    maxRetriesPerRequest: 2,
  });

  let apiChild: ChildProcess | null = null;
  let workerChild: ChildProcess | null = null;
  let fallbackApiChild: ChildProcess | null = null;
  let stoppingChildren = false;
  const unexpectedChildExits: string[] = [];
  const cleanupErrors: string[] = [];

  const scenarioInputs: EvaluatedScenarioInput[] = [];
  const annotatedEvents: VerifyAttemptEvent[] = [];
  const scenarioDisplay: Array<{
    id: string;
    sanitized_question: string;
    answer: string;
    source: string;
    model: string | null;
    latency_ms: number;
    error_categories: ProviderErrorCategory[];
    tools_called: SupportToolCallMetric[];
    facts: RawResponseFacts | null;
  }> = [];

  let supportQuestionCount = 0;
  let quotaExhausted = false;
  let dbInvariantsPassed = false;
  let actualGpsInactivityMs = 0;
  let sseEtaCaptured: number | null = null;
  let authChecksResult = {
    unauthenticated_status: 0,
    other_customer_status: 0,
    rider_forbidden_status: 0,
    restaurant_forbidden_status: 0,
    missing_order_status: 0,
    invalid_body_status: 0,
    customer_admin_delays_status: 0,
    admin_delays_status: 0,
    provider_attempts_during_auth_checks: -1,
  };
  let fallbackResult = {
    status_code: 0,
    source: '',
    model: null as string | null,
    answer_non_empty: false,
    facts_match_db: false,
    answer: '',
  };

  try {
    await verifyPrismaAndPgUseSameTestDb(getPrismaClient(), dbClient);
    await truncateTestTables(dbClient);
    await removeIsolatedRedisNamespaceKeys(redisClient, prefix);

    const commonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'silent',
      DATABASE_URL: testDbUrl,
      REDIS_URL: testRedis.url,
      ...(redisPassword ? { REDIS_PASSWORD: redisPassword } : {}),
      REDIS_KEY_PREFIX: prefix,
      JWT_SECRET: jwtSecret,
      PAYMENT_WEBHOOK_SECRET: webhookSecret,
      ENABLE_EVAL_ACTORS: 'true',
      AI_SUPPORT_TIMEOUT_MS: '20000',
      AI_SUPPORT_RATE_LIMIT_MAX: '30',
      GEMINI_MODEL: geminiModel,
      GEMINI_API_KEY: apiKey,
    };

    let apiStderr = '';
    apiChild = spawn(process.execPath, [distServer], {
      env: {
        ...commonEnv,
        PORT: primaryPort,
        LLM_PROVIDER: 'gemini',
        AI_SUPPORT_VERIFY_STATS_FILE: statsPath,
        AI_SUPPORT_VERIFY_MAX_ATTEMPTS: String(maxAttempts),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    apiChild.stderr?.on('data', (chunk: Buffer) => {
      apiStderr += chunk.toString('utf8');
    });
    apiChild.on('exit', (code, signal) => {
      if (!stoppingChildren) {
        unexpectedChildExits.push(
          `primaryApi exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
      }
    });

    workerChild = spawn(process.execPath, [distWorker], {
      env: { ...commonEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    workerChild.on('exit', (code, signal) => {
      if (!stoppingChildren) {
        unexpectedChildExits.push(
          `worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
      }
    });

    try {
      await waitForReady(primaryUrl, 20_000);
    } catch (err) {
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} (exit=${String(apiChild.exitCode)}, stderr=${apiStderr.slice(0, 400)})`,
        { cause: err },
      );
    }

    const evalRes = await apiJson(primaryUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 2, restaurants: 1, customers: 2, near: { lat: 25.61, lng: 85.12 } },
    });
    assertStatus(evalRes.status, 201, 'POST /api/eval/actors');
    const evalBody = evalRes.body as EvalActorsResponse;
    const customer1 = evalBody.customers[0];
    const customer2 = evalBody.customers[1];
    const restaurant = evalBody.restaurants[0];
    const rider1 = evalBody.riders[0];
    if (!customer1 || !customer2 || !restaurant || !rider1) {
      throw new Error('Missing seeded evaluation actors');
    }
    const customer1Token = customer1.token;

    const adminId = randomUUID();
    await dbClient.query(
      `INSERT INTO users (id, role, email, password_hash, display_name, is_eval)
       VALUES ($1::uuid, 'ADMIN', $2, 'test-hash', 'Phase9C2 Admin', FALSE)`,
      [adminId, `admin-${adminId}@example.com`],
    );
    const adminToken = await createJwtService({ secret: jwtSecret }).signToken({
      sub: adminId,
      role: 'ADMIN',
    });

    const menuRes = await apiJson(primaryUrl, `/api/restaurants/${restaurant.id}/menu`, {
      token: customer1Token,
    });
    assertStatus(menuRes.status, 200, 'GET /api/restaurants/:id/menu');
    const itemId = (menuRes.body as { items: Array<{ id: string }> }).items[0]?.id;
    if (!itemId) throw new Error('Missing menu item');

    const want = (id: ScenarioId) => requested.includes(id);

    async function askLiveScenario(params: {
      id: ScenarioId;
      orderId: string;
      question: string;
      expectedFacts: EvaluatedScenarioInput['expected_facts'];
      etaMatchesSse?: boolean;
      verifySanitized?: boolean;
    }): Promise<SupportAskResponse | null> {
      const statsBefore = readStatsFile(statsPath, maxAttempts);
      if (
        statsBefore.attempts >= maxAttempts ||
        statsBefore.budget_exceeded ||
        quotaExhausted ||
        supportQuestionCount >= maxQuestions
      ) {
        scenarioInputs.push({
          id: params.id,
          executed: false,
          status_code: 0,
          source: 'not_run',
          model: null,
          answer: '',
          tools_called: [],
          facts: null,
          expected_facts: params.expectedFacts,
          support_log_found: false,
          support_log_sanitized: false,
        });
        return null;
      }

      const beforeEventsCount = statsBefore.events.length;
      supportQuestionCount += 1;
      const t0 = performance.now();
      const res = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        token: customer1Token,
        body: { order_id: params.orderId, question: params.question },
      });
      const latencyMs = Math.round(performance.now() - t0);

      const rawObj =
        res.body !== null && typeof res.body === 'object' && !Array.isArray(res.body)
          ? (res.body as Partial<SupportAskResponse>)
          : null;
      const answerStr = rawObj && typeof rawObj.answer === 'string' ? rawObj.answer : '';
      const sourceStr = rawObj && typeof rawObj.source === 'string' ? rawObj.source : 'unknown';
      const modelStr = rawObj && typeof rawObj.model === 'string' ? rawObj.model : null;
      const toolsArr = rawObj && Array.isArray(rawObj.tools_called) ? rawObj.tools_called : [];
      const actualFacts: RawResponseFacts | null =
        rawObj?.facts !== undefined && typeof rawObj.facts === 'object' ? rawObj.facts : null;

      const statsAfter = readStatsFile(statsPath, maxAttempts);
      const scenarioEvents = statsAfter.events.slice(beforeEventsCount).map((ev) => ({
        ...ev,
        scenario_id: params.id,
      }));
      annotatedEvents.push(...scenarioEvents);

      const errCategories = scenarioEvents
        .map((e) => e.error_category)
        .filter((c): c is ProviderErrorCategory => c !== null);
      if (
        errCategories.includes('PROVIDER_QUOTA_EXHAUSTED') ||
        errCategories.includes('PROVIDER_RATE_LIMITED')
      ) {
        quotaExhausted = true;
      }

      const dbOrderRes = await dbClient.query<{
        status: OrderStatus;
        payment_status: PaymentStatus;
        refund_status: RefundStatus;
      }>(
        `SELECT status::text AS status, payment_status::text AS payment_status, refund_status::text AS refund_status
         FROM orders WHERE id = $1::uuid`,
        [params.orderId],
      );
      const dbOrderRow = dbOrderRes.rows[0];

      const logRow = await dbClient.query<{ question: string; answer: string }>(
        `SELECT question, answer FROM support_logs
         WHERE order_id = $1::uuid AND answer = $2
         ORDER BY created_at DESC LIMIT 1`,
        [params.orderId, answerStr],
      );
      const storedQ = logRow.rows[0]?.question ?? '';
      const logFound = logRow.rows.length === 1;
      const logSanitized = params.verifySanitized
        ? logFound &&
          !storedQ.includes('98765 43210') &&
          !storedQ.includes('123 Example Street') &&
          !storedQ.includes('House 42') &&
          !storedQ.includes('Sector 5') &&
          !storedQ.includes('800001') &&
          !storedQ.includes('25.6100')
        : logFound;

      scenarioInputs.push({
        id: params.id,
        executed: true,
        status_code: res.status,
        source: sourceStr,
        model: modelStr,
        answer: answerStr,
        tools_called: toolsArr,
        facts: actualFacts,
        expected_facts: params.expectedFacts,
        ...(dbOrderRow
          ? {
              db_facts: {
                status: dbOrderRow.status,
                payment_status: dbOrderRow.payment_status,
                refund_status: dbOrderRow.refund_status,
              },
            }
          : {}),
        ...(params.etaMatchesSse !== undefined ? { eta_matches_sse: params.etaMatchesSse } : {}),
        support_log_found: logFound,
        support_log_sanitized: logSanitized,
      });

      scenarioDisplay.push({
        id: params.id,
        sanitized_question: storedQ || '[NO_LOG]',
        answer: answerStr,
        source: sourceStr,
        model: modelStr,
        latency_ms: latencyMs,
        error_categories: errCategories,
        tools_called: toolsArr,
        facts: actualFacts,
      });

      return (rawObj as SupportAskResponse | null) ?? null;
    }

    // Order 1 creation (needed for AI1..AI5 and fallback)
    const order1Res = await apiJson(primaryUrl, '/api/orders', {
      method: 'POST',
      token: customer1Token,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 2 }] },
    });
    assertStatus(order1Res.status, 201, 'POST /api/orders (order1)');
    const order1 = order1Res.body as OrderResponse;

    if (want('AI1')) {
      await askLiveScenario({
        id: 'AI1',
        orderId: order1.id,
        question: 'Has my order been paid and accepted by the restaurant?',
        expectedFacts: {
          status: 'PLACED',
          payment_status: 'PENDING',
          refund_status: 'NONE',
          delay_reason: 'PAYMENT_PENDING',
        },
      });
    }

    // Rider online + Pay 1 + Accept + Ready
    const locInit = await apiJson(primaryUrl, `/api/riders/${rider1.id}/location`, {
      method: 'POST',
      token: rider1.token,
      body: { lat: 25.6105, lng: 85.1205 },
    });
    assertStatus(locInit.status, 200, 'POST /api/riders/:id/location (init)');

    const pay1Body = JSON.stringify({
      id: `evt_9c2_1_${order1.id}`,
      type: 'payment.succeeded',
      data: { order_id: order1.id, amount: order1.total },
    });
    const pay1Res = await apiJson(primaryUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(pay1Body, webhookSecret) },
      body: pay1Body,
    });
    assertStatus(pay1Res.status, 200, 'POST /api/payments/webhook (order1)');

    const accRes = await apiJson(primaryUrl, `/api/orders/${order1.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    assertStatus(accRes.status, 200, 'POST /api/orders/:id/status ACCEPTED');

    const readyRes = await apiJson(primaryUrl, `/api/orders/${order1.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assertStatus(readyRes.status, 200, 'POST /api/orders/:id/status READY');

    // Wait for BullMQ worker to create a PENDING offer
    let offerId: string | undefined;
    const offerDeadline = Date.now() + 8_000;
    while (Date.now() < offerDeadline) {
      const offRes = await apiJson(primaryUrl, `/api/riders/${rider1.id}/offers`, {
        token: rider1.token,
      });
      assertStatus(offRes.status, 200, 'GET /api/riders/:id/offers');
      offerId = (offRes.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
      if (offerId) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!offerId) throw new Error('BullMQ worker did not create a rider offer in time');

    if (want('AI2')) {
      await askLiveScenario({
        id: 'AI2',
        orderId: order1.id,
        question: 'Kya rider assign hua hai, abhi kitna wait hai aur ETA kya hai?',
        expectedFacts: {
          status: 'READY',
          payment_status: 'SUCCEEDED',
          refund_status: 'NONE',
        },
      });
    }

    // Accept offer -> PICKED_UP -> live GPS
    const acceptOfferRes = await apiJson(
      primaryUrl,
      `/api/riders/${rider1.id}/offers/${offerId}/accept`,
      { method: 'POST', token: rider1.token },
    );
    assertStatus(acceptOfferRes.status, 200, 'POST /api/riders/:id/offers/:offerId/accept');

    const pickupRes = await apiJson(primaryUrl, `/api/orders/${order1.id}/status`, {
      method: 'POST',
      token: rider1.token,
      body: { status: 'PICKED_UP' },
    });
    assertStatus(pickupRes.status, 200, 'POST /api/orders/:id/status PICKED_UP');

    const locLiveTimeMs = Date.now();
    const locLiveRes = await apiJson(primaryUrl, `/api/riders/${rider1.id}/location`, {
      method: 'POST',
      token: rider1.token,
      body: { lat: 25.611, lng: 85.121 },
    });
    assertStatus(locLiveRes.status, 200, 'POST /api/riders/:id/location (live)');

    if (want('AI3')) {
      sseEtaCaptured = await fetchSingleSseEta(primaryUrl, order1.id, customer1Token);
      const ai3Res = await askLiveScenario({
        id: 'AI3',
        orderId: order1.id,
        question:
          'Where is my rider and what is the ETA? House 42, Sector 5, 123 Example Street, pincode 800001, phone 98765 43210, lat 25.6100 lng 85.1200',
        expectedFacts: {
          status: 'PICKED_UP',
          payment_status: 'SUCCEEDED',
          refund_status: 'NONE',
          delay_reason: 'NONE',
        },
        etaMatchesSse: sseEtaCaptured !== null,
        verifySanitized: true,
      });
      if (ai3Res && ai3Res.facts.eta_minutes !== sseEtaCaptured) {
        const s = scenarioInputs.find((x) => x.id === 'AI3');
        if (s) s.eta_matches_sse = false;
      }
    }

    if (want('AI4')) {
      const elapsedSoFar = Date.now() - locLiveTimeMs;
      const remainingWait = Math.max(0, GPS_INACTIVITY_WAIT_MS - elapsedSoFar);
      if (remainingWait > 0) {
        await new Promise((r) => setTimeout(r, remainingWait));
      }
      actualGpsInactivityMs = Date.now() - locLiveTimeMs;
      await askLiveScenario({
        id: 'AI4',
        orderId: order1.id,
        question: 'Why is my order delayed and where is my rider?',
        expectedFacts: {
          status: 'PICKED_UP',
          payment_status: 'SUCCEEDED',
          refund_status: 'NONE',
          delay_reason: 'RIDER_GPS_STALE',
        },
      });
    }

    // Deliver Order 1
    const deliverRes = await apiJson(primaryUrl, `/api/orders/${order1.id}/status`, {
      method: 'POST',
      token: rider1.token,
      body: { status: 'DELIVERED' },
    });
    assertStatus(deliverRes.status, 200, 'POST /api/orders/:id/status DELIVERED');

    const getDeliveredRes = await apiJson(primaryUrl, `/api/orders/${order1.id}`, {
      token: customer1Token,
    });
    assertStatus(getDeliveredRes.status, 200, 'GET /api/orders/:id (DELIVERED)');

    if (want('AI5')) {
      await askLiveScenario({
        id: 'AI5',
        orderId: order1.id,
        question: 'Has my order been delivered? Can I still track my rider?',
        expectedFacts: {
          status: 'DELIVERED',
          payment_status: 'SUCCEEDED',
          refund_status: 'NONE',
          delay_reason: 'NONE',
        },
      });
    }

    if (want('AI6')) {
      const order2Res = await apiJson(primaryUrl, '/api/orders', {
        method: 'POST',
        token: customer1Token,
        headers: { 'Idempotency-Key': randomUUID() },
        body: { restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }] },
      });
      assertStatus(order2Res.status, 201, 'POST /api/orders (order2)');
      const order2 = order2Res.body as OrderResponse;

      const pay2Body = JSON.stringify({
        id: `evt_9c2_2_${order2.id}`,
        type: 'payment.succeeded',
        data: { order_id: order2.id, amount: order2.total },
      });
      const pay2Res = await apiJson(primaryUrl, '/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': signWebhook(pay2Body, webhookSecret) },
        body: pay2Body,
      });
      assertStatus(pay2Res.status, 200, 'POST /api/payments/webhook (order2)');

      const cancelRes = await apiJson(primaryUrl, `/api/orders/${order2.id}/status`, {
        method: 'POST',
        token: customer1Token,
        body: { status: 'CANCELLED', reason: 'Customer changed mind' },
      });
      assertStatus(cancelRes.status, 200, 'POST /api/orders/:id/status CANCELLED');

      await askLiveScenario({
        id: 'AI6',
        orderId: order2.id,
        question: 'क्या मेरा ऑर्डर रद्द हो गया है और क्या मुझे रिफंड मिलेगा?',
        expectedFacts: {
          status: 'CANCELLED',
          payment_status: 'SUCCEEDED',
          refund_status: 'REQUIRED',
          delay_reason: 'NONE',
        },
      });
    }

    if (mode === 'full') {
      const statsBeforeAuth = readStatsFile(statsPath, maxAttempts).attempts;
      const unauth = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        body: { order_id: order1.id, question: 'Status?' },
      });
      const otherCust = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        token: customer2.token,
        body: { order_id: order1.id, question: 'Status?' },
      });
      const riderForbidden = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        token: rider1.token,
        body: { order_id: order1.id, question: 'Status?' },
      });
      const restaurantForbidden = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        token: restaurant.token,
        body: { order_id: order1.id, question: 'Status?' },
      });
      const missingOrder = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        token: customer1Token,
        body: { order_id: randomUUID(), question: 'Status?' },
      });
      const invalidBody = await apiJson(primaryUrl, '/api/support/ask', {
        method: 'POST',
        token: customer1Token,
        body: { order_id: 'not-a-uuid', question: '' },
      });
      const custAdminDelays = await apiJson(primaryUrl, '/api/admin/delays', {
        token: customer1Token,
      });
      const adminOk = await apiJson(primaryUrl, '/api/admin/delays?page=1&page_size=10', {
        token: adminToken,
      });
      const statsAfterAuth = readStatsFile(statsPath, maxAttempts).attempts;

      authChecksResult = {
        unauthenticated_status: unauth.status,
        other_customer_status: otherCust.status,
        rider_forbidden_status: riderForbidden.status,
        restaurant_forbidden_status: restaurantForbidden.status,
        missing_order_status: missingOrder.status,
        invalid_body_status: invalidBody.status,
        customer_admin_delays_status: custAdminDelays.status,
        admin_delays_status: adminOk.status,
        provider_attempts_during_auth_checks: statsAfterAuth - statsBeforeAuth,
      };

      fallbackApiChild = spawn(process.execPath, [distServer], {
        env: { ...commonEnv, PORT: fallbackPort, LLM_PROVIDER: 'disabled' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      fallbackApiChild.on('exit', (code, signal) => {
        if (!stoppingChildren) {
          unexpectedChildExits.push(
            `fallbackApi exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          );
        }
      });
      await waitForReady(fallbackUrl, 15_000);
      const fbRes = await apiJson(fallbackUrl, '/api/support/ask', {
        method: 'POST',
        token: customer1Token,
        body: { order_id: order1.id, question: 'Order status check' },
      });
      const fbBody = fbRes.body as Partial<SupportAskResponse> | null;
      const fbAnswer = fbBody && typeof fbBody.answer === 'string' ? fbBody.answer : '';
      fallbackResult = {
        status_code: fbRes.status,
        source: fbBody && typeof fbBody.source === 'string' ? fbBody.source : '',
        model: fbBody && typeof fbBody.model === 'string' ? fbBody.model : null,
        answer_non_empty: fbAnswer.trim().length > 0,
        facts_match_db:
          fbBody?.facts?.status === 'DELIVERED' && fbBody.facts.payment_status === 'SUCCEEDED',
        answer: fbAnswer,
      };
    }

    await assertAllInvariantsHold(dbClient);
    dbInvariantsPassed = true;
  } catch (err) {
    cleanupErrors.push(`verificationRun: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    stoppingChildren = true;
    await stopChild(fallbackApiChild, 'fallbackApi', cleanupErrors);
    await stopChild(apiChild, 'primaryApi', cleanupErrors);
    await stopChild(workerChild, 'worker', cleanupErrors);

    try {
      await truncateTestTables(dbClient);
    } catch (err) {
      cleanupErrors.push(`truncateTestTables: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await removeIsolatedRedisNamespaceKeys(redisClient, prefix);
    } catch (err) {
      cleanupErrors.push(`removeRedisKeys: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await redisClient.quit();
    } catch (err) {
      cleanupErrors.push(`redisQuit: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await dbClient.end();
    } catch (err) {
      cleanupErrors.push(`dbEnd: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await closePrismaClient();
    } catch (err) {
      cleanupErrors.push(`closePrisma: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const finalStats = readStatsFile(statsPath, maxAttempts);
  try {
    rmSync(statsPath, { force: true });
  } catch (err) {
    cleanupErrors.push(`rmStatsFile: ${err instanceof Error ? err.message : String(err)}`);
  }

  const accountingValid =
    finalStats.attempts === finalStats.events.length &&
    finalStats.attempts === annotatedEvents.length;

  const devOrderCountAfter = await getDevOrderCount(devDbUrl);
  if (devOrderCountBefore !== null && devOrderCountAfter !== devOrderCountBefore) {
    cleanupErrors.push(
      `Dev DB order count changed: before=${String(devOrderCountBefore)}, after=${String(devOrderCountAfter)}`,
    );
  }

  const evaluation =
    mode === 'recovery'
      ? evaluateRecoveryVerification({
          requested_scenarios: requested,
          scenarios: scenarioInputs,
          budget: {
            support_questions_sent: supportQuestionCount,
            max_support_questions: maxQuestions,
            provider_attempts: finalStats.attempts,
            max_provider_attempts: maxAttempts,
            budget_exceeded: finalStats.budget_exceeded,
            quota_exhausted: quotaExhausted,
            accounting_valid: accountingValid,
          },
          db_invariants_passed: dbInvariantsPassed,
          cleanup_errors: cleanupErrors,
          unexpected_child_exits: unexpectedChildExits,
        })
      : evaluateAiSupportVerification({
          scenarios: scenarioInputs,
          budget: {
            support_questions_sent: supportQuestionCount,
            max_support_questions: maxQuestions,
            provider_attempts: finalStats.attempts,
            max_provider_attempts: maxAttempts,
            budget_exceeded: finalStats.budget_exceeded,
            quota_exhausted: quotaExhausted,
            accounting_valid: accountingValid,
          },
          auth_and_admin_checks: authChecksResult,
          controlled_fallback_check: {
            status_code: fallbackResult.status_code,
            source: fallbackResult.source,
            model: fallbackResult.model,
            answer_non_empty: fallbackResult.answer_non_empty,
            facts_match_db: fallbackResult.facts_match_db,
          },
          db_invariants_passed: dbInvariantsPassed,
          cleanup_errors: cleanupErrors,
          unexpected_child_exits: unexpectedChildExits,
        });

  const summary = {
    generated_at: new Date().toISOString(),
    run_mode: mode,
    requested_scenarios: requested,
    evaluation,
    model: geminiModel,
    budget: {
      support_questions_sent: supportQuestionCount,
      max_support_questions: maxQuestions,
      provider_generation_attempts: finalStats.attempts,
      max_provider_attempts: maxAttempts,
      budget_exceeded: finalStats.budget_exceeded,
      quota_exhausted: quotaExhausted,
      accounting_valid: accountingValid,
      sdk_retries_disabled: true,
    },
    provider_events: annotatedEvents,
    actual_gps_inactivity_ms: actualGpsInactivityMs,
    sse_eta_captured: sseEtaCaptured,
    scenarios: scenarioDisplay,
    ...(mode === 'full'
      ? {
          auth_and_admin_checks: authChecksResult,
          controlled_fallback_check: fallbackResult,
        }
      : {}),
    dev_db_order_count_before: devOrderCountBefore,
    dev_db_order_count_after: devOrderCountAfter,
    db_invariants_passed: dbInvariantsPassed,
    cleanup_errors: cleanupErrors,
    unexpected_child_exits: unexpectedChildExits,
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePrefix = mode === 'recovery' ? 'verify-ai-support-recovery' : 'verify-ai-support';
  const stampedPath = resolve(outDir, `${filePrefix}-${stamp}.json`);
  const latestPath = resolve(outDir, `${filePrefix}-latest.json`);
  writeFileSync(stampedPath, JSON.stringify(summary, null, 2), 'utf8');
  writeFileSync(latestPath, JSON.stringify(summary, null, 2), 'utf8');

  console.log(
    JSON.stringify(
      {
        run_mode: mode,
        requested_scenarios: requested,
        status: evaluation.status,
        passed_scenarios: evaluation.passed_scenarios,
        failed_scenarios: evaluation.failed_scenarios,
        not_run_scenarios: evaluation.not_run_scenarios,
        support_questions_sent: supportQuestionCount,
        provider_generation_attempts: finalStats.attempts,
        accounting_valid: accountingValid,
        actual_gps_inactivity_ms: actualGpsInactivityMs,
        cleanup_errors: cleanupErrors.length,
        artifact: stampedPath,
      },
      null,
      2,
    ),
  );

  return evaluation.status === 'PASSED' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runVerification()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error('verify-ai-support failed:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
