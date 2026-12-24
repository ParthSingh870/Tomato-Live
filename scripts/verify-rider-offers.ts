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
  const prefix = `tl-test-offers-e2e-${randomUUID().slice(0, 8)}`;
  const port = '3098';
  const baseUrl = `http://127.0.0.1:${port}`;
  const webhookSecret = 'phase7c_e2e_webhook_secret_12345';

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
  process.env['JWT_SECRET'] = 'phase7c_e2e_jwt_secret_minimum_32_characters_long_123';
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
  let report: Record<string, unknown>;

  try {
    await waitForHealth(baseUrl);
    await new Promise((r) => setTimeout(r, 800));

    // Create actors via HTTP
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

    const menuRes = await fetch(`${baseUrl}/api/restaurants/${restaurant.id}/menu`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    const menu = (await menuRes.json()) as { items: Array<{ id: string }> };
    const item = must(menu.items[0], 'menuItem');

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
          body: JSON.stringify({ lat: restCoords.lat + 0.0004, lng: restCoords.lng }),
        }).then((r) => r.text()),
        fetch(`${baseUrl}/api/riders/${rider2.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider2.token}`,
          },
          body: JSON.stringify({ lat: restCoords.lat + 0.0025, lng: restCoords.lng }),
        }).then((r) => r.text()),
      ]);
    };

    await sendRiderPings();
    pingTimer = setInterval(() => {
      void sendRiderPings();
    }, 5_000);
    pingTimer.unref();

    async function createPaidReadyOrder(): Promise<string> {
      const orderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': `e2e-7c-${randomUUID()}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ menu_item_id: item.id, quantity: 1 }],
        }),
      });
      if (orderRes.status !== 201) throw new Error('Order creation failed');
      const ord = (await orderRes.json()) as {
        id: string;
        status: string;
        payment_status: string;
        total: number;
      };
      if (ord.status !== 'PLACED' || ord.payment_status !== 'PENDING') {
        throw new Error('Order did not start PLACED + PENDING');
      }

      const wBody = JSON.stringify({
        id: `evt_7c_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: ord.id, amount: ord.total },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', webhookSecret)
        .update(`${String(ts)}.${wBody}`)
        .digest('hex');
      const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${String(ts)},v1=${sig}` },
        body: wBody,
      });
      if (payRes.status !== 200) throw new Error('Payment webhook failed');
      await payRes.text();

      const accRes = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      if (accRes.status !== 200) throw new Error('ACCEPTED failed');
      await accRes.text();

      const readyRes = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'READY' }),
      });
      if (readyRes.status !== 200) throw new Error('READY failed');
      await readyRes.text();
      return ord.id;
    }

    async function pollOffers(
      rider: { id: string; token: string },
      expectedOrderId: string,
      timeoutMs = 15_000,
    ): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        if (res.status !== 200) {
          throw new Error(`GET /api/riders/${rider.id}/offers failed (${String(res.status)})`);
        }
        const body = (await res.json()) as {
          offers: Array<{ offer_id: string; order_id: string }>;
        };
        const match = body.offers.find((o) => o.order_id === expectedOrderId);
        if (match) {
          if (Object.keys(match).sort().join(',') !== 'offer_id,order_id') {
            throw new Error('GET offers response contains unexpected keys');
          }
          return match.offer_id;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`Timed out polling offer for rider ${rider.id} and order ${expectedOrderId}`);
    }

    // PART 16: Full Successful HTTP Delivery Workflow
    const order1 = await createPaidReadyOrder();
    const offer1Id = await pollOffers(rider1, order1);

    // Unauthorized rider2 cannot accept rider1's offer
    const unauthAccept = await fetch(
      `${baseUrl}/api/riders/${rider1.id}/offers/${offer1Id}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider2.token}` },
      },
    );
    if (unauthAccept.status !== 403) {
      throw new Error(`Expected 403 for unauthorized rider, got ${String(unauthAccept.status)}`);
    }
    await unauthAccept.text();

    // Authorized rider1 accepts
    const acc1Res = await fetch(`${baseUrl}/api/riders/${rider1.id}/offers/${offer1Id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider1.token}` },
    });
    if (acc1Res.status !== 200) {
      throw new Error(`Rider1 acceptance failed (${String(acc1Res.status)})`);
    }
    const acc1Body = (await acc1Res.json()) as { status: string; accepted_at: string };
    if (acc1Body.status !== 'ACCEPTED') {
      throw new Error(`Expected ACCEPTED, got ${acc1Body.status}`);
    }

    // Customer and Rider1 inspect order -> READY + rider_id === rider1.id
    const custOrd1 = (await (
      await fetch(`${baseUrl}/api/orders/${order1}`, {
        headers: { Authorization: `Bearer ${customer.token}` },
      })
    ).json()) as { status: string; rider_id: string };
    if (custOrd1.status !== 'READY' || custOrd1.rider_id !== rider1.id) {
      throw new Error('Customer did not observe READY + rider1.id');
    }

    const riderOrd1Res = await fetch(`${baseUrl}/api/orders/${order1}`, {
      headers: { Authorization: `Bearer ${rider1.token}` },
    });
    if (riderOrd1Res.status !== 200) throw new Error('Assigned rider could not retrieve order');
    await riderOrd1Res.text();

    // Rider1 marks PICKED_UP then DELIVERED
    const pu1 = await fetch(`${baseUrl}/api/orders/${order1}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider1.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    if (pu1.status !== 200) throw new Error('PICKED_UP failed');
    await pu1.text();

    const del1 = await fetch(`${baseUrl}/api/orders/${order1}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider1.token}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    if (del1.status !== 200) throw new Error('DELIVERED failed');
    await del1.text();

    const custDel1 = (await (
      await fetch(`${baseUrl}/api/orders/${order1}`, {
        headers: { Authorization: `Bearer ${customer.token}` },
      })
    ).json()) as { status: string };
    if (custDel1.status !== 'DELIVERED') throw new Error('Customer did not see DELIVERED');

    const emptyOffersAfter = (await (
      await fetch(`${baseUrl}/api/riders/${rider1.id}/offers`, {
        headers: { Authorization: `Bearer ${rider1.token}` },
      })
    ).json()) as { offers: unknown[] };
    if (emptyOffersAfter.offers.length !== 0) throw new Error('Expected empty pending offers');

    const r1CountersAfter1 = await dbClient.query<{ reserved: number; active_load: number }>(
      `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
      [rider1.id],
    );
    if (r1CountersAfter1.rows[0]?.reserved !== 0 || r1CountersAfter1.rows[0].active_load !== 0) {
      throw new Error('Expected rider1 capacity released after delivery');
    }

    const timelineRows1 = await dbClient.query<{ type: string }>(
      `SELECT type FROM order_events WHERE order_id = $1::uuid ORDER BY created_at ASC, id ASC`,
      [order1],
    );
    const timeline1 = timelineRows1.rows.map((r) => r.type);

    // PART 17: Real 30-Second Expiration & Reassignment through Public API
    const order2 = await createPaidReadyOrder();
    const expOffer1Id = await pollOffers(rider1, order2);

    // Wait real 30s until rider1's pending offer disappears from GET /offers
    const expWaitDeadline = Date.now() + 36_000;
    let disappeared = false;
    while (Date.now() < expWaitDeadline) {
      const checkRes = (await (
        await fetch(`${baseUrl}/api/riders/${rider1.id}/offers`, {
          headers: { Authorization: `Bearer ${rider1.token}` },
        })
      ).json()) as { offers: Array<{ offer_id: string }> };
      if (!checkRes.offers.some((o) => o.offer_id === expOffer1Id)) {
        disappeared = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!disappeared) throw new Error('Expired offer did not disappear from rider1 GET /offers');

    // Rider1 attempts late acceptance -> 409 OFFER_EXPIRED
    const lateAccept = await fetch(
      `${baseUrl}/api/riders/${rider1.id}/offers/${expOffer1Id}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider1.token}` },
      },
    );
    if (lateAccept.status !== 409) {
      throw new Error(
        `Expected 409 OFFER_EXPIRED on late accept, got ${String(lateAccept.status)}`,
      );
    }
    const lateErr = (await lateAccept.json()) as { error: { code: string } };
    if (lateErr.error.code !== 'OFFER_EXPIRED') {
      throw new Error(`Expected OFFER_EXPIRED, got ${lateErr.error.code}`);
    }

    // Rider2 receives distinct new offer and accepts
    const offer2Id = await pollOffers(rider2, order2, 12_000);
    if (offer2Id === expOffer1Id) {
      throw new Error('Assertion 7 failed: Rider2 offer ID was not distinct from expired offer');
    }
    const acc2Res = await fetch(`${baseUrl}/api/riders/${rider2.id}/offers/${offer2Id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider2.token}` },
    });
    if (acc2Res.status !== 200) {
      throw new Error(`Rider2 acceptance failed (${String(acc2Res.status)})`);
    }
    const acc2Body = (await acc2Res.json()) as { status: string };
    if (acc2Body.status !== 'ACCEPTED') {
      throw new Error(`Assertion 8 failed: Expected ACCEPTED, got ${acc2Body.status}`);
    }

    const custOrd2 = (await (
      await fetch(`${baseUrl}/api/orders/${order2}`, {
        headers: { Authorization: `Bearer ${customer.token}` },
      })
    ).json()) as { rider_id: string };
    if (custOrd2.rider_id !== rider2.id) {
      throw new Error('Assertion 9 failed: Order2 assignment did not belong to rider2');
    }

    const [r1Check2, r2Check2] = await Promise.all([
      dbClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
        [rider1.id],
      ),
      dbClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
        [rider2.id],
      ),
    ]);
    if (r1Check2.rows[0]?.reserved !== 0 || r1Check2.rows[0].active_load !== 0) {
      throw new Error('Assertion 10 failed: Rider1 has leaked reservation after expiry');
    }
    if (r2Check2.rows[0]?.reserved !== 0 || r2Check2.rows[0].active_load !== 1) {
      throw new Error('Assertion 11 failed: Rider2 does not have active_load=1');
    }

    // Assertions 12-15: Rider2 completes PICKED_UP and DELIVERED with HTTP status & body checks
    const pu2Res = await fetch(`${baseUrl}/api/orders/${order2}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider2.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    if (pu2Res.status !== 200) {
      throw new Error(`Assertion 12 failed: Rider2 PICKED_UP status ${String(pu2Res.status)}`);
    }
    const pu2Body = (await pu2Res.json()) as { status: string };
    if (pu2Body.status !== 'PICKED_UP') {
      throw new Error(`Assertion 13 failed: Expected PICKED_UP, got ${pu2Body.status}`);
    }

    const del2Res = await fetch(`${baseUrl}/api/orders/${order2}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider2.token}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    if (del2Res.status !== 200) {
      throw new Error(`Assertion 14 failed: Rider2 DELIVERED status ${String(del2Res.status)}`);
    }
    const del2Body = (await del2Res.json()) as { status: string };
    if (del2Body.status !== 'DELIVERED') {
      throw new Error(`Assertion 15 failed: Expected DELIVERED, got ${del2Body.status}`);
    }

    // Assertions 16-17: Final customer GET order returns DELIVERED + rider2.id
    const custFinal2Res = await fetch(`${baseUrl}/api/orders/${order2}`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    if (custFinal2Res.status !== 200) {
      throw new Error(`Final customer GET order2 failed (${String(custFinal2Res.status)})`);
    }
    const custFinal2 = (await custFinal2Res.json()) as { status: string; rider_id: string };
    if (custFinal2.status !== 'DELIVERED' || custFinal2.rider_id !== rider2.id) {
      throw new Error(
        `Assertions 16-17 failed: Expected DELIVERED + rider2, got ${JSON.stringify(custFinal2)}`,
      );
    }

    // Assertions 18-26: DB statuses, counters, event counts & chronological ordering, active claims, invariants
    const expTimestamps = await dbClient.query<{
      status: string;
      offered_at: Date;
      expires_at: Date;
      ended_at: Date | null;
    }>(`SELECT status, offered_at, expires_at, ended_at FROM dispatch_offers WHERE id = $1::uuid`, [
      expOffer1Id,
    ]);
    const expRow = must(expTimestamps.rows[0], 'expTimestamps');
    const firstOfferLifetimeMs = expRow.expires_at.getTime() - expRow.offered_at.getTime();
    if (firstOfferLifetimeMs !== 30_000) {
      throw new Error(
        `Assertion 3 failed: Expected 30000ms lifetime, got ${String(firstOfferLifetimeMs)}`,
      );
    }
    if (expRow.status !== 'EXPIRED') {
      throw new Error(`Assertion 18 failed: Expected EXPIRED, got ${expRow.status}`);
    }

    const secondTimestamps = await dbClient.query<{
      status: string;
      offered_at: Date;
      accepted_at: Date | null;
      ended_at: Date | null;
    }>(
      `SELECT status, offered_at, accepted_at, ended_at FROM dispatch_offers WHERE id = $1::uuid`,
      [offer2Id],
    );
    const secRow = must(secondTimestamps.rows[0], 'secondTimestamps');
    if (secRow.status !== 'COMPLETED') {
      throw new Error(`Assertion 19 failed: Expected COMPLETED, got ${secRow.status}`);
    }

    const [r1Final2, r2Final2] = await Promise.all([
      dbClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
        [rider1.id],
      ),
      dbClient.query<{ reserved: number; active_load: number }>(
        `SELECT reserved, active_load FROM riders WHERE id = $1::uuid`,
        [rider2.id],
      ),
    ]);
    if (
      r1Final2.rows[0]?.reserved !== 0 ||
      r1Final2.rows[0].active_load !== 0 ||
      r2Final2.rows[0]?.reserved !== 0 ||
      r2Final2.rows[0].active_load !== 0
    ) {
      throw new Error('Assertion 20 failed: Rider capacity counters not released after delivery');
    }

    const activeClaims2 = await dbClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM dispatch_offers WHERE order_id = $1::uuid AND holds_slot IS TRUE`,
      [order2],
    );
    if (Number(activeClaims2.rows[0]?.cnt ?? 0) !== 0) {
      throw new Error('Assertion 25 failed: Active claim remains after delivery');
    }

    const timelineRows2 = await dbClient.query<{ type: string; created_at: Date }>(
      `SELECT type, created_at FROM order_events WHERE order_id = $1::uuid ORDER BY created_at ASC, id ASC`,
      [order2],
    );
    const timeline2 = timelineRows2.rows.map((r) => r.type);
    const countType = (t: string) => timeline2.filter((x) => x === t).length;
    if (
      countType('OFFER_ACCEPTED') !== 1 ||
      countType('OFFER_EXPIRED') !== 1 ||
      countType('OFFER_CREATED') !== 2 ||
      countType('ORDER_PICKED_UP') !== 1 ||
      countType('ORDER_DELIVERED') !== 1
    ) {
      throw new Error(
        `Assertions 21-24 failed: Unexpected event counts in ${JSON.stringify(timeline2)}`,
      );
    }

    await assertAllInvariantsHold(dbClient);

    report = {
      ok: true,
      part16SuccessfulDelivery: {
        orderId: order1,
        offerId: offer1Id,
        assignedRiderId: rider1.id,
        finalStatus: custDel1.status,
        timeline: timeline1,
        finalRider1Counters: r1CountersAfter1.rows[0],
      },
      part17Real30sExpirationAndReassignment: {
        orderId: order2,
        expiredOfferId: expOffer1Id,
        reassignedOfferId: offer2Id,
        reassignedRiderId: custFinal2.rider_id,
        firstOfferLifetimeMs,
        lateAcceptStatus: lateAccept.status,
        lateAcceptCode: lateErr.error.code,
        pickedUpStatus: pu2Body.status,
        deliveredStatus: del2Body.status,
        finalCustomerStatus: custFinal2.status,
        timeline: timeline2,
        finalRider1Counters: r1Final2.rows[0],
        finalRider2Counters: r2Final2.rows[0],
        expiredOfferTimestamps: expRow,
        reassignedOfferTimestamps: secRow,
      },
    };
  } finally {
    if (pingTimer) clearInterval(pingTimer);
    const cleanupErrors: string[] = [];
    const runCleanup = async (label: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        cleanupErrors.push(`${label}: ${err instanceof Error ? err.message : 'cleanup error'}`);
      }
    };

    await runCleanup('stopWorker', () => stopChild(workerChild));
    await runCleanup('stopApi', () => stopChild(apiChild));
    const { queue, connection } = createDispatchQueue({ prefix: `${prefix}-bull` });
    await runCleanup('obliterateQueue', () => obliterateIsolatedBullMqQueue(queue, prefix));
    await runCleanup('closeQueue', () => queue.close());
    await runCleanup('closeBullMqConn', () => closeBullMqConnection(connection));
    await runCleanup('closeDispatchQueue', () => closeDispatchQueue());
    await runCleanup('cleanupRedisKeys', async () => {
      const redis = await ensureRedisConnected(getRedisClient());
      await removeIsolatedRedisNamespaceKeys(redis, prefix);
    });
    await runCleanup('closeRedisClient', () => closeRedisClient());
    await runCleanup('truncateTestTables', () => truncateTestTables(dbClient));
    await runCleanup('closeDbClient', () => dbClient.end());

    if (cleanupErrors.length > 0) {
      process.exitCode = 1;
      console.error(JSON.stringify({ ok: false, cleanupErrors }, null, 2));
    }
  }

  if (process.exitCode !== 1) {
    console.log(JSON.stringify(report, null, 2));
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
