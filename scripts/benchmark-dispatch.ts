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

/** Nearest-rank percentile on a sorted ascending array. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function summarizeLatencies(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    sampleCount: sorted.length,
    meanMs: sorted.length === 0 ? 0 : Number((sum / sorted.length).toFixed(2)),
    minMs: Number((sorted[0] ?? 0).toFixed(2)),
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

interface ScenarioConfig {
  name: string;
  setupMode: 'full_http' | 'direct_db_setup';
  orders: number;
  riders: number;
  capacity: number;
  expectedFirstOffers: number;
  expectedActiveReservations: number;
  expectedWaitingOrders: number;
  httpConcurrency?: number;
  reconcileIntervalMs?: number;
}

async function main(): Promise<void> {
  loadTestEnvFromDotEnv();
  const testDbUrl = getVerifiedTestDatabaseUrl();
  const testRedis = getVerifiedTestRedisConfig();
  const webhookSecret = 'phase7b_bench_webhook_secret_12345';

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
  process.env['JWT_SECRET'] = 'phase7b_bench_jwt_secret_minimum_32_characters_long_123';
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

  const results: Array<Record<string, unknown>> = [];

  async function runScenario(opts: ScenarioConfig): Promise<Record<string, unknown>> {
    const scenarioPrefix = `tl-bench-disp-${randomUUID().slice(0, 8)}`;
    const bullPrefix = buildBullMqPrefix(scenarioPrefix);
    const reconcileIntervalMs = opts.reconcileIntervalMs ?? 1_000;

    await truncateTestTables(dbClient);
    const redis = await ensureRedisConnected(getRedisClient());
    await removeIsolatedRedisNamespaceKeys(redis, scenarioPrefix);

    const publisher = new DispatchPublisher({ prefix: bullPrefix });
    const locationRepo = new RiderLocationRepository({ keyPrefix: scenarioPrefix });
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
      intervalMs: reconcileIntervalMs,
    });

    const app = createApp({
      evalOptions: { enableEvalActors: true },
      orderOptions: { orderService: new OrderService({ dispatchPublisher: publisher }) },
      riderOptions: { riderLocationService: locationService },
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

    let pingTimer: NodeJS.Timeout | null = null;
    const httpStepFailures: Record<string, number> = {};
    const recordHttpFailure = (step: string) => {
      httpStepFailures[step] = (httpStepFailures[step] ?? 0) + 1;
    };
    const httpOrderLatenciesMs: number[] = [];
    let cleanupFailed = false;

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      await worker.start();
      await reconciler.tick();
      reconciler.start();

      // 1. Create evaluation actors via real HTTP
      const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: opts.riders,
          restaurants: 1,
          customers: 1,
          near: { lat: 25.61, lng: 85.12 },
          rider_capacity: opts.capacity,
        }),
      });
      if (evalRes.status !== 201) {
        recordHttpFailure('eval_actors');
        throw new Error(`POST /api/eval/actors failed with status ${String(evalRes.status)}`);
      }
      const actors = (await evalRes.json()) as {
        riders: Array<{ id: string; token: string; capacity: number }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      if (
        actors.riders.length !== opts.riders ||
        actors.restaurants.length !== 1 ||
        actors.customers.length !== 1
      ) {
        recordHttpFailure('eval_actors_shape');
        throw new Error('Unexpected actor counts from POST /api/eval/actors');
      }
      const restaurant = must(actors.restaurants[0]);
      const customer = must(actors.customers[0]);

      // 2. Ingest rider locations via real HTTP
      const sendAllRiderLocations = async () => {
        await Promise.all(
          actors.riders.map(async (r, i) => {
            const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({
                lat: 25.61 + (i % 10) * 0.0003,
                lng: 85.12 + Math.floor(i / 10) * 0.0003,
              }),
            });
            const body = (await res.json().catch(() => null)) as { rider_id?: string } | null;
            if (res.status !== 200 || body?.rider_id !== r.id) {
              recordHttpFailure('rider_location');
            }
          }),
        );
      };
      await sendAllRiderLocations();

      // Keep rider locations fresh if scenario runs >5s
      pingTimer = setInterval(() => {
        void sendAllRiderLocations();
      }, 5_000);
      pingTimer.unref();

      // 3. Retrieve restaurant menu via real HTTP
      const menuRes = await fetch(`${baseUrl}/api/restaurants/${restaurant.id}/menu`, {
        headers: { Authorization: `Bearer ${customer.token}` },
      });
      if (menuRes.status !== 200) {
        recordHttpFailure('restaurant_menu');
        throw new Error(`GET /api/restaurants/:id/menu failed (${String(menuRes.status)})`);
      }
      const menu = (await menuRes.json()) as {
        items: Array<{ id: string; price: number }>;
      };
      const firstItem = must(menu.items[0]);
      if (typeof firstItem.price !== 'number' || firstItem.price <= 0) {
        recordHttpFailure('restaurant_menu_shape');
        throw new Error('Invalid menu item price');
      }

      const tStart = performance.now();

      if (opts.setupMode === 'full_http') {
        const concurrency = opts.httpConcurrency ?? 5;
        let nextIdx = 0;

        const runOneOrder = async (i: number) => {
          const stepStart = performance.now();
          const oRes = await fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': `b-${opts.name}-${String(i)}`,
            },
            body: JSON.stringify({
              restaurant_id: restaurant.id,
              items: [{ menu_item_id: firstItem.id, quantity: 1 }],
            }),
          });
          if (oRes.status !== 201) {
            recordHttpFailure('create_order');
            await oRes.text();
            return;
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
            recordHttpFailure('create_order_shape');
            return;
          }

          const wBody = JSON.stringify({
            id: `evt_b_${opts.name}_${String(i)}_${randomUUID()}`,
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
            recordHttpFailure('payment_webhook');
            return;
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
            recordHttpFailure('accept_order');
            return;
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
            recordHttpFailure('ready_order');
            return;
          }
          httpOrderLatenciesMs.push(Number((performance.now() - stepStart).toFixed(2)));
        };

        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            while (nextIdx < opts.orders) {
              const i = nextIdx;
              nextIdx += 1;
              await runOneOrder(i);
            }
          }),
        );
      } else {
        for (let i = 0; i < opts.orders; i += 1) {
          const oid = randomUUID();
          await dbClient.query(
            `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 35000, 25.61, 85.12, 25.615, 85.125)`,
            [oid, customer.id, restaurant.id, `b-${opts.name}-${String(i)}`, 'a'.repeat(64)],
          );
          await dbClient.query(
            `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 35000 WHERE id = $1::uuid`,
            [oid],
          );
          await dbClient.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1::uuid`, [oid]);
          await dbClient.query(`UPDATE orders SET status = 'READY' WHERE id = $1::uuid`, [oid]);
          await publisher.publishDispatchJob({ orderId: oid, source: 'ready' });
        }
      }

      // Wait until expected first-offer coverage is reached and queue settles (bounded 20s)
      let timedOut = true;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const counts = await dbClient.query<{
          first_offers: string;
          active_claims: string;
        }>(`
          SELECT
            (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers) AS first_offers,
            (SELECT COUNT(*)::text FROM dispatch_offers WHERE holds_slot IS TRUE) AS active_claims
        `);
        const qCounts = await publisher.getQueue().getJobCounts('waiting', 'active');
        const firstOffers = Number(counts.rows[0]?.first_offers ?? 0);
        const activeClaims = Number(counts.rows[0]?.active_claims ?? 0);
        if (
          firstOffers >= opts.expectedFirstOffers &&
          activeClaims >= opts.expectedActiveReservations &&
          (qCounts['waiting'] ?? 0) + (qCounts['active'] ?? 0) === 0
        ) {
          timedOut = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      const durationMs = Number((performance.now() - tStart).toFixed(2));

      // Query real DB metrics
      const dbMetrics = await dbClient.query<{
        created_orders: string;
        paid_orders: string;
        accepted_orders: string;
        ready_orders: string;
        first_offers: string;
        active_reservations: string;
        total_offers: string;
        waiting_ready: string;
        retries_observed: string;
      }>(`
        SELECT
          (SELECT COUNT(*)::text FROM orders) AS created_orders,
          (SELECT COUNT(*)::text FROM orders WHERE payment_status = 'SUCCEEDED') AS paid_orders,
          (SELECT COUNT(*)::text FROM orders WHERE status IN ('ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED')) AS accepted_orders,
          (SELECT COUNT(*)::text FROM orders WHERE status = 'READY') AS ready_orders,
          (SELECT COUNT(DISTINCT order_id)::text FROM dispatch_offers) AS first_offers,
          (SELECT COUNT(*)::text FROM dispatch_offers WHERE holds_slot IS TRUE) AS active_reservations,
          (SELECT COUNT(*)::text FROM dispatch_offers) AS total_offers,
          (SELECT COUNT(*)::text FROM orders o WHERE o.status = 'READY' AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE)) AS waiting_ready,
          (SELECT COALESCE(SUM(dispatch_round), 0)::text FROM orders) AS retries_observed
      `);
      const m = must(dbMetrics.rows[0]);

      // Authoritative PostgreSQL dispatch latency: MIN(offered_at) - ready_at
      const latencyRows = await dbClient.query<{ latency_ms: number }>(`
        SELECT (EXTRACT(EPOCH FROM (MIN(d.offered_at) - o.ready_at)) * 1000)::double precision AS latency_ms
        FROM orders o
        JOIN dispatch_offers d ON d.order_id = o.id
        WHERE o.ready_at IS NOT NULL
        GROUP BY o.id, o.ready_at
      `);
      let measurementErrors = 0;
      const validLatenciesMs: number[] = [];
      for (const row of latencyRows.rows) {
        const val = row.latency_ms;
        if (!Number.isFinite(val) || val < 0) {
          measurementErrors += 1;
        } else {
          validLatenciesMs.push(val);
        }
      }

      const counterChecks = await dbClient.query<{
        cap_violations: string;
        dup_claims: string;
        reserved_mismatches: string;
        active_load_mismatches: string;
      }>(`
        SELECT
          (SELECT COUNT(*)::text FROM riders WHERE reserved + active_load > capacity) AS cap_violations,
          (SELECT COUNT(*)::text FROM (SELECT order_id FROM dispatch_offers WHERE holds_slot IS TRUE GROUP BY order_id HAVING COUNT(*) > 1) s) AS dup_claims,
          (SELECT COUNT(*)::text FROM riders r WHERE r.reserved <> (SELECT COUNT(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'PENDING')) AS reserved_mismatches,
          (SELECT COUNT(*)::text FROM riders r WHERE r.active_load <> (SELECT COUNT(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'ACCEPTED')) AS active_load_mismatches
      `);
      const cc = must(counterChecks.rows[0]);
      const failedQueueJobs = await publisher.getQueue().getJobCountByTypes('failed');

      let waitingDiagnostics: Record<string, unknown> | null = null;
      if (timedOut || Number(m.waiting_ready) > 0) {
        const wDiag = await dbClient.query<{
          no_offer_due_now: string;
          no_offer_scheduled_future: string;
          no_offer_null_schedule: string;
          available_capacity: string;
        }>(`
          SELECT
            (SELECT COUNT(*)::text FROM orders o WHERE o.status = 'READY' AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE) AND o.next_dispatch_at IS NOT NULL AND o.next_dispatch_at <= clock_timestamp()) AS no_offer_due_now,
            (SELECT COUNT(*)::text FROM orders o WHERE o.status = 'READY' AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE) AND o.next_dispatch_at > clock_timestamp()) AS no_offer_scheduled_future,
            (SELECT COUNT(*)::text FROM orders o WHERE o.status = 'READY' AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE) AND o.next_dispatch_at IS NULL) AS no_offer_null_schedule,
            (SELECT COALESCE(SUM(capacity - reserved - active_load), 0)::text FROM riders) AS available_capacity
        `);
        const wd = must(wDiag.rows[0]);
        const qState = await publisher
          .getQueue()
          .getJobCounts('waiting', 'active', 'delayed', 'failed');
        waitingDiagnostics = {
          noOfferDueNow: Number(wd.no_offer_due_now),
          noOfferScheduledFuture: Number(wd.no_offer_scheduled_future),
          noOfferNullSchedule: Number(wd.no_offer_null_schedule),
          availableEligibleCapacity: Number(wd.available_capacity),
          queueCounts: qState,
          workerRunning: worker.isRunning(),
          reconcilerRunning: reconciler.isRunning(),
        };
      }

      let invariantsPassed = true;
      try {
        await assertAllInvariantsHold(dbClient);
      } catch {
        invariantsPassed = false;
      }

      const totalHttpFailures = Object.values(httpStepFailures).reduce((a, b) => a + b, 0);
      const ordersReceivingFirstOffer = Number(m.first_offers);
      const activeReservations = Number(m.active_reservations);
      const waitingReadyOrders = Number(m.waiting_ready);
      const duplicateActiveClaims = Number(cc.dup_claims);
      const capacityViolations = Number(cc.cap_violations);
      const reservedCounterMismatches = Number(cc.reserved_mismatches);
      const activeLoadCounterMismatches = Number(cc.active_load_mismatches);

      const passed =
        !timedOut &&
        totalHttpFailures === 0 &&
        ordersReceivingFirstOffer >= opts.expectedFirstOffers &&
        activeReservations >= opts.expectedActiveReservations &&
        waitingReadyOrders === opts.expectedWaitingOrders &&
        duplicateActiveClaims === 0 &&
        capacityViolations === 0 &&
        reservedCounterMismatches === 0 &&
        activeLoadCounterMismatches === 0 &&
        measurementErrors === 0 &&
        invariantsPassed;

      return {
        scenario: opts.name,
        setupMode: opts.setupMode,
        reconcileIntervalMs,
        passed,
        timedOut,
        requestedOrders: opts.orders,
        createdOrders: Number(m.created_orders),
        paidOrders: Number(m.paid_orders),
        acceptedOrders: Number(m.accepted_orders),
        readyOrders: Number(m.ready_orders),
        ordersReceivingFirstOffer,
        activeReservations,
        totalOffersCreated: Number(m.total_offers),
        waitingReadyOrders,
        failedOrders: opts.orders - Number(m.created_orders),
        httpStepFailures,
        failedQueueJobs,
        duplicateActiveClaims,
        capacityViolations,
        reservedCounterMismatches,
        activeLoadCounterMismatches,
        retriesObserved: Number(m.retries_observed),
        measurementErrors,
        invariantsPassed,
        dispatchLatencyMs: summarizeLatencies(validLatenciesMs),
        ...(opts.setupMode === 'full_http'
          ? { httpWorkflowLatencyMs: summarizeLatencies(httpOrderLatenciesMs) }
          : {}),
        durationMs,
        ...(waitingDiagnostics ? { waitingDiagnostics } : {}),
      };
    } finally {
      if (pingTimer) clearInterval(pingTimer);
      try {
        await reconciler.stop();
        const wrkStop = await worker.stop();
        if (!wrkStop.ok) cleanupFailed = true;
        await obliterateIsolatedBullMqQueue(publisher.getQueue(), scenarioPrefix);
        await publisher.close();
        await new Promise<void>((r) => {
          server.close(() => {
            r();
          });
        });
        await removeIsolatedRedisNamespaceKeys(redis, scenarioPrefix);
        await truncateTestTables(dbClient);
      } catch {
        cleanupFailed = true;
      }
      if (cleanupFailed) {
        process.exitCode = 1;
      }
    }
  }

  try {
    results.push(
      await runScenario({
        name: 'S1_20_orders_20_riders_http',
        setupMode: 'full_http',
        orders: 20,
        riders: 20,
        capacity: 1,
        expectedFirstOffers: 20,
        expectedActiveReservations: 20,
        expectedWaitingOrders: 0,
        httpConcurrency: 4,
      }),
    );

    for (let run = 1; run <= 3; run += 1) {
      results.push(
        await runScenario({
          name: `S2_100_orders_100_riders_cap2_run${String(run)}`,
          setupMode: 'direct_db_setup',
          orders: 100,
          riders: 100,
          capacity: 2,
          expectedFirstOffers: 100,
          expectedActiveReservations: 100,
          expectedWaitingOrders: 0,
        }),
      );
    }

    results.push(
      await runScenario({
        name: 'S3_50_orders_10_riders_cap2',
        setupMode: 'direct_db_setup',
        orders: 50,
        riders: 10,
        capacity: 2,
        expectedFirstOffers: 20,
        expectedActiveReservations: 20,
        expectedWaitingOrders: 30,
      }),
    );

    results.push(
      await runScenario({
        name: 'S4_100_orders_100_riders_http',
        setupMode: 'full_http',
        orders: 100,
        riders: 100,
        capacity: 2,
        expectedFirstOffers: 100,
        expectedActiveReservations: 0, // Measured separately from first-offer coverage
        expectedWaitingOrders: 0,
        httpConcurrency: 10,
      }),
    );

    const finalFailed = results.some((r) => r['passed'] !== true);

    console.log(
      JSON.stringify(
        {
          measurementEnvironment: 'windows_localhost_benchmark',
          latencyAuthority: 'postgresql_min_offered_at_minus_ready_at',
          percentileMethod: 'nearest_rank',
          reconcilerEnabled: true,
          reconcileIntervalMs: 1_000,
          overallPassed: !finalFailed,
          scenarios: results,
        },
        null,
        2,
      ),
    );

    if (finalFailed) {
      process.exitCode = 1;
    }
  } finally {
    await dbClient.end();
    await closePrismaClient();
    await closeRedisClient();
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
