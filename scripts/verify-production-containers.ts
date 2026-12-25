import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { EvalActorsResponse } from '../src/modules/evaluation/evaluation.schemas.js';
import type { OrderResponse } from '../src/modules/orders/order.schemas.js';
import type { SupportAskResponse } from '../src/modules/support/support.types.js';

const execFileAsync = promisify(execFile);

const COMPOSE_FILE = 'compose.production-test.yaml';
const PROJECT_NAME = 'tomato-live-prodtest';
const API_PORT = process.env['PRODTEST_API_PORT'] ?? '3101';
const BASE_URL = `http://127.0.0.1:${API_PORT}`;
const PG_USER = process.env['PRODTEST_PG_USER'] ?? 'prodtest_user';
const PG_DB = process.env['PRODTEST_PG_DB'] ?? 'tomato_live_prodtest';
const REDIS_PASS = process.env['PRODTEST_REDIS_PASSWORD'] ?? 'prodtest_redis_pass_98765';
const WEBHOOK_SECRET =
  process.env['PRODTEST_WEBHOOK_SECRET'] ?? 'prodtest_ephemeral_webhook_secret_98765';

async function runCmd(
  bin: string,
  args: string[],
  timeoutMs = 180_000,
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: res.stdout, stderr: res.stderr };
}

async function compose(args: string[], timeoutMs = 180_000) {
  return runCmd('docker', ['compose', '-f', COMPOSE_FILE, '-p', PROJECT_NAME, ...args], timeoutMs);
}

async function psqlScalar(sql: string): Promise<string> {
  const { stdout } = await compose([
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    PG_USER,
    '-d',
    PG_DB,
    '-tAc',
    sql,
  ]);
  return stdout.trim();
}

function signWebhook(rawBody: string, secret: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

async function apiReq(
  path: string,
  init: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: unknown; rawText: string }> {
  const headers: Record<string, string> = {
    ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    ...(init.headers ?? {}),
  };
  const res = await fetch(`${BASE_URL}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined
      ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }
      : {}),
  });
  const rawText = await res.text();
  let parsed: unknown = null;
  if (rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }
  }
  return { status: res.status, body: parsed, rawText };
}

function assertStatus(actual: number, expected: number, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected HTTP ${String(expected)}, got ${String(actual)}`);
  }
}

async function waitForReady(timeoutMs = 30_000): Promise<number> {
  const t0 = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/ready`);
      await res.text();
      if (res.ok) return Math.round(performance.now() - t0);
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`API did not become ready within ${String(timeoutMs)}ms`);
}

async function waitForWorkerLog(pattern: string, timeoutMs = 20_000): Promise<number> {
  const t0 = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { stdout } = await compose(['logs', '--no-color', 'worker']);
    if (stdout.includes(pattern)) {
      return Math.round(performance.now() - t0);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Worker log did not contain "${pattern}" within ${String(timeoutMs)}ms`);
}

async function collectSseEvents(
  orderId: string,
  token: string,
  triggerAfterSnapshot: () => Promise<void>,
  expectedEvent: string,
  timeoutMs = 10_000,
): Promise<Array<{ event: string; data: unknown }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  const events: Array<{ event: string; data: unknown }> = [];
  let triggered = false;

  try {
    const res = await fetch(`${BASE_URL}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE /track returned HTTP ${String(res.status)}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const lines = frame.split(/\r?\n/);
        const evLine = lines
          .find((l) => l.startsWith('event:'))
          ?.slice(6)
          .trim();
        const dataLine = lines
          .find((l) => l.startsWith('data:'))
          ?.slice(5)
          .trim();
        if (!evLine || !dataLine) continue;
        const parsed = JSON.parse(dataLine) as unknown;
        events.push({ event: evLine, data: parsed });

        if (!triggered && evLine === 'snapshot') {
          triggered = true;
          await triggerAfterSnapshot();
        }
        if (evLine === expectedEvent) {
          await reader.cancel();
          return events;
        }
      }
    }
    return events;
  } finally {
    clearTimeout(timer);
  }
}

export async function runProductionContainerVerification(): Promise<number> {
  const cleanupErrors: string[] = [];
  const checkResults: Record<string, boolean> = {};
  const metrics: Record<string, unknown> = {};
  let overallError: string | null = null;

  try {
    // Clean any leftover isolated prodtest stack first
    await compose(['down', '-v', '--remove-orphans']).catch(() => undefined);

    // 1. Build production Docker image
    const buildStart = performance.now();
    await compose(['build'], 600_000);
    metrics['build_duration_ms'] = Math.round(performance.now() - buildStart);

    const { stdout: imgSizeOut } = await runCmd('docker', [
      'image',
      'inspect',
      'tomato-live-prod:local',
      '--format',
      '{{.Size}}',
    ]);
    metrics['image_size_bytes'] = Number(imgSizeOut.trim());

    // Image safety check: non-root uid & no .env embedded
    const { stdout: safetyOut } = await runCmd('docker', [
      'run',
      '--rm',
      '--entrypoint',
      'sh',
      'tomato-live-prod:local',
      '-c',
      'test ! -f .env && id -u',
    ]);
    const uid = Number(safetyOut.trim());
    if (!Number.isFinite(uid) || uid === 0) {
      throw new Error(`Expected non-root container user, got uid=${safetyOut.trim()}`);
    }
    checkResults['image_non_root_and_no_env'] = true;

    // 2. Start isolated PostgreSQL & Redis
    await compose(['up', '-d', '--wait', 'postgres', 'redis']);

    // 3. Fresh database migration deploy using production image CLI (no network downloads)
    await compose([
      'run',
      '--rm',
      '--no-deps',
      'api',
      './node_modules/.bin/prisma',
      'migrate',
      'deploy',
    ]);
    const { stdout: migDeploy2 } = await compose([
      'run',
      '--rm',
      '--no-deps',
      'api',
      './node_modules/.bin/prisma',
      'migrate',
      'deploy',
    ]);
    if (!migDeploy2.includes('No pending migrations to apply')) {
      throw new Error(`Second migrate deploy was not a no-op: ${migDeploy2}`);
    }
    checkResults['migration_idempotent'] = true;

    const { stdout: migStatus } = await compose([
      'run',
      '--rm',
      '--no-deps',
      'api',
      './node_modules/.bin/prisma',
      'migrate',
      'status',
    ]);
    if (!migStatus.includes('Database schema is up to date')) {
      throw new Error(`Unexpected migrate status: ${migStatus}`);
    }

    const tablesCount = Number(
      await psqlScalar(
        `SELECT COUNT(*) FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`,
      ),
    );
    const enumsCount = Number(
      await psqlScalar(
        `SELECT COUNT(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e'`,
      ),
    );
    const checksCount = Number(
      await psqlScalar(
        `SELECT COUNT(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'c'`,
      ),
    );
    const triggersCount = Number(
      await psqlScalar(
        `SELECT COUNT(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgenabled = 'O'`,
      ),
    );
    metrics['schema_counts'] = { tablesCount, enumsCount, checksCount, triggersCount };
    if (tablesCount !== 11 || enumsCount !== 9 || checksCount !== 60 || triggersCount !== 4) {
      throw new Error(
        `Schema count mismatch: tables=${String(tablesCount)}, enums=${String(enumsCount)}, checks=${String(checksCount)}, triggers=${String(triggersCount)}`,
      );
    }
    checkResults['schema_verified'] = true;

    // 4. Start production API & Worker containers
    await compose(['up', '-d', 'api', 'worker']);
    metrics['api_startup_ms'] = await waitForReady(30_000);
    metrics['worker_readiness_ms'] = await waitForWorkerLog('business_dispatch_active', 20_000);

    // 5. 25-point E2E verification
    assertStatus((await apiReq('/health')).status, 200, '1. GET /health');
    assertStatus((await apiReq('/ready')).status, 200, '2. GET /ready');
    assertStatus((await apiReq('/docs/')).status, 200, '3. GET /docs/');
    assertStatus((await apiReq('/openapi.json')).status, 200, '4. GET /openapi.json');
    checkResults['health_ready_docs_openapi'] = true;

    const evalRes = await apiReq('/api/eval/actors', {
      method: 'POST',
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 25.61, lng: 85.12 } },
    });
    assertStatus(evalRes.status, 201, '5. POST /api/eval/actors');
    const actors = evalRes.body as EvalActorsResponse;
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];
    if (!customer || !restaurant || !rider) throw new Error('Missing seeded actors');

    assertStatus(
      (await apiReq('/api/auth/me', { token: customer.token })).status,
      200,
      '6. GET /api/auth/me',
    );
    const menuRes = await apiReq(`/api/restaurants/${restaurant.id}/menu`, {
      token: customer.token,
    });
    assertStatus(menuRes.status, 200, '7. GET /api/restaurants/:id/menu');
    const itemId = (menuRes.body as { items: Array<{ id: string }> }).items[0]?.id;
    if (!itemId) throw new Error('Missing menu item');

    const idemKey = randomUUID();
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ menu_item_id: itemId, quantity: 2 }],
    };
    const o1 = await apiReq('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': idemKey },
      body: orderPayload,
    });
    assertStatus(o1.status, 201, '8. POST /api/orders');
    const order1 = o1.body as OrderResponse;

    const o1Replay = await apiReq('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': idemKey },
      body: orderPayload,
    });
    assertStatus(o1Replay.status, 200, '9. Duplicate order replay');
    if ((o1Replay.body as OrderResponse).id !== order1.id) {
      throw new Error('Order replay returned a different order ID');
    }

    const payBody = JSON.stringify({
      id: `evt_prodtest_${order1.id}`,
      type: 'payment.succeeded',
      data: { order_id: order1.id, amount: order1.total },
    });
    const pay1 = await apiReq('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(payBody, WEBHOOK_SECRET) },
      body: payBody,
    });
    assertStatus(pay1.status, 200, '10. Signed payment webhook');
    const payDup = await apiReq('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(payBody, WEBHOOK_SECRET) },
      body: payBody,
    });
    assertStatus(payDup.status, 409, '11. Duplicate payment rejection');

    assertStatus(
      (
        await apiReq(`/api/orders/${order1.id}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
      200,
      '12. Restaurant ACCEPTED',
    );

    assertStatus(
      (
        await apiReq(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: { lat: 25.6105, lng: 85.1205 },
        })
      ).status,
      200,
      '14. Rider location ingestion',
    );

    assertStatus(
      (
        await apiReq(`/api/orders/${order1.id}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'READY' },
        })
      ).status,
      200,
      '13. Restaurant READY',
    );

    let offerId: string | undefined;
    const offerDeadline = Date.now() + 10_000;
    while (Date.now() < offerDeadline) {
      const offRes = await apiReq(`/api/riders/${rider.id}/offers`, { token: rider.token });
      assertStatus(offRes.status, 200, '16. Rider offer retrieval');
      offerId = (offRes.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
      if (offerId) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!offerId) throw new Error('15. Worker did not dispatch offer');

    assertStatus(
      (
        await apiReq(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          token: rider.token,
        })
      ).status,
      200,
      '17. Atomic rider acceptance',
    );

    assertStatus(
      (
        await apiReq(`/api/orders/${order1.id}/status`, {
          method: 'POST',
          token: rider.token,
          body: { status: 'PICKED_UP' },
        })
      ).status,
      200,
      '18. PICKED_UP',
    );

    // 19-21: Real SSE connection, location propagation & dynamic ETA
    const sseEvents = await collectSseEvents(
      order1.id,
      customer.token,
      async () => {
        await apiReq(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: { lat: 25.6115, lng: 85.1215 },
        });
      },
      'location',
    );
    const locEvent = sseEvents.find((e) => e.event === 'location');
    if (!locEvent) throw new Error('20. SSE did not receive rider location event');
    const locData = locEvent.data as { eta?: { minutes?: number | null } };
    if (typeof locData.eta?.minutes !== 'number') {
      throw new Error('21. SSE location event missing dynamic ETA');
    }

    // 22. AI support deterministic fallback
    const supRes = await apiReq('/api/support/ask', {
      method: 'POST',
      token: customer.token,
      body: { order_id: order1.id, question: 'Where is my rider?' },
    });
    assertStatus(supRes.status, 200, '22. AI support fallback');
    const supBody = supRes.body as SupportAskResponse;
    if (supBody.source !== 'fallback' || supBody.answer.trim().length === 0) {
      throw new Error('22. AI support fallback invalid');
    }

    // 23-25: DELIVERED, terminal privacy & rider capacity release
    assertStatus(
      (
        await apiReq(`/api/orders/${order1.id}/status`, {
          method: 'POST',
          token: rider.token,
          body: { status: 'DELIVERED' },
        })
      ).status,
      200,
      '23. DELIVERED',
    );

    const terminalSse = await collectSseEvents(
      order1.id,
      customer.token,
      async () => Promise.resolve(),
      'snapshot',
    );
    const snapData = terminalSse[0]?.data as { rider?: unknown } | undefined;
    if (snapData && snapData.rider !== null) {
      throw new Error('24. Terminal DELIVERED snapshot leaked rider data');
    }

    const riderLoads = await psqlScalar(
      `SELECT active_load || ',' || reserved FROM riders WHERE id = '${rider.id}'::uuid`,
    );
    if (riderLoads !== '0,0') {
      throw new Error(`25. Expected rider loads 0,0 after delivery, got ${riderLoads}`);
    }
    checkResults['e2e_25_points'] = true;

    // 6. Failure & Recovery Verification
    // 6a: Worker restart while Order 2 is READY
    const o2Res = await apiReq('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': randomUUID() },
      body: orderPayload,
    });
    assertStatus(o2Res.status, 201, 'Order 2 creation');
    const order2 = o2Res.body as OrderResponse;
    const pay2Body = JSON.stringify({
      id: `evt_prodtest_${order2.id}`,
      type: 'payment.succeeded',
      data: { order_id: order2.id, amount: order2.total },
    });
    assertStatus(
      (
        await apiReq('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': signWebhook(pay2Body, WEBHOOK_SECRET) },
          body: pay2Body,
        })
      ).status,
      200,
      'Order 2 payment',
    );
    assertStatus(
      (
        await apiReq(`/api/orders/${order2.id}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
      200,
      'Order 2 ACCEPTED',
    );
    assertStatus(
      (
        await apiReq(`/api/orders/${order2.id}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'READY' },
        })
      ).status,
      200,
      'Order 2 READY',
    );

    await compose(['restart', 'worker']);
    let offer2Id: string | undefined;
    const o2Deadline = Date.now() + 15_000;
    while (Date.now() < o2Deadline) {
      const off2 = await apiReq(`/api/riders/${rider.id}/offers`, { token: rider.token });
      offer2Id = (off2.body as { offers: Array<{ offer_id: string }> }).offers[0]?.offer_id;
      if (offer2Id) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!offer2Id) throw new Error('Worker restart recovery did not dispatch Order 2');
    const pendingOffersCount = Number(
      await psqlScalar(
        `SELECT COUNT(*) FROM dispatch_offers WHERE order_id = '${order2.id}'::uuid AND status = 'PENDING'`,
      ),
    );
    if (pendingOffersCount !== 1) {
      throw new Error(`Expected 1 pending offer for Order 2, got ${String(pendingOffersCount)}`);
    }
    checkResults['worker_restart_recovery'] = true;

    // 6b: API restart + persisted order + SSE reconnect snapshot
    await compose(['restart', 'api']);
    await waitForReady(30_000);
    assertStatus(
      (await apiReq(`/api/orders/${order2.id}`, { token: customer.token })).status,
      200,
      'Order 2 accessible after API restart',
    );
    const sseRec = await collectSseEvents(
      order2.id,
      customer.token,
      async () => Promise.resolve(),
      'snapshot',
    );
    if (sseRec.length === 0) throw new Error('SSE reconnect failed after API restart');
    checkResults['api_restart_and_sse_recovery'] = true;

    // 6c: Redis restart with AOF persistence
    await compose(['restart', 'redis']);
    await waitForReady(30_000);
    assertStatus(
      (
        await apiReq(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: { lat: 25.612, lng: 85.122 },
        })
      ).status,
      200,
      'Rider location after Redis restart',
    );
    checkResults['redis_restart_recovery'] = true;

    // 7. Collect Resource Measurements before stopping worker/stack
    const { stdout: statsOut } = await runCmd('docker', [
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}',
      'tomato-live-prodtest-api',
      'tomato-live-prodtest-worker',
      'tomato-live-prodtest-postgres',
      'tomato-live-prodtest-redis',
    ]);
    metrics['docker_stats'] = statsOut.trim().split(/\r?\n/);
    metrics['pg_active_connections'] = Number(
      await psqlScalar(`SELECT COUNT(*) FROM pg_stat_activity WHERE datname = '${PG_DB}'`),
    );
    const { stdout: redisInfo } = await compose([
      'exec',
      '-T',
      'redis',
      'redis-cli',
      '-a',
      REDIS_PASS,
      'INFO',
      'clients',
    ]);
    const connectedLine = redisInfo
      .split(/\r?\n/)
      .find((l) => l.startsWith('connected_clients:'))
      ?.trim();
    metrics['redis_connected_clients'] = connectedLine ?? 'unknown';

    // 6d: Graceful SIGTERM worker stop
    await compose(['stop', '-t', '15', 'worker']);
    const { stdout: workerInspect } = await runCmd('docker', [
      'inspect',
      'tomato-live-prodtest-worker',
      '--format',
      '{{.State.ExitCode}}',
    ]);
    if (workerInspect.trim() !== '0') {
      throw new Error(`Worker SIGTERM exit code was ${workerInspect.trim()}, expected 0`);
    }
    checkResults['worker_graceful_sigterm'] = true;
  } catch (err) {
    overallError = err instanceof Error ? err.message : String(err);
  } finally {
    try {
      await compose(['down', '-v', '--remove-orphans']);
    } catch (err) {
      cleanupErrors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const passed = overallError === null && cleanupErrors.length === 0;
  const outDir = resolve(process.cwd(), 'tmp/prod-containers');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifactPath = resolve(outDir, `verify-prod-containers-${stamp}.json`);
  const summary = {
    generated_at: new Date().toISOString(),
    status: passed ? 'PASSED' : 'FAILED',
    error: overallError,
    checks: checkResults,
    metrics,
    cleanup_errors: cleanupErrors,
  };
  writeFileSync(artifactPath, JSON.stringify(summary, null, 2), 'utf8');
  writeFileSync(
    resolve(outDir, 'verify-prod-containers-latest.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );
  console.log(JSON.stringify({ ...summary, artifact: artifactPath }, null, 2));
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runProductionContainerVerification()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(
        'verify-production-containers failed:',
        err instanceof Error ? err.message : String(err),
      );
      process.exitCode = 1;
    });
}
