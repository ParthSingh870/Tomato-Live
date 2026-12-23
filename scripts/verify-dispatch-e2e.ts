import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertAllInvariantsHold } from '../tests/database/helpers/invariants.js';
import {
  getVerifiedTestDatabaseUrl,
  must,
  openTestClient,
  truncateTestTables,
} from '../tests/database/helpers/test-database.js';
import {
  getVerifiedTestRedisConfig,
  obliterateIsolatedBullMqQueue,
  removeIsolatedRedisNamespaceKeys,
} from '../tests/database/helpers/test-redis.js';

function loadTestEnvFromDotEnv(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    if (
      (k === 'TEST_DATABASE_URL' || k === 'REDIS_PASSWORD' || k === 'REDIS_URL') &&
      process.env[k] === undefined
    ) {
      process.env[k] = t.slice(eq + 1).trim();
    }
  }
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      await res.text();
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Compiled API server did not become healthy');
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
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
}

async function main(): Promise<void> {
  loadTestEnvFromDotEnv();
  const testDbUrl = getVerifiedTestDatabaseUrl();
  const testRedis = getVerifiedTestRedisConfig();
  const prefix = `tl-test-e2e-${randomUUID().slice(0, 8)}`;
  const port = '3097';
  const baseUrl = `http://127.0.0.1:${port}`;
  const webhookSecret = 'phase7b_e2e_webhook_secret_12345';

  process.env['NODE_ENV'] = 'test';
  process.env['LOG_LEVEL'] = 'silent';
  process.env['DATABASE_URL'] = testDbUrl;
  process.env['POSTGRES_USER'] = 'tomato_test';
  process.env['POSTGRES_PASSWORD'] = 'tomato_test_password';
  process.env['POSTGRES_DB'] = 'tomato_live_test';
  process.env['POSTGRES_HOST'] = '127.0.0.1';
  process.env['POSTGRES_PORT'] = '5433';
  process.env['REDIS_URL'] = testRedis.url;
  process.env['REDIS_HOST'] = testRedis.host;
  process.env['REDIS_PORT'] = String(testRedis.port);
  process.env['REDIS_PASSWORD'] = process.env['REDIS_PASSWORD'] ?? 'tomato_test_redis_password';
  process.env['JWT_SECRET'] = 'phase7b_e2e_jwt_secret_minimum_32_characters_long_123';
  process.env['PAYMENT_WEBHOOK_SECRET'] = webhookSecret;
  process.env['REDIS_KEY_PREFIX'] = prefix;

  const { createDispatchQueue, closeDispatchQueue } = (await import(
    pathToFileURL(resolve('dist/infrastructure/queue/dispatch-queue.js')).href
  )) as typeof import('../src/infrastructure/queue/dispatch-queue.js');
  const { closeBullMqConnection } = (await import(
    pathToFileURL(resolve('dist/infrastructure/queue/bullmq-connections.js')).href
  )) as typeof import('../src/infrastructure/queue/bullmq-connections.js');
  const { closeRedisClient, ensureRedisConnected, getRedisClient } = (await import(
    pathToFileURL(resolve('dist/infrastructure/redis/redis-client.js')).href
  )) as typeof import('../src/infrastructure/redis/redis-client.js');

  const dbClient = await openTestClient();
  await truncateTestTables(dbClient);

  const childEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: port,
    LOG_LEVEL: 'silent',
    DATABASE_URL: testDbUrl,
    REDIS_URL: testRedis.url,
    ENABLE_EVAL_ACTORS: 'true',
    PAYMENT_WEBHOOK_SECRET: webhookSecret,
    DISPATCH_OFFER_TTL_MS: '30000',
    DISPATCH_RECONCILE_INTERVAL_MS: '1000',
    REDIS_KEY_PREFIX: prefix,
  };

  const apiChild = spawn(process.execPath, [resolve('dist/server.js')], {
    env: childEnv,
    stdio: 'ignore',
  });
  const workerChild = spawn(process.execPath, [resolve('dist/worker.js')], {
    env: childEnv,
    stdio: 'ignore',
  });

  let pingTimer: NodeJS.Timeout | null = null;
  let report: Record<string, unknown> | undefined;

  try {
    await waitForHealth(baseUrl);
    // Allow worker startup scan to settle
    await new Promise((r) => setTimeout(r, 800));

    // 3. Create actors via HTTP
    const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      }),
    });
    if (evalRes.status !== 201) {
      throw new Error(`POST /api/eval/actors failed: ${String(evalRes.status)}`);
    }
    const actors = (await evalRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rider1 = must(actors.riders[0], 'rider1');
    const rider2 = must(actors.riders[1], 'rider2');
    const restaurant = must(actors.restaurants[0], 'restaurant');
    const customer = must(actors.customers[0], 'customer');

    // 5. Retrieve restaurant menu
    const menuRes = await fetch(`${baseUrl}/api/restaurants/${restaurant.id}/menu`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    const menu = (await menuRes.json()) as { items: Array<{ id: string; price: number }> };
    const item = must(menu.items[0], 'menuItem');

    // 6. Create order (PLACED, PENDING)
    const orderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `e2e-${randomUUID()}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: item.id, quantity: 1 }],
      }),
    });
    if (orderRes.status !== 201) {
      throw new Error(`POST /api/orders failed: ${String(orderRes.status)}`);
    }
    const createdOrder = (await orderRes.json()) as {
      id: string;
      status: string;
      payment_status: string;
      total: number;
    };
    if (createdOrder.status !== 'PLACED' || createdOrder.payment_status !== 'PENDING') {
      throw new Error('Order did not start PLACED + PENDING');
    }

    // 8. Signed payment webhook
    const webhookBody = JSON.stringify({
      id: `evt_e2e_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: createdOrder.id, amount: createdOrder.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', webhookSecret)
      .update(`${String(ts)}.${webhookBody}`)
      .digest('hex');
    const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': `t=${String(ts)},v1=${sig}`,
      },
      body: webhookBody,
    });
    if (payRes.status !== 200) {
      throw new Error(`Payment webhook failed: ${String(payRes.status)}`);
    }

    // 10. Restaurant accepts order
    const accRes = await fetch(`${baseUrl}/api/orders/${createdOrder.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    if (accRes.status !== 200) {
      throw new Error(`ACCEPTED failed: ${String(accRes.status)}`);
    }

    // Read restaurant coords so rider1 is closer than rider2
    const restRow = await dbClient.query<{ lat: number; lng: number }>(
      `SELECT lat, lng FROM restaurants WHERE id = $1::uuid`,
      [restaurant.id],
    );
    const restCoords = must(restRow.rows[0], 'restCoords');

    const sendRiderPings = async () => {
      await Promise.all([
        fetch(`${baseUrl}/api/riders/${rider1.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider1.token}`,
          },
          body: JSON.stringify({ lat: restCoords.lat + 0.0005, lng: restCoords.lng }),
        }).then((r) => r.text()),
        fetch(`${baseUrl}/api/riders/${rider2.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider2.token}`,
          },
          body: JSON.stringify({ lat: restCoords.lat + 0.003, lng: restCoords.lng }),
        }).then((r) => r.text()),
      ]);
    };

    // 11. Initial HTTP GPS pings from both riders
    await sendRiderPings();

    // Keep both riders actively pinging every 5s during the 30s wait
    pingTimer = setInterval(() => {
      void sendRiderPings();
    }, 5_000);
    pingTimer.unref();

    // 12. Mark order READY via HTTP -> worker picks up asynchronously
    const readyRes = await fetch(`${baseUrl}/api/orders/${createdOrder.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });
    if (readyRes.status !== 200) {
      throw new Error(`READY failed: ${String(readyRes.status)}`);
    }
    const orderReadyRow = await dbClient.query<{ status: string; ready_at: Date | null }>(
      `SELECT status, ready_at FROM orders WHERE id = $1::uuid`,
      [createdOrder.id],
    );
    const orderReady = must(orderReadyRow.rows[0], 'orderReady');
    if (orderReady.status !== 'READY' || !orderReady.ready_at) {
      throw new Error('Assertion 1 failed: Order did not become READY with ready_at');
    }
    const readyCommittedAt = orderReady.ready_at;

    // 14. Wait for first PENDING offer in PostgreSQL
    let firstOffer: {
      id: string;
      rider_id: string;
      status: string;
      dispatch_round: number;
      offered_at: Date;
      expires_at: Date;
    } | null = null;
    const deadline1 = Date.now() + 10_000;
    while (Date.now() < deadline1) {
      const r = await dbClient.query<{
        id: string;
        rider_id: string;
        status: string;
        dispatch_round: number;
        offered_at: Date;
        expires_at: Date;
      }>(
        `SELECT id, rider_id, status, dispatch_round, offered_at, expires_at
         FROM dispatch_offers
         WHERE order_id = $1::uuid AND status = 'PENDING'`,
        [createdOrder.id],
      );
      if (r.rows[0]) {
        firstOffer = r.rows[0];
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    if (!firstOffer) throw new Error('Timed out waiting for first PENDING offer');
    if (firstOffer.rider_id !== rider1.id) {
      throw new Error(
        `Assertion 2 failed: Expected nearest rider1 (${rider1.id}), got ${firstOffer.rider_id}`,
      );
    }
    if (firstOffer.status !== 'PENDING') {
      throw new Error(`Assertion 3 failed: Expected PENDING, got ${firstOffer.status}`);
    }
    if (firstOffer.dispatch_round !== 0) {
      throw new Error(
        `Assertion 4 failed: Expected dispatch_round=0, got ${String(firstOffer.dispatch_round)}`,
      );
    }

    // 15-17. Verify capacity reservation, READY status, and 1 OFFER_CREATED event
    const rider1Row = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider1.id],
    );
    if (rider1Row.rows[0]?.reserved !== 1 || rider1Row.rows[0].active_load !== 0) {
      throw new Error(
        `Assertions 5-6 failed: Expected rider1 reserved=1, active_load=0, got ${JSON.stringify(rider1Row.rows[0])}`,
      );
    }
    const firstOfferEvents = await dbClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_CREATED'`,
      [createdOrder.id],
    );
    if (Number(firstOfferEvents.rows[0]?.cnt ?? 0) !== 1) {
      throw new Error('Assertion 7 failed: Expected exactly 1 first OFFER_CREATED event');
    }
    const scheduledDeadlineDurationMs =
      firstOffer.expires_at.getTime() - firstOffer.offered_at.getTime();
    if (scheduledDeadlineDurationMs !== 30_000) {
      throw new Error(
        `Assertion 8 failed: Expected expires_at - offered_at === 30000ms, got ${String(scheduledDeadlineDurationMs)}`,
      );
    }

    // 18-22. Wait real 30s lifetime for actual expiry + second offer to rider2
    let secondOffer: {
      id: string;
      rider_id: string;
      offered_at: Date;
      dispatch_round: number;
    } | null = null;
    const deadline2 = firstOffer.expires_at.getTime() + 10_000;
    while (Date.now() < deadline2) {
      const r = await dbClient.query<{
        id: string;
        rider_id: string;
        offered_at: Date;
        dispatch_round: number;
      }>(
        `SELECT id, rider_id, offered_at, dispatch_round FROM dispatch_offers WHERE order_id = $1::uuid AND status = 'PENDING' AND id <> $2::uuid`,
        [createdOrder.id, firstOffer.id],
      );
      if (r.rows[0]) {
        secondOffer = r.rows[0];
        break;
      }
      await new Promise((res) => setTimeout(res, 200));
    }
    if (!secondOffer)
      throw new Error('Timed out waiting for second PENDING offer after 30s expiry');

    const expiredRow = await dbClient.query<{ status: string; ended_at: Date; expires_at: Date }>(
      `SELECT status, ended_at, expires_at FROM dispatch_offers WHERE id = $1::uuid`,
      [firstOffer.id],
    );
    const exp = must(expiredRow.rows[0], 'expiredRow');
    if (exp.status !== 'EXPIRED') {
      throw new Error(`Assertion 9 failed: Expected EXPIRED, got ${exp.status}`);
    }
    if (exp.ended_at.getTime() < exp.expires_at.getTime()) {
      throw new Error('Assertion 10 failed: ended_at < expires_at');
    }
    const expiredProcessedAt = exp.ended_at;

    if (secondOffer.rider_id !== rider2.id) {
      throw new Error(
        `Assertion 12 failed: Expected rotation to rider2 (${rider2.id}), got ${secondOffer.rider_id}`,
      );
    }
    if (secondOffer.dispatch_round !== 1) {
      throw new Error(
        `Assertion 13 failed: Expected second dispatch_round=1, got ${String(secondOffer.dispatch_round)}`,
      );
    }

    const rider2After = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider2.id],
    );
    if (rider2After.rows[0]?.reserved !== 1 || rider2After.rows[0].active_load !== 0) {
      throw new Error('Assertions 14-15 failed: Expected rider2 reserved=1, active_load=0');
    }

    const rider1After = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider1.id],
    );
    if (rider1After.rows[0]?.reserved !== 0) {
      throw new Error('Assertions 11 & 16 failed: Expected rider1 reserved=0 after expiry');
    }

    const finalCounts = await dbClient.query<{
      offer_created_cnt: string;
      offer_expired_cnt: string;
      active_claim_cnt: string;
      order_status: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_CREATED') AS offer_created_cnt,
         (SELECT COUNT(*)::text FROM order_events WHERE order_id = $1::uuid AND type = 'OFFER_EXPIRED') AS offer_expired_cnt,
         (SELECT COUNT(*)::text FROM dispatch_offers WHERE order_id = $1::uuid AND holds_slot IS TRUE) AS active_claim_cnt,
         (SELECT status::text FROM orders WHERE id = $1::uuid) AS order_status`,
      [createdOrder.id],
    );
    const fc = must(finalCounts.rows[0], 'finalCounts');
    if (Number(fc.offer_created_cnt) !== 2) {
      throw new Error(
        `Assertion 17 failed: Expected 2 OFFER_CREATED events, got ${fc.offer_created_cnt}`,
      );
    }
    if (Number(fc.offer_expired_cnt) !== 1) {
      throw new Error(
        `Assertion 18 failed: Expected 1 OFFER_EXPIRED event, got ${fc.offer_expired_cnt}`,
      );
    }
    if (Number(fc.active_claim_cnt) !== 1) {
      throw new Error(`Assertion 19 failed: Expected 1 active claim, got ${fc.active_claim_cnt}`);
    }
    if (fc.order_status !== 'READY') {
      throw new Error(`Assertion 20 failed: Expected order status READY, got ${fc.order_status}`);
    }

    await assertAllInvariantsHold(dbClient);

    const readyToFirstOfferMs = firstOffer.offered_at.getTime() - readyCommittedAt.getTime();
    const expiryProcessingDelayMs = expiredProcessedAt.getTime() - firstOffer.expires_at.getTime();
    const expiryToNextOfferMs = secondOffer.offered_at.getTime() - expiredProcessedAt.getTime();
    const endToEndDurationMs = secondOffer.offered_at.getTime() - readyCommittedAt.getTime();

    if (
      readyToFirstOfferMs < 0 ||
      expiryProcessingDelayMs < 0 ||
      expiryToNextOfferMs < 0 ||
      endToEndDurationMs < 30_000
    ) {
      throw new Error('Timing validation failed');
    }

    report = {
      ok: true,
      assertionsPassed: 21,
      orderId: createdOrder.id,
      firstRiderId: firstOffer.rider_id,
      secondRiderId: secondOffer.rider_id,
      secondDispatchRound: secondOffer.dispatch_round,
      timestamps: {
        readyCommittedAt: readyCommittedAt.toISOString(),
        firstOfferCreatedAt: firstOffer.offered_at.toISOString(),
        firstOfferExpiresAt: firstOffer.expires_at.toISOString(),
        actualExpiryProcessedAt: expiredProcessedAt.toISOString(),
        secondOfferCreatedAt: secondOffer.offered_at.toISOString(),
      },
      latenciesMs: {
        readyToFirstOfferMs,
        scheduledDeadlineDurationMs,
        expiryProcessingDelayMs,
        expiryToNextOfferMs,
        endToEndDurationMs,
      },
    };
  } finally {
    if (pingTimer) clearInterval(pingTimer);
    let cleanupOk = true;
    try {
      await Promise.all([stopChild(workerChild), stopChild(apiChild)]);
      const { queue, connection } = createDispatchQueue({ prefix: `${prefix}-bull` });
      await obliterateIsolatedBullMqQueue(queue, prefix).catch(() => {
        cleanupOk = false;
      });
      await queue.close().catch(() => {
        cleanupOk = false;
      });
      await closeBullMqConnection(connection);
      await closeDispatchQueue().catch(() => undefined);
      const redis = await ensureRedisConnected(getRedisClient());
      await removeIsolatedRedisNamespaceKeys(redis, prefix);
      await closeRedisClient();
      await truncateTestTables(dbClient);
      await dbClient.end();
    } catch {
      cleanupOk = false;
    }
    if (!cleanupOk) {
      process.exitCode = 1;
      if (report !== undefined) {
        report['ok'] = false;
      }
    }
  }

  console.log(JSON.stringify(report, null, 2));
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
