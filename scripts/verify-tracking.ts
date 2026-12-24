import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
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

interface ParsedSseFrame {
  id: string | undefined;
  event: string;
  data: Record<string, unknown>;
  raw: string;
}

class StreamingSseReader {
  public readonly frames: ParsedSseFrame[] = [];
  public readonly comments: string[] = [];
  public readonly retryValues: number[] = [];
  public statusCode = 0;
  public ended = false;

  private req: http.ClientRequest | null = null;
  private res: http.IncomingMessage | null = null;
  private buffer = '';
  private waiters: Array<() => void> = [];

  public async connect(url: string, token: string, lastEventId?: string): Promise<void> {
    const parsed = new URL(url);
    await new Promise<void>((resPromise, rejPromise) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
            ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
          },
        },
        (res) => {
          this.statusCode = res.statusCode ?? 0;
          this.res = res;
          res.on('data', (chunk: Buffer) => {
            this.buffer += chunk.toString('utf8');
            this.drainBuffer();
          });
          res.on('end', () => {
            this.ended = true;
            this.notify();
          });
          res.on('close', () => {
            this.ended = true;
            this.notify();
          });
          resPromise();
        },
      );
      req.on('error', rejPromise);
      req.end();
      this.req = req;
    });
  }

  public async waitForFrame(
    predicate: (f: ParsedSseFrame) => boolean,
    timeoutMs = 20_000,
  ): Promise<ParsedSseFrame> {
    const existing = this.frames.find(predicate);
    if (existing) return existing;
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 100);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
      const match = this.frames.find(predicate);
      if (match) return match;
    }
    throw new Error(
      `Timed out waiting for SSE frame. Received=${JSON.stringify(this.frames.map((f) => f.event))}`,
    );
  }

  public async waitForEnd(timeoutMs = 10_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!this.ended && performance.now() < deadline) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 100);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
    if (!this.ended) throw new Error('Timed out waiting for SSE stream end');
  }

  public close(): void {
    this.req?.destroy();
    this.res?.destroy();
    this.ended = true;
  }

  private notify(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w();
  }

  private drainBuffer(): void {
    let idx = this.buffer.indexOf('\n\n');
    while (idx !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.parseFrame(raw);
      idx = this.buffer.indexOf('\n\n');
    }
    this.notify();
  }

  private parseFrame(raw: string): void {
    const lines = raw.split(/\r?\n/);
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) this.comments.push(line.slice(1).trim());
      else if (line.startsWith('retry:')) this.retryValues.push(Number(line.slice(6).trim()));
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      this.frames.push({
        id,
        event,
        data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
        raw,
      });
    }
  }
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

async function main(): Promise<number> {
  const { testDbUrl, devDbUrl, testRedis } = loadSimulatorTestEnv();
  const beforeDev = await readDevDbBusinessCounts(devDbUrl);
  const dbClient = await openTestClient();
  const prefix = `tl-test-verify-track-${String(Date.now())}`;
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
    DATABASE_POOL_MAX: '10',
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
  const unexpectedExits: string[] = [];
  const cleanupErrors: string[] = [];
  const capturedFrames: ParsedSseFrame[] = [];
  let scriptError: string | null = null;
  let reportSummary: Record<string, unknown> | null = null;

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
      env: { ...process.env, ...envBase, LOG_LEVEL: 'info' },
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
    await new Promise((r) => setTimeout(r, 1_000));

    // 1. Create actors on API B
    const evalRes = await fetch(`${urlB}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.61, lng: 85.12 },
      }),
    });
    const actors = await mustJson<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(evalRes, 'POST /api/eval/actors');
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];
    if (!rider || !restaurant || !customer) throw new Error('Missing eval actors');

    // Rider initial online ping on API B
    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 25.6105, lng: 85.1205 }),
      }),
      'POST rider initial location',
    );

    // 2. Fetch menu & 3. Create order on API B
    const menuRes = await fetch(`${urlB}/api/restaurants/${restaurant.id}/menu`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    const menu = await mustJson<{ items: Array<{ id: string }> }>(menuRes, 'GET menu');
    const itemId = menu.items[0]?.id;
    if (!itemId) throw new Error('Missing menu item');

    const orderRes = await fetch(`${urlB}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `verify-track-${String(Date.now())}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: itemId, quantity: 1 }],
        delivery_location: { lat: 25.635, lng: 85.12 },
      }),
    });
    const order = await mustJson<{ id: string; total: number }>(orderRes, 'POST /api/orders');

    // 4-5. Subscribe via SSE on API A -> assert initial snapshot
    const sse1 = new StreamingSseReader();
    await sse1.connect(`${urlA}/api/orders/${order.id}/track`, customer.token);
    const snap1 = await sse1.waitForFrame((f) => f.event === 'snapshot');
    if (snap1.data['rider'] !== null) throw new Error('Expected rider: null before assignment');

    // 6-8. Pay + ACCEPTED + READY on API B
    const payBody = JSON.stringify({
      id: `evt_vt_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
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
        await fetch(`${urlB}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${restaurant.token}`,
          },
          body: JSON.stringify({ status: s }),
        }),
        `POST /api/orders/${order.id}/status ${s}`,
      );
    }

    // 9-11. Wait for worker offer, rider accepts on API B -> assert assigned on API A
    let offerId = '';
    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${urlB}/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const b = await mustJson<{ offers: Array<{ offer_id: string }> }>(r, 'GET rider offers');
      if (b.offers[0]?.offer_id) {
        offerId = b.offers[0].offer_id;
        break;
      }
      await new Promise((res) => setTimeout(res, 250));
    }
    if (!offerId) throw new Error('Worker did not create offer');

    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/offers/${offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
      'POST accept offer',
    );
    await sse1.waitForFrame((f) => f.event === 'assigned');

    // 12-13. Rider sends changing GPS on API B -> location + eta on API A
    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 25.612, lng: 85.12 }),
      }),
      'POST rider location 1',
    );
    const loc1 = await sse1.waitForFrame((f) => f.event === 'location');
    const lastId = loc1.id;

    // 14-17. Disconnect, update location on API B, reconnect to API A -> assert fresh snapshot
    sse1.close();
    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 25.614, lng: 85.12 }),
      }),
      'POST rider location 2',
    );

    const sse2 = new StreamingSseReader();
    await sse2.connect(`${urlA}/api/orders/${order.id}/track`, customer.token, lastId);
    const reconSnap = await sse2.waitForFrame((f) => f.event === 'snapshot');
    if ((reconSnap.data['rider'] as { lat: number }).lat !== 25.614) {
      throw new Error('Reconnect snapshot did not reflect latest location');
    }

    // 18-20. Real 60-second offline rider detection & reactivation
    const offlineWaitStart = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 62_000));
    const offlineFrame = await sse2.waitForFrame((f) => f.event === 'offline', 15_000);
    const offlineDetectedAt = new Date().toISOString();

    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 25.615, lng: 85.12 }),
      }),
      'POST rider location 3 (reactivation)',
    );
    await sse2.waitForFrame(
      (f) => f.event === 'location' && (f.data['rider'] as { lat: number }).lat === 25.615,
    );

    // 21-24. PICKED_UP -> approaching GPS -> DELIVERED -> stream closure
    await mustOk(
      await fetch(`${urlB}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      }),
      'POST status PICKED_UP',
    );
    await sse2.waitForFrame((f) => f.event === 'status' && f.data['status'] === 'PICKED_UP');

    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 25.628, lng: 85.12 }),
      }),
      'POST rider location 4 (approaching)',
    );
    await sse2.waitForFrame(
      (f) => f.event === 'location' && (f.data['rider'] as { lat: number }).lat === 25.628,
    );

    await mustOk(
      await fetch(`${urlB}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'DELIVERED' }),
      }),
      'POST status DELIVERED',
    );
    const deliveredFrame = await sse2.waitForFrame(
      (f) => f.event === 'status' && f.data['status'] === 'DELIVERED',
    );
    if (deliveredFrame.data['rider'] !== null) {
      throw new Error('Expected rider: null on DELIVERED event');
    }
    await sse2.waitForEnd();

    // Terminal privacy check: rider sends new GPS after delivery, customer reconnects
    await mustOk(
      await fetch(`${urlB}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 25.639, lng: 85.129 }),
      }),
      'POST rider location post-delivery',
    );
    const ssePostDelivery = new StreamingSseReader();
    await ssePostDelivery.connect(`${urlA}/api/orders/${order.id}/track`, customer.token);
    const postDelivSnap = await ssePostDelivery.waitForFrame((f) => f.event === 'snapshot');
    await ssePostDelivery.waitForEnd();
    if (postDelivSnap.data['rider'] !== null) {
      throw new Error('Terminal DELIVERED reconnect exposed rider coordinates');
    }

    // Separate cancellation scenario
    const cancelRes = await fetch(`${urlB}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `verify-cancel-${String(Date.now())}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: itemId, quantity: 1 }],
        delivery_location: { lat: 25.635, lng: 85.12 },
      }),
    });
    const cancelOrder = await mustJson<{ id: string }>(cancelRes, 'POST cancel order');
    const sseCancel = new StreamingSseReader();
    await sseCancel.connect(`${urlA}/api/orders/${cancelOrder.id}/track`, customer.token);
    await sseCancel.waitForFrame((f) => f.event === 'snapshot');
    await mustOk(
      await fetch(`${urlB}/api/orders/${cancelOrder.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customer.token}` },
        body: JSON.stringify({ status: 'CANCELLED', reason: 'Verify cancel' }),
      }),
      'POST status CANCELLED',
    );
    const cancelFrame = await sseCancel.waitForFrame(
      (f) => f.event === 'status' && f.data['status'] === 'CANCELLED',
    );
    await sseCancel.waitForEnd();

    capturedFrames.push(...sse1.frames, ...sse2.frames, cancelFrame);

    reportSummary = {
      apiAPid: procA.pid,
      apiBPid: procB.pid,
      workerPid: worker.pid,
      offlineWaitStart,
      offlineDetectedAt,
      reconnectLat: (reconSnap.data['rider'] as { lat: number }).lat,
      deliveredEtaMinutes: (deliveredFrame.data['eta'] as { minutes: number }).minutes,
      deliveredRider: deliveredFrame.data['rider'],
      postDeliveryReconnectRider: postDelivSnap.data['rider'],
      cancelStatus: cancelFrame.data['status'],
      offlineEventStatus: (offlineFrame.data['rider'] as { location_status: string })
        .location_status,
      capturedEventsCount: capturedFrames.length,
      sampleFrames: [snap1, loc1, offlineFrame, deliveredFrame, postDelivSnap, cancelFrame].map(
        (f) => ({
          id: f.id,
          event: f.event,
          data: f.data,
        }),
      ),
    };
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

  const ok =
    scriptError === null &&
    reportSummary !== null &&
    unexpectedExits.length === 0 &&
    cleanupErrors.length === 0 &&
    devUnchanged;

  const outDir = resolve(process.cwd(), 'tmp/tracking');
  mkdirSync(outDir, { recursive: true });
  const tsName = new Date().toISOString().replace(/[:.]/g, '-');
  const tsPath = `tmp/tracking/verify-tracking-${tsName}.json`;
  const finalPayload = {
    ok,
    generatedAt: new Date().toISOString(),
    scriptError,
    unexpectedExits,
    cleanupErrors,
    devUnchanged,
    ...(reportSummary ?? {}),
  };
  writeFileSync(
    resolve(process.cwd(), tsPath),
    `${JSON.stringify(finalPayload, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    resolve(outDir, 'verify-tracking-latest.json'),
    `${JSON.stringify(finalPayload, null, 2)}\n`,
    'utf8',
  );

  if (!ok) {
    process.stderr.write(
      `verify:tracking FAIL | scriptError=${String(scriptError)} | unexpectedExits=${String(unexpectedExits.length)} | cleanupErrors=${String(cleanupErrors.length)} | devUnchanged=${String(devUnchanged)}\n`,
    );
    return 1;
  }

  process.stdout.write(
    `verify:tracking PASS | frames=${String(capturedFrames.length)} | dev_unchanged=${String(devUnchanged)} | artifact=${tsPath}\n`,
  );
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(
      `verify:tracking failed: ${err instanceof Error ? err.message : 'Error'}\n`,
    );
    process.exitCode = 1;
  });
