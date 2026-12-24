import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { openTestClient, truncateTestTables } from '../tests/database/helpers/test-database.js';
import {
  obliterateIsolatedBullMqQueue,
  removeIsolatedRedisNamespaceKeys,
} from '../tests/database/helpers/test-redis.js';
import {
  acquireSimulatorAdvisoryLock,
  loadSimulatorTestEnv,
  readDevDbBusinessCounts,
  releaseSimulatorAdvisoryLock,
} from './simulator/sim-config.js';
import { summarizeLatencies } from './simulator/sim-metrics.js';

export interface BenchmarkStageEvaluationInput {
  concurrentSubscribers: number;
  requiredMinDurationMs: number;
  actualSustainedDurationMs: number;
  connectionsAttempted: number;
  connectionsEstablished: number;
  expectedLocationDeliveries: number;
  observedLocationDeliveries: number;
  missingUpdates: number;
  duplicateEvents: number;
  unexpectedDisconnects: number;
  incorrectOrderEvents: number;
  incorrectRiderEvents: number;
  incorrectCoordinateEvents: number;
}

export interface BenchmarkEvaluationInput {
  setupOk: boolean;
  unexpectedExits: string[];
  cleanupErrors: string[];
  devUnchanged: boolean;
  stages: BenchmarkStageEvaluationInput[];
}

export interface BenchmarkEvaluationResult {
  ok: boolean;
  failures: string[];
}

export function evaluateBenchmarkResult(
  input: BenchmarkEvaluationInput,
): BenchmarkEvaluationResult {
  const failures: string[] = [];
  if (!input.setupOk) {
    failures.push('Setup failed');
  }
  if (input.unexpectedExits.length > 0) {
    failures.push(`Unexpected process exits: ${input.unexpectedExits.join('; ')}`);
  }
  if (input.cleanupErrors.length > 0) {
    failures.push(`Cleanup errors: ${input.cleanupErrors.join('; ')}`);
  }
  if (!input.devUnchanged) {
    failures.push('Development database counts changed or could not be verified');
  }
  if (input.stages.length === 0) {
    failures.push('No benchmark stages executed');
  }
  for (const s of input.stages) {
    const label = `stage(${String(s.concurrentSubscribers)})`;
    if (s.actualSustainedDurationMs < s.requiredMinDurationMs) {
      failures.push(
        `${label} sustained duration ${String(s.actualSustainedDurationMs)}ms < required ${String(s.requiredMinDurationMs)}ms`,
      );
    }
    if (s.connectionsEstablished < s.connectionsAttempted) {
      failures.push(
        `${label} established ${String(s.connectionsEstablished)} < attempted ${String(s.connectionsAttempted)}`,
      );
    }
    if (s.observedLocationDeliveries < s.expectedLocationDeliveries || s.missingUpdates > 0) {
      failures.push(
        `${label} missing updates: expected=${String(s.expectedLocationDeliveries)} observed=${String(s.observedLocationDeliveries)} missing=${String(s.missingUpdates)}`,
      );
    }
    if (s.duplicateEvents > 0) {
      failures.push(`${label} duplicate events=${String(s.duplicateEvents)}`);
    }
    if (s.unexpectedDisconnects > 0) {
      failures.push(`${label} unexpected disconnects=${String(s.unexpectedDisconnects)}`);
    }
    if (s.incorrectOrderEvents > 0) {
      failures.push(`${label} incorrect order events=${String(s.incorrectOrderEvents)}`);
    }
    if (s.incorrectRiderEvents > 0) {
      failures.push(`${label} incorrect rider events=${String(s.incorrectRiderEvents)}`);
    }
    if (s.incorrectCoordinateEvents > 0) {
      failures.push(`${label} incorrect coordinate events=${String(s.incorrectCoordinateEvents)}`);
    }
  }
  return {
    ok: failures.length === 0,
    failures,
  };
}

interface BenchStream {
  orderId: string;
  expectedRiderId: string;
  connectLatencyMs: number;
  snapshotLatencyMs: number;
  locationLatenciesMs: number[];
  statusLatenciesMs: number[];
  receivedSeqs: Set<number>;
  eventsReceived: number;
  unexpectedDisconnect: boolean;
  incorrectOrderEvents: number;
  incorrectRiderEvents: number;
  incorrectCoordinateEvents: number;
  seenIds: Set<string>;
  duplicateEvents: number;
  close: () => void;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.unref();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') {
        s.close(() => {
          rej(new Error('Port error'));
        });
        return;
      }
      const { port } = addr;
      s.close((err) => {
        if (err) rej(err);
        else res(port);
      });
    });
  });
}

async function waitForReady(baseUrl: string): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(2_000) });
      if (r.status === 200) {
        await r.text();
        return;
      }
      await r.text();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`API ${baseUrl} did not become ready`);
}

function signWebhook(rawBody: string, secret: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret)
    .update(`${String(ts)}.${rawBody}`)
    .digest('hex');
  return `t=${String(ts)},v1=${mac}`;
}

async function mustJson<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} failed with HTTP ${String(res.status)}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

async function mustOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${label} failed with HTTP ${String(res.status)}: ${text.slice(0, 300)}`);
  }
  await res.text();
}

export function computeRiderSequenceCoords(
  riderIdx: number,
  seq: number,
): { lat: number; lng: number } {
  return {
    lat: Number((25.61 + seq * 0.001 + riderIdx * 0.00001).toFixed(5)),
    lng: Number((85.12 + seq * 0.001 + (9 - riderIdx) * 0.00001).toFixed(5)),
  };
}

function connectBenchSse(
  url: string,
  token: string,
  expectedOrderId: string,
  expectedRiderId: string,
  expectedRiderIdx: number,
  pingSentAtBySeq: Map<number, number>,
  statusSentAtByOrder: Map<string, number>,
): Promise<BenchStream> {
  return new Promise((resolveStream, rejectStream) => {
    const tStart = performance.now();
    const parsedUrl = new URL(url);
    const stream: BenchStream = {
      orderId: expectedOrderId,
      expectedRiderId,
      connectLatencyMs: 0,
      snapshotLatencyMs: 0,
      locationLatenciesMs: [],
      statusLatenciesMs: [],
      receivedSeqs: new Set<number>(),
      eventsReceived: 0,
      unexpectedDisconnect: false,
      incorrectOrderEvents: 0,
      incorrectRiderEvents: 0,
      incorrectCoordinateEvents: 0,
      seenIds: new Set<string>(),
      duplicateEvents: 0,
      close: () => {
        req.destroy();
      },
    };

    let buf = '';
    let resolved = false;
    let closedIntentionally = false;
    stream.close = () => {
      closedIntentionally = true;
      req.destroy();
    };

    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: Number(parsedUrl.port),
        path: parsedUrl.pathname,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
      },
      (res) => {
        stream.connectLatencyMs = performance.now() - tStart;
        if ((res.statusCode ?? 0) !== 200) {
          rejectStream(new Error(`SSE returned status ${String(res.statusCode)}`));
          return;
        }
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let idx = buf.indexOf('\n\n');
          while (idx !== -1) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const lines = raw.split(/\r?\n/);
            let id = '';
            let ev = '';
            let dataStr = '';
            for (const l of lines) {
              if (l.startsWith('id:')) id = l.slice(3).trim();
              else if (l.startsWith('event:')) ev = l.slice(6).trim();
              else if (l.startsWith('data:')) dataStr += l.slice(5).trim();
            }
            if (dataStr) {
              stream.eventsReceived += 1;
              if (id) {
                if (stream.seenIds.has(id)) stream.duplicateEvents += 1;
                stream.seenIds.add(id);
              }
              const payload = JSON.parse(dataStr) as {
                order_id?: string;
                rider?: { id?: string; lat?: number; lng?: number } | null;
              };
              if (payload.order_id && payload.order_id !== expectedOrderId) {
                stream.incorrectOrderEvents += 1;
              }
              if (payload.rider?.id && payload.rider.id !== expectedRiderId) {
                stream.incorrectRiderEvents += 1;
              }
              if (ev === 'snapshot' && !resolved) {
                stream.snapshotLatencyMs = performance.now() - tStart;
                resolved = true;
                resolveStream(stream);
              } else if (
                ev === 'location' &&
                typeof payload.rider?.lat === 'number' &&
                typeof payload.rider.lng === 'number'
              ) {
                const seq = Math.floor((payload.rider.lat - 25.61 + 1e-7) / 0.001);
                const expectedCoords = computeRiderSequenceCoords(expectedRiderIdx, seq);
                if (
                  Math.abs(payload.rider.lat - expectedCoords.lat) > 5e-6 ||
                  Math.abs(payload.rider.lng - expectedCoords.lng) > 5e-6
                ) {
                  stream.incorrectCoordinateEvents += 1;
                }
                const sentAt = pingSentAtBySeq.get(seq);
                if (sentAt !== undefined) {
                  if (stream.receivedSeqs.has(seq)) {
                    stream.duplicateEvents += 1;
                  } else {
                    stream.receivedSeqs.add(seq);
                    stream.locationLatenciesMs.push(performance.now() - sentAt);
                  }
                }
              } else if (ev === 'status') {
                const sentAt = statusSentAtByOrder.get(expectedOrderId);
                if (sentAt !== undefined) {
                  stream.statusLatenciesMs.push(performance.now() - sentAt);
                }
              }
            }
            idx = buf.indexOf('\n\n');
          }
        });
        res.on('close', () => {
          if (!closedIntentionally) stream.unexpectedDisconnect = true;
        });
      },
    );
    req.on('error', (err) => {
      if (!resolved) rejectStream(err);
    });
    req.end();
  });
}

async function main(): Promise<number> {
  const { testDbUrl, devDbUrl, testRedis } = loadSimulatorTestEnv();
  const beforeDev = await readDevDbBusinessCounts(devDbUrl);
  const dbClient = await openTestClient();
  const prefix = `tl-test-bench-track-${String(Date.now())}`;
  const bullPrefix = `${prefix}-bull`;
  const webhookSecret = process.env['PAYMENT_WEBHOOK_SECRET'] ?? 'phase7d_sim_webhook_secret_12345';

  const portA = await allocateFreePort();
  const portB = await allocateFreePort();
  const urlA = `http://127.0.0.1:${String(portA)}`;
  const urlB = `http://127.0.0.1:${String(portB)}`;

  const envBase: Record<string, string> = {
    NODE_ENV: 'development',
    LOG_LEVEL: 'warn',
    DATABASE_URL: testDbUrl,
    TEST_DATABASE_URL: testDbUrl,
    DATABASE_POOL_MAX: '20',
    REDIS_URL: testRedis.url,
    REDIS_KEY_PREFIX: prefix,
    ENABLE_EVAL_ACTORS: 'true',
    JWT_SECRET:
      process.env['JWT_SECRET'] ?? 'phase7d_sim_jwt_secret_minimum_32_characters_long_12345',
    PAYMENT_WEBHOOK_SECRET: webhookSecret,
  };

  let procA: ChildProcess | null = null;
  let procB: ChildProcess | null = null;
  let worker: ChildProcess | null = null;
  let redis: Redis | null = null;
  let queueConn: Redis | null = null;
  let queue: Queue | null = null;
  let lockAcquired = false;
  let setupOk = false;
  let scriptError: string | null = null;
  const unexpectedExits: string[] = [];
  const cleanupErrors: string[] = [];
  const stageReports: Array<BenchmarkStageEvaluationInput & Record<string, unknown>> = [];
  const statusLatenciesMs: number[] = [];

  try {
    await acquireSimulatorAdvisoryLock(dbClient);
    lockAcquired = true;
    await truncateTestTables(dbClient);
    redis = new Redis(testRedis.url, { maxRetriesPerRequest: null });
    queueConn = redis.duplicate({ maxRetriesPerRequest: null });
    queue = new Queue('tl-dispatch', { connection: queueConn, prefix: bullPrefix });

    procA = spawn(process.execPath, [resolve('dist/server.js')], {
      env: { ...process.env, ...envBase, PORT: String(portA) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procB = spawn(process.execPath, [resolve('dist/server.js')], {
      env: { ...process.env, ...envBase, PORT: String(portB) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    worker = spawn(process.execPath, [resolve('dist/worker.js')], {
      env: { ...process.env, ...envBase },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const [name, p] of [
      ['api-a', procA],
      ['api-b', procB],
      ['worker', worker],
    ] as const) {
      p.stdout?.on('data', () => undefined);
      p.stderr?.on('data', () => undefined);
      p.once('exit', (code, sig) => {
        unexpectedExits.push(`${name}:code=${String(code)},sig=${String(sig)}`);
      });
    }

    await Promise.all([waitForReady(urlA), waitForReady(urlB)]);
    await new Promise((r) => setTimeout(r, 800));

    // Create 10 riders, 2 restaurants, 10 customers, 10 paid & worker-assigned orders
    const evalRes = await fetch(`${urlB}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 10,
        restaurants: 2,
        customers: 10,
        near: { lat: 25.61, lng: 85.12 },
        rider_capacity: 2,
      }),
    });
    const actors = await mustJson<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(evalRes, 'POST /api/eval/actors');

    await Promise.all(
      actors.riders.map(async (r) =>
        mustOk(
          await fetch(`${urlB}/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ lat: 25.61, lng: 85.12 }),
          }),
          'POST initial rider location',
        ),
      ),
    );

    const menuCache = new Map<string, string>();
    for (const rest of actors.restaurants) {
      const mr = await fetch(`${urlB}/api/restaurants/${rest.id}/menu`, {
        headers: { Authorization: `Bearer ${actors.customers[0]?.token ?? ''}` },
      });
      const mb = await mustJson<{ items: Array<{ id: string }> }>(mr, 'GET restaurant menu');
      menuCache.set(rest.id, mb.items[0]?.id ?? '');
    }

    const orderMeta = new Map<
      string,
      { orderId: string; customerToken: string; rider: { id: string; token: string } }
    >();

    for (let i = 0; i < 10; i += 1) {
      const cust = actors.customers[i % actors.customers.length];
      const rest = actors.restaurants[i % actors.restaurants.length];
      if (!cust || !rest) continue;
      const oRes = await fetch(`${urlB}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cust.token}`,
          'Idempotency-Key': `bench-track-${String(i)}-${String(Date.now())}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ menu_item_id: menuCache.get(rest.id), quantity: 1 }],
          delivery_location: { lat: 25.63, lng: 85.12 },
        }),
      });
      const o = await mustJson<{ id: string; total: number }>(
        oRes,
        `POST /api/orders #${String(i)}`,
      );
      const payBody = JSON.stringify({
        id: `evt_bt_${o.id}`,
        type: 'payment.succeeded',
        data: { order_id: o.id, amount: o.total },
      });
      await mustOk(
        await fetch(`${urlB}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Signature': signWebhook(payBody, webhookSecret),
          },
          body: payBody,
        }),
        'POST /api/payments/webhook',
      );
      for (const s of ['ACCEPTED', 'READY']) {
        await mustOk(
          await fetch(`${urlB}/api/orders/${o.id}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: s }),
          }),
          `POST status ${s}`,
        );
      }
      orderMeta.set(o.id, {
        orderId: o.id,
        customerToken: cust.token,
        rider: actors.riders[0] ?? { id: '', token: '' },
      });
    }

    // Discover & accept real worker-created offers across all 10 riders
    const assignedOrders: Array<{
      orderId: string;
      customerToken: string;
      rider: { id: string; token: string };
    }> = [];
    const assignedSet = new Set<string>();
    const offerDeadline = performance.now() + 25_000;
    while (assignedOrders.length < 10 && performance.now() < offerDeadline) {
      for (const rider of actors.riders) {
        const res = await fetch(`${urlB}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        const body = await mustJson<{
          offers: Array<{ offer_id: string; order_id: string }>;
        }>(res, 'GET rider offers');
        for (const offer of body.offers) {
          if (assignedSet.has(offer.order_id)) continue;
          const accRes = await fetch(
            `${urlB}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${rider.token}` },
            },
          );
          if (accRes.ok) {
            await accRes.text();
            const meta = orderMeta.get(offer.order_id);
            if (meta) {
              assignedSet.add(offer.order_id);
              assignedOrders.push({
                orderId: offer.order_id,
                customerToken: meta.customerToken,
                rider,
              });
            }
          } else {
            await accRes.text();
          }
        }
      }
      if (assignedOrders.length < 10) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (assignedOrders.length < 10) {
      throw new Error(`Expected 10 worker-assigned orders, got ${String(assignedOrders.length)}`);
    }
    setupOk = true;

    const stages = [
      { count: 10, durationMs: 6_000, pingRounds: 1 },
      { count: 50, durationMs: 6_000, pingRounds: 1 },
      { count: 100, durationMs: 60_000, pingRounds: 12 }, // >=60s sustained
      { count: 300, durationMs: 15_000, pingRounds: 3 }, // >=15s sustained, >=3 ping rounds
    ];

    const riderIndexById = new Map<string, number>();
    actors.riders.forEach((r, idx) => {
      riderIndexById.set(r.id, idx);
    });

    let pingSeq = 1;
    const statusSentAtByOrder = new Map<string, number>();

    for (const stage of stages) {
      const pingSentAt = new Map<number, number>();
      const streams = await Promise.all(
        Array.from({ length: stage.count }, (_, idx) => {
          const target = assignedOrders[idx % assignedOrders.length];
          if (!target) throw new Error('Missing assigned order');
          const expectedRiderIdx = riderIndexById.get(target.rider.id);
          if (expectedRiderIdx === undefined) throw new Error('Missing rider index');
          const apiUrl = idx % 2 === 0 ? urlA : urlB;
          return connectBenchSse(
            `${apiUrl}/api/orders/${target.orderId}/track`,
            target.customerToken,
            target.orderId,
            target.rider.id,
            expectedRiderIdx,
            pingSentAt,
            statusSentAtByOrder,
          );
        }),
      );

      const sustainedStart = performance.now();
      const intervalMs = Math.floor(stage.durationMs / stage.pingRounds);
      for (let r = 0; r < stage.pingRounds; r += 1) {
        const seq = pingSeq;
        pingSeq += 1;
        pingSentAt.set(seq, performance.now());
        await Promise.all(
          actors.riders.map(async (rider, riderIdx) => {
            const coords = computeRiderSequenceCoords(riderIdx, seq);
            await mustOk(
              await fetch(`${urlB}/api/riders/${rider.id}/location`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rider.token}`,
                },
                body: JSON.stringify(coords),
              }),
              'POST benchmark rider location',
            );
          }),
        );
        const targetElapsed = (r + 1) * intervalMs;
        const remaining = targetElapsed - (performance.now() - sustainedStart);
        if (remaining > 0) {
          await new Promise((res) => setTimeout(res, remaining));
        }
      }
      await new Promise((res) => setTimeout(res, 600));
      const actualSustainedDurationMs = Math.round(performance.now() - sustainedStart);

      const snapLatencies = streams.map((s) => s.snapshotLatencyMs);
      const locLatencies = streams.flatMap((s) => s.locationLatenciesMs);
      const mem = process.memoryUsage();
      const observedDeliveries = streams.reduce((a, s) => a + s.receivedSeqs.size, 0);
      const expectedDeliveries = stage.count * stage.pingRounds;

      stageReports.push({
        concurrentSubscribers: stage.count,
        topology: `10 orders x ${String(stage.count / 10)} subscribers fan-out`,
        requiredMinDurationMs: stage.durationMs,
        actualSustainedDurationMs,
        pingRounds: stage.pingRounds,
        connectionsAttempted: stage.count,
        connectionsEstablished: streams.length,
        initialSnapshotLatencyMs: summarizeLatencies(snapLatencies).summary,
        locationPropagationLatencyMs: summarizeLatencies(locLatencies).summary,
        expectedLocationDeliveries: expectedDeliveries,
        observedLocationDeliveries: observedDeliveries,
        missingUpdates: Math.max(0, expectedDeliveries - observedDeliveries),
        duplicateEvents: streams.reduce((a, s) => a + s.duplicateEvents, 0),
        unexpectedDisconnects: streams.filter((s) => s.unexpectedDisconnect).length,
        incorrectOrderEvents: streams.reduce((a, s) => a + s.incorrectOrderEvents, 0),
        incorrectRiderEvents: streams.reduce((a, s) => a + s.incorrectRiderEvents, 0),
        incorrectCoordinateEvents: streams.reduce((a, s) => a + s.incorrectCoordinateEvents, 0),
        benchmarkClientRssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      });

      if (stage.count === 100 && assignedOrders[0]) {
        const target = assignedOrders[0];
        statusSentAtByOrder.set(target.orderId, performance.now());
        await mustOk(
          await fetch(`${urlB}/api/orders/${target.orderId}/status`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${target.rider.token}`,
            },
            body: JSON.stringify({ status: 'PICKED_UP' }),
          }),
          'POST benchmark PICKED_UP status',
        );
        await new Promise((res) => setTimeout(res, 600));
        for (const s of streams) {
          statusLatenciesMs.push(...s.statusLatenciesMs);
        }
      }

      for (const s of streams) s.close();
      await new Promise((res) => setTimeout(res, 300));
    }
  } catch (err) {
    scriptError = err instanceof Error ? err.message : 'Unknown error';
  } finally {
    for (const p of [worker, procA, procB]) {
      if (p && p.exitCode === null) {
        p.removeAllListeners('exit');
        p.kill('SIGTERM');
      }
    }
    if (queue) {
      await obliterateIsolatedBullMqQueue(queue, prefix).catch((e: unknown) => {
        cleanupErrors.push(e instanceof Error ? e.message : 'Queue obliterate error');
      });
      await queue.close().catch((e: unknown) => {
        cleanupErrors.push(e instanceof Error ? e.message : 'Queue close error');
      });
    }
    if (queueConn) {
      await queueConn.quit().catch((e: unknown) => {
        cleanupErrors.push(e instanceof Error ? e.message : 'Queue Redis quit error');
      });
    }
    if (redis) {
      await removeIsolatedRedisNamespaceKeys(redis, prefix).catch((e: unknown) => {
        cleanupErrors.push(e instanceof Error ? e.message : 'Redis cleanup error');
      });
      await redis.quit().catch((e: unknown) => {
        cleanupErrors.push(e instanceof Error ? e.message : 'Redis quit error');
      });
    }
    if (lockAcquired) {
      await releaseSimulatorAdvisoryLock(dbClient).catch((e: unknown) => {
        cleanupErrors.push(e instanceof Error ? e.message : 'Advisory lock release error');
      });
    }
    await dbClient.end().catch((e: unknown) => {
      cleanupErrors.push(e instanceof Error ? e.message : 'DB client end error');
    });
  }

  const afterDev = await readDevDbBusinessCounts(devDbUrl);
  const devUnchanged =
    beforeDev.status === 'verified' &&
    afterDev.status === 'verified' &&
    beforeDev.orders === afterDev.orders;

  const evaluation = evaluateBenchmarkResult({
    setupOk,
    unexpectedExits,
    cleanupErrors,
    devUnchanged,
    stages: stageReports,
  });
  if (scriptError) {
    evaluation.ok = false;
    evaluation.failures.unshift(`Script error: ${scriptError}`);
  }

  const outDir = resolve(process.cwd(), 'tmp/tracking');
  mkdirSync(outDir, { recursive: true });
  const tsName = new Date().toISOString().replace(/[:.]/g, '-');
  const artifact = {
    ok: evaluation.ok,
    failures: evaluation.failures,
    generatedAt: new Date().toISOString(),
    apiAPid: procA?.pid ?? null,
    apiBPid: procB?.pid ?? null,
    workerPid: worker?.pid ?? null,
    unexpectedExits,
    cleanupErrors,
    devUnchanged,
    statusPropagationLatencyMs:
      statusLatenciesMs.length > 0 ? summarizeLatencies(statusLatenciesMs).summary : null,
    stages: stageReports,
  };
  const tsPath = `tmp/tracking/benchmark-tracking-${tsName}.json`;
  writeFileSync(resolve(process.cwd(), tsPath), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  writeFileSync(
    resolve(outDir, 'benchmark-tracking-latest.json'),
    `${JSON.stringify(artifact, null, 2)}\n`,
    'utf8',
  );

  if (!evaluation.ok) {
    process.stderr.write(
      `benchmark:tracking FAIL | failures=${evaluation.failures.join(' | ')} | artifact=${tsPath}\n`,
    );
    return 1;
  }

  process.stdout.write(`benchmark:tracking PASS | artifact=${tsPath}\n`);
  return 0;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `benchmark:tracking failed: ${err instanceof Error ? err.message : 'Error'}\n`,
      );
      process.exitCode = 1;
    });
}
