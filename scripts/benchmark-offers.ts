import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { assertAllInvariantsHold } from '../tests/database/helpers/invariants.js';
import {
  getVerifiedTestDatabaseUrl,
  must,
  openTestClient,
  truncateTestTables,
  verifyPrismaAndPgUseSameTestDb,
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

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    sampleCount: sorted.length,
    meanMs: sorted.length === 0 ? 0 : Number((sum / sorted.length).toFixed(2)),
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

interface AcceptResponseBody {
  offer_id?: string;
  order_id?: string;
  rider_id?: string;
  status?: string;
  accepted_at?: string;
}

async function main(): Promise<void> {
  loadTestEnvFromDotEnv();
  const testDbUrl = getVerifiedTestDatabaseUrl();
  const testRedis = getVerifiedTestRedisConfig();
  const webhookSecret = 'phase7c_bench_webhook_secret_12345';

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
  process.env['JWT_SECRET'] = 'phase7c_bench_jwt_secret_minimum_32_characters_long_123';
  process.env['PAYMENT_WEBHOOK_SECRET'] = webhookSecret;

  const { createApp } = await import('../src/app.js');
  const { closePrismaClient, getPrismaClient } =
    await import('../src/infrastructure/database/prisma.js');
  const { buildBullMqPrefix } = await import('../src/infrastructure/queue/dispatch-job.schemas.js');
  const { closeRedisClient, ensureRedisConnected, getRedisClient } =
    await import('../src/infrastructure/redis/redis-client.js');
  const { DispatchScheduleRepository } =
    await import('../src/modules/dispatch/dispatch-schedule.repository.js');
  const { DispatchPublisher } = await import('../src/modules/dispatch/dispatch.publisher.js');
  const { DispatchReconciler } = await import('../src/modules/dispatch/dispatch.reconciler.js');
  const { DispatchRepository } = await import('../src/modules/dispatch/dispatch.repository.js');
  const { DispatchService } = await import('../src/modules/dispatch/dispatch.service.js');
  const { DispatchWorkerRunner } = await import('../src/modules/dispatch/dispatch.worker.js');
  const { createBusinessDispatchProcessor } =
    await import('../src/modules/dispatch/dispatch.processor.js');
  const { OrderService } = await import('../src/modules/orders/order.service.js');
  const { RiderLocationRepository } =
    await import('../src/modules/riders/rider-location.repository.js');
  const { RiderLocationService } = await import('../src/modules/riders/rider-location.service.js');
  const { RiderSearchService } = await import('../src/modules/riders/rider-search.service.js');

  const dbClient = await openTestClient();
  const prisma = getPrismaClient();
  await verifyPrismaAndPgUseSameTestDb(prisma, dbClient);
  const redis = await ensureRedisConnected(getRedisClient());

  const cleanupErrors: string[] = [];

  async function withScenarioInfra<T>(
    scenarioTag: string,
    fn: (ctx: {
      baseUrl: string;
      publisher: InstanceType<typeof DispatchPublisher>;
      prefix: string;
    }) => Promise<T>,
  ): Promise<T> {
    const prefix = `tl-bench-off-${scenarioTag}-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(prefix);
    await truncateTestTables(dbClient);
    await removeIsolatedRedisNamespaceKeys(redis, prefix);

    const publisher = new DispatchPublisher({ prefix: bullPrefix });
    const locationRepo = new RiderLocationRepository({ keyPrefix: prefix });
    const locationService = new RiderLocationService({ repository: locationRepo });
    const searchService = new RiderSearchService({ locationRepository: locationRepo });
    const dispatchService = new DispatchService({
      repository: new DispatchRepository({ prisma }),
      riderSearchService: searchService,
    });
    const worker = new DispatchWorkerRunner({
      prefix: bullPrefix,
      concurrency: 5,
      processor: createBusinessDispatchProcessor({ dispatchService }),
    });
    const reconciler = new DispatchReconciler({
      publisher,
      scheduleRepository: new DispatchScheduleRepository({ prisma }),
      intervalMs: 1_000,
    });

    const app = createApp({
      evalOptions: { enableEvalActors: true },
      orderOptions: { orderService: new OrderService({ dispatchPublisher: publisher }) },
      riderOptions: { riderLocationService: locationService },
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      await worker.start();
      await reconciler.tick();
      reconciler.start();

      return await fn({ baseUrl, publisher, prefix });
    } finally {
      const runCleanup = async (label: string, op: () => Promise<void>) => {
        try {
          await op();
        } catch (err) {
          cleanupErrors.push(
            `${scenarioTag}.${label}: ${err instanceof Error ? err.message : 'cleanup error'}`,
          );
        }
      };

      await runCleanup('reconcilerStop', () => reconciler.stop());
      await runCleanup('workerStop', async () => {
        const res = await worker.stop();
        if (!res.ok) throw new Error(res.errors.join('; '));
      });
      await runCleanup('obliterateQueue', () =>
        obliterateIsolatedBullMqQueue(publisher.getQueue(), prefix),
      );
      await runCleanup('publisherClose', () => publisher.close());
      await runCleanup(
        'serverClose',
        () =>
          new Promise<void>((resolveClose) => {
            server.close(() => {
              resolveClose();
            });
          }),
      );
      await runCleanup('redisKeys', async () => {
        await removeIsolatedRedisNamespaceKeys(redis, prefix);
      });
      await runCleanup('truncateDb', () => truncateTestTables(dbClient));
    }
  }

  async function setupHttpPool(
    baseUrl: string,
    riderCount: number,
    orderCount: number,
    capacity: number,
  ) {
    const setupFailures: Array<{ step: string; index: number; status: number }> = [];

    const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: riderCount,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: capacity,
      }),
    });
    if (evalRes.status !== 201) {
      setupFailures.push({ step: 'eval_actors', index: 0, status: evalRes.status });
      await evalRes.text();
      throw new Error(`POST /api/eval/actors failed (${String(evalRes.status)})`);
    }
    const actors = (await evalRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    if (
      actors.riders.length !== riderCount ||
      actors.restaurants.length !== 1 ||
      actors.customers.length !== 1
    ) {
      throw new Error('Unexpected actor count returned from /api/eval/actors');
    }
    const restaurant = must(actors.restaurants[0]);
    const customer = must(actors.customers[0]);

    await Promise.all(
      actors.riders.map(async (r, i) => {
        const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: 25.61 + (i % 10) * 0.0003,
            lng: 85.12 + Math.floor(i / 10) * 0.0003,
          }),
        });
        const body = (await res.json().catch(() => null)) as { rider_id?: string } | null;
        if (res.status !== 200 || body?.rider_id !== r.id) {
          setupFailures.push({ step: 'rider_location', index: i, status: res.status });
        }
      }),
    );

    const menuRes = await fetch(`${baseUrl}/api/restaurants/${restaurant.id}/menu`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    if (menuRes.status !== 200) {
      setupFailures.push({ step: 'restaurant_menu', index: 0, status: menuRes.status });
      await menuRes.text();
      throw new Error(`GET /api/restaurants/:id/menu failed (${String(menuRes.status)})`);
    }
    const menu = (await menuRes.json()) as { items: Array<{ id: string; price: number }> };
    const firstItem = must(menu.items[0]);
    if (typeof firstItem.price !== 'number' || firstItem.price <= 0) {
      throw new Error('Invalid menu item price');
    }

    let nextOrder = 0;
    await Promise.all(
      Array.from({ length: Math.min(10, orderCount) }, async () => {
        while (nextOrder < orderCount) {
          const idx = nextOrder;
          nextOrder += 1;

          const oRes = await fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': `bo-${String(idx)}-${randomUUID()}`,
            },
            body: JSON.stringify({
              restaurant_id: restaurant.id,
              items: [{ menu_item_id: firstItem.id, quantity: 1 }],
            }),
          });
          if (oRes.status !== 201) {
            setupFailures.push({ step: 'create_order', index: idx, status: oRes.status });
            await oRes.text();
            continue;
          }
          const ob = (await oRes.json()) as {
            id?: string;
            status?: string;
            payment_status?: string;
            total?: number;
          };
          if (
            !ob.id ||
            ob.status !== 'PLACED' ||
            ob.payment_status !== 'PENDING' ||
            typeof ob.total !== 'number' ||
            ob.total <= 0
          ) {
            setupFailures.push({ step: 'create_order_shape', index: idx, status: oRes.status });
            continue;
          }

          const wBody = JSON.stringify({
            id: `evt_bo_${String(idx)}_${randomUUID()}`,
            type: 'payment.succeeded',
            data: { order_id: ob.id, amount: ob.total },
          });
          const ts = Math.floor(Date.now() / 1000);
          const sig = createHmac('sha256', webhookSecret)
            .update(`${String(ts)}.${wBody}`)
            .digest('hex');
          const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Signature': `t=${String(ts)},v1=${sig}`,
            },
            body: wBody,
          });
          const payJson = (await payRes.json().catch(() => null)) as { received?: boolean } | null;
          if (payRes.status !== 200 || payJson?.received !== true) {
            setupFailures.push({ step: 'payment_webhook', index: idx, status: payRes.status });
            continue;
          }

          const accRes = await fetch(`${baseUrl}/api/orders/${ob.id}/status`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${restaurant.token}`,
            },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          const accJson = (await accRes.json().catch(() => null)) as { status?: string } | null;
          if (accRes.status !== 200 || accJson?.status !== 'ACCEPTED') {
            setupFailures.push({ step: 'accept_order', index: idx, status: accRes.status });
            continue;
          }

          const readyRes = await fetch(`${baseUrl}/api/orders/${ob.id}/status`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${restaurant.token}`,
            },
            body: JSON.stringify({ status: 'READY' }),
          });
          const readyJson = (await readyRes.json().catch(() => null)) as { status?: string } | null;
          if (readyRes.status !== 200 || readyJson?.status !== 'READY') {
            setupFailures.push({ step: 'ready_order', index: idx, status: readyRes.status });
            continue;
          }
        }
      }),
    );

    return { actors, setupFailures };
  }

  let outputReport: Record<string, unknown> | undefined;

  try {
    // SCENARIO A: 20 simultaneous acceptances on 1 offer
    const scenarioA = await withScenarioInfra('scenA', async ({ baseUrl }) => {
      const { actors, setupFailures } = await setupHttpPool(baseUrl, 1, 1, 2);
      const riderA = must(actors.riders[0]);
      let offerAId: string | null = null;
      const deadlineA = Date.now() + 10_000;
      while (Date.now() < deadlineA) {
        const res = await fetch(`${baseUrl}/api/riders/${riderA.id}/offers`, {
          headers: { Authorization: `Bearer ${riderA.token}` },
        });
        if (res.status === 200) {
          const body = (await res.json()) as { offers: Array<{ offer_id: string }> };
          if (body.offers[0]) {
            offerAId = body.offers[0].offer_id;
            break;
          }
        } else {
          await res.text();
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!offerAId) throw new Error('Scenario A offer not created');

      const latencies: number[] = [];
      const bodies: AcceptResponseBody[] = [];
      let http200Count = 0;
      let unexpectedHttpFailures = 0;

      await Promise.all(
        Array.from({ length: 20 }, async () => {
          const t0 = performance.now();
          const r = await fetch(`${baseUrl}/api/riders/${riderA.id}/offers/${offerAId}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${riderA.token}` },
          });
          latencies.push(performance.now() - t0);
          if (r.status === 200) {
            http200Count += 1;
            bodies.push((await r.json()) as AcceptResponseBody);
          } else {
            unexpectedHttpFailures += 1;
            await r.text();
          }
        }),
      );

      const dbStats = await dbClient.query<{
        accepted_offers: string;
        accept_events: string;
        reserved: number;
        active_load: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM dispatch_offers WHERE status = 'ACCEPTED') AS accepted_offers,
           (SELECT COUNT(*)::text FROM order_events WHERE type = 'OFFER_ACCEPTED') AS accept_events,
           r.reserved,
           r.active_load
         FROM riders r WHERE r.id = $1::uuid`,
        [riderA.id],
      );
      const st = must(dbStats.rows[0]);
      let invariantsPassed = true;
      try {
        await assertAllInvariantsHold(dbClient);
      } catch {
        invariantsPassed = false;
      }

      const distinctOfferIds = new Set(bodies.map((b) => b.offer_id)).size;
      const distinctOrderIds = new Set(bodies.map((b) => b.order_id)).size;
      const distinctRiderIds = new Set(bodies.map((b) => b.rider_id)).size;
      const distinctAcceptedAt = new Set(bodies.map((b) => b.accepted_at)).size;
      const allAcceptedStatus = bodies.every((b) => b.status === 'ACCEPTED');

      const acceptedOffersCount = Number(st.accepted_offers);
      const offerAcceptedEvents = Number(st.accept_events);
      const stateChanges = acceptedOffersCount === 1 ? 1 : 0;
      const replayCount = Math.max(0, http200Count - stateChanges);

      const passed =
        setupFailures.length === 0 &&
        http200Count === 20 &&
        unexpectedHttpFailures === 0 &&
        distinctOfferIds === 1 &&
        distinctOrderIds === 1 &&
        distinctRiderIds === 1 &&
        distinctAcceptedAt === 1 &&
        allAcceptedStatus &&
        acceptedOffersCount === 1 &&
        offerAcceptedEvents === 1 &&
        st.reserved === 0 &&
        st.active_load === 1 &&
        invariantsPassed;

      return {
        scenario: 'A_20_concurrent_accepts_one_offer',
        passed,
        requests: 20,
        http200Count,
        replayCount,
        unexpectedHttpFailures,
        setupFailureCount: setupFailures.length,
        distinctOfferIds,
        distinctOrderIds,
        distinctRiderIds,
        distinctAcceptedAt,
        acceptedOffersCount,
        offerAcceptedEvents,
        riderReserved: st.reserved,
        riderActiveLoad: st.active_load,
        invariantsPassed,
        httpAcceptanceLatencyMs: summarize(latencies),
      };
    });

    // SCENARIO B: 50 READY orders, 50 riders, capacity 2 -> poll via HTTP -> accept via HTTP
    const scenarioB = await withScenarioInfra('scenB', async ({ baseUrl, publisher }) => {
      const { actors, setupFailures } = await setupHttpPool(baseUrl, 50, 50, 2);
      const tokenByRider = new Map(actors.riders.map((r) => [r.id, r.token]));

      const deadlineB = Date.now() + 20_000;
      while (Date.now() < deadlineB) {
        const cnt = await dbClient.query<{ cnt: string }>(
          `SELECT COUNT(DISTINCT order_id)::text AS cnt FROM dispatch_offers WHERE holds_slot IS TRUE`,
        );
        if (Number(cnt.rows[0]?.cnt ?? 0) >= 50) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      const offersToAccept: Array<{ riderId: string; offerId: string; orderId: string }> = [];
      let pollFailures = 0;
      await Promise.all(
        actors.riders.map(async (r) => {
          const res = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, {
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (res.status !== 200) {
            pollFailures += 1;
            await res.text();
            return;
          }
          const body = (await res.json()) as {
            offers: Array<{ offer_id: string; order_id: string }>;
          };
          for (const off of body.offers) {
            offersToAccept.push({
              riderId: r.id,
              offerId: off.offer_id,
              orderId: off.order_id,
            });
          }
        }),
      );

      const latencies: number[] = [];
      const acceptRecords: Array<{
        requestedRiderId: string;
        requestedOfferId: string;
        requestedOrderId: string;
        body: AcceptResponseBody;
      }> = [];
      let acceptHttpFailures = 0;
      let nextAcc = 0;

      await Promise.all(
        Array.from({ length: 10 }, async () => {
          while (nextAcc < offersToAccept.length) {
            const item = must(offersToAccept[nextAcc]);
            nextAcc += 1;
            const token = must(tokenByRider.get(item.riderId));
            const t0 = performance.now();
            const res = await fetch(
              `${baseUrl}/api/riders/${item.riderId}/offers/${item.offerId}/accept`,
              {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
              },
            );
            latencies.push(performance.now() - t0);
            if (res.status === 200) {
              acceptRecords.push({
                requestedRiderId: item.riderId,
                requestedOfferId: item.offerId,
                requestedOrderId: item.orderId,
                body: (await res.json()) as AcceptResponseBody,
              });
            } else {
              acceptHttpFailures += 1;
              await res.text();
            }
          }
        }),
      );

      const persistedRows = await dbClient.query<{
        id: string;
        order_id: string;
        rider_id: string;
        status: string;
        accepted_at: Date | null;
      }>(`SELECT id, order_id, rider_id, status, accepted_at FROM dispatch_offers`);
      const persistedById = new Map(persistedRows.rows.map((r) => [r.id.toLowerCase(), r]));

      let incorrectAssignments = 0;
      for (const rec of acceptRecords) {
        const dbRow = persistedById.get(rec.requestedOfferId.toLowerCase());
        if (
          !dbRow ||
          rec.body.offer_id !== rec.requestedOfferId ||
          rec.body.rider_id !== rec.requestedRiderId ||
          rec.body.order_id !== rec.requestedOrderId ||
          rec.body.status !== 'ACCEPTED' ||
          dbRow.rider_id.toLowerCase() !== rec.requestedRiderId.toLowerCase() ||
          dbRow.order_id.toLowerCase() !== rec.requestedOrderId.toLowerCase() ||
          !dbRow.accepted_at ||
          rec.body.accepted_at !== dbRow.accepted_at.toISOString()
        ) {
          incorrectAssignments += 1;
        }
      }

      const bStats = await dbClient.query<{
        created_orders: string;
        paid_orders: string;
        ready_orders: string;
        distinct_offered: string;
        distinct_assigned: string;
        double_assignments: string;
        dup_accept_events: string;
        total_accept_events: string;
        cap_violations: string;
        reserved_mismatches: string;
        active_load_mismatches: string;
      }>(`
        SELECT
          (SELECT COUNT(*)::text FROM orders) AS created_orders,
          (SELECT COUNT(*)::text FROM orders WHERE payment_status = 'SUCCEEDED') AS paid_orders,
          (SELECT COUNT(*)::text FROM orders WHERE status = 'READY') AS ready_orders,
          (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers) AS distinct_offered,
          (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers WHERE status = 'ACCEPTED') AS distinct_assigned,
          (SELECT COUNT(*)::text FROM (SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1) s) AS double_assignments,
          (SELECT COUNT(*)::text FROM (SELECT order_id FROM order_events WHERE type = 'OFFER_ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1) e) AS dup_accept_events,
          (SELECT COUNT(*)::text FROM order_events WHERE type = 'OFFER_ACCEPTED') AS total_accept_events,
          (SELECT COUNT(*)::text FROM riders WHERE reserved + active_load > capacity) AS cap_violations,
          (SELECT COUNT(*)::text FROM riders r WHERE r.reserved <> (SELECT COUNT(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'PENDING')) AS reserved_mismatches,
          (SELECT COUNT(*)::text FROM riders r WHERE r.active_load <> (SELECT COUNT(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'ACCEPTED')) AS active_load_mismatches
      `);

      const dbLat = await dbClient.query<{
        ready_to_offer_ms: number;
        offer_to_accept_ms: number;
      }>(`
        SELECT
          (EXTRACT(EPOCH FROM (d.offered_at - o.ready_at)) * 1000)::double precision AS ready_to_offer_ms,
          (EXTRACT(EPOCH FROM (d.accepted_at - d.offered_at)) * 1000)::double precision AS offer_to_accept_ms
        FROM dispatch_offers d
        JOIN orders o ON o.id = d.order_id
        WHERE d.status = 'ACCEPTED' AND o.ready_at IS NOT NULL AND d.accepted_at IS NOT NULL
      `);

      let measurementErrors = 0;
      const readyToOfferMs: number[] = [];
      const offerToAcceptMs: number[] = [];
      for (const r of dbLat.rows) {
        if (!Number.isFinite(r.ready_to_offer_ms) || r.ready_to_offer_ms < 0) {
          measurementErrors += 1;
        } else {
          readyToOfferMs.push(r.ready_to_offer_ms);
        }
        if (!Number.isFinite(r.offer_to_accept_ms) || r.offer_to_accept_ms < 0) {
          measurementErrors += 1;
        } else {
          offerToAcceptMs.push(r.offer_to_accept_ms);
        }
      }

      const failedQueueJobs = await publisher.getQueue().getJobCountByTypes('failed');
      let invariantsPassed = true;
      try {
        await assertAllInvariantsHold(dbClient);
      } catch {
        invariantsPassed = false;
      }

      const bs = must(bStats.rows[0]);
      const createdOrders = Number(bs.created_orders);
      const paidOrders = Number(bs.paid_orders);
      const readyOrders = Number(bs.ready_orders);
      const distinctOrdersOffered = Number(bs.distinct_offered);
      const distinctOffersCollected = new Set(offersToAccept.map((o) => o.offerId)).size;
      const distinctOrdersAssigned = Number(bs.distinct_assigned);
      const doubleAssignments = Number(bs.double_assignments);
      const duplicateAcceptanceEvents = Number(bs.dup_accept_events);
      const totalAcceptanceEvents = Number(bs.total_accept_events);
      const duplicateAcceptances = Math.max(0, acceptRecords.length - distinctOrdersAssigned);
      const unexpectedHttpFailures = pollFailures + acceptHttpFailures + setupFailures.length;
      const capacityViolations = Number(bs.cap_violations);
      const counterMismatches = Number(bs.reserved_mismatches) + Number(bs.active_load_mismatches);

      const passed =
        createdOrders === 50 &&
        paidOrders === 50 &&
        readyOrders === 50 &&
        distinctOrdersOffered === 50 &&
        distinctOffersCollected === 50 &&
        acceptRecords.length === 50 &&
        distinctOrdersAssigned === 50 &&
        totalAcceptanceEvents === 50 &&
        incorrectAssignments === 0 &&
        duplicateAcceptances === 0 &&
        duplicateAcceptanceEvents === 0 &&
        doubleAssignments === 0 &&
        unexpectedHttpFailures === 0 &&
        capacityViolations === 0 &&
        counterMismatches === 0 &&
        failedQueueJobs === 0 &&
        measurementErrors === 0 &&
        invariantsPassed;

      return {
        scenario: 'B_50_orders_50_riders_cap2_http',
        passed,
        createdOrders,
        paidOrders,
        readyOrders,
        distinctOrdersOffered,
        distinctOffersCollected,
        successfulAcceptances: acceptRecords.length,
        distinctOrdersAssigned,
        totalAcceptanceEvents,
        incorrectAssignments,
        duplicateAcceptances,
        duplicateAcceptanceEvents,
        doubleAssignments,
        unexpectedHttpFailures,
        capacityViolations,
        counterMismatches,
        failedQueueJobs,
        measurementErrors,
        invariantsPassed,
        httpAcceptanceLatencyMs: summarize(latencies),
        dbReadyToOfferLatencyMs: summarize(readyToOfferMs),
        dbOfferToAcceptLatencyMs: summarize(offerToAcceptMs),
      };
    });

    const ok = scenarioA.passed && scenarioB.passed;
    if (!ok) {
      process.exitCode = 1;
    }
    outputReport = {
      ok,
      measurementScope: 'in_process_api_worker_reconciler',
      scenarioA,
      scenarioB,
    };
  } finally {
    const closeResource = async (label: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        cleanupErrors.push(`${label}: ${err instanceof Error ? err.message : 'close error'}`);
      }
    };
    await closeResource('dbClientEnd', () => dbClient.end());
    await closeResource('closePrisma', () => closePrismaClient());
    await closeResource('closeRedis', () => closeRedisClient());

    if (cleanupErrors.length > 0) {
      process.exitCode = 1;
      console.error(JSON.stringify({ ok: false, cleanupErrors }, null, 2));
    }
  }

  if (cleanupErrors.length === 0) {
    console.log(JSON.stringify(outputReport, null, 2));
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
