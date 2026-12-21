import { Writable } from 'node:stream';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import { AppError } from '../../src/shared/errors/app-error.js';
import type { ErrorResponseBody, HealthResponseBody } from '../../src/shared/types/http.js';

describe('Tomato Live API foundation', () => {
  it('GET / returns service metadata', async () => {
    const app = createApp();
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      service: 'tomato-live-api',
      version: '0.1.0',
      status: 'running',
      docs: null,
    });
  });

  it('GET /health returns 200 with expected fields and valid ISO timestamp', async () => {
    const app = createApp();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);

    const body = res.body as HealthResponseBody;
    expect(body.status).toBe('ok');
    expect(body.service).toBe('tomato-live-api');
    expect(typeof body.uptime).toBe('number');
    expect(body.uptime).toBeGreaterThanOrEqual(0);

    const parsedDate = new Date(body.timestamp);
    expect(Number.isNaN(parsedDate.getTime())).toBe(false);
    expect(parsedDate.toISOString()).toBe(body.timestamp);
  });

  it('returns 404 with consistent error contract for unknown routes', async () => {
    const app = createApp();
    const res = await request(app).get('/does-not-exist');

    expect(res.status).toBe(404);
    const body = res.body as ErrorResponseBody;
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toContain('/does-not-exist');
    expect(typeof body.error.request_id).toBe('string');
    expect(body.error.request_id.length).toBeGreaterThan(0);
    expect(res.headers['x-request-id']).toBe(body.error.request_id);
  });

  it('generates unique X-Request-Id headers for requests without one', async () => {
    const app = createApp();
    const [res1, res2] = await Promise.all([
      request(app).get('/health'),
      request(app).get('/health'),
    ]);

    const id1 = res1.headers['x-request-id'];
    const id2 = res2.headers['x-request-id'];

    expect(typeof id1).toBe('string');
    expect(typeof id2).toBe('string');
    expect(id1).not.toBe(id2);
  });

  it('returns 400 INVALID_JSON when request body contains malformed JSON', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    const body = res.body as ErrorResponseBody;
    expect(body.error.code).toBe('INVALID_JSON');
    expect(typeof body.error.request_id).toBe('string');
  });

  it('returns 413 PAYLOAD_TOO_LARGE when JSON body exceeds configured limit', async () => {
    const app = createApp({ jsonLimit: '1kb' });
    const oversizedPayload = { data: 'a'.repeat(2048) };

    const res = await request(app).post('/health').send(oversizedPayload);

    expect(res.status).toBe(413);
    const body = res.body as ErrorResponseBody;
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(typeof body.error.request_id).toBe('string');
  });

  it('hides internal error details and stack traces in production mode', async () => {
    const app = createApp({
      isProduction: true,
      registerTestRoutes: (instance) => {
        instance.get('/test-boom', () => {
          throw new Error('Sensitive database connection string leaked');
        });
        instance.get('/test-app-error', () => {
          throw new AppError({
            statusCode: 422,
            code: 'VALIDATION_ERROR',
            message: 'Validation failed',
            details: { internalField: 'secret-detail' },
          });
        });
      },
    });

    const boomRes = await request(app).get('/test-boom');
    expect(boomRes.status).toBe(500);
    const boomBody = boomRes.body as ErrorResponseBody;
    expect(boomBody.error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(boomBody.error.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(boomBody)).not.toContain('Sensitive database connection string');
    expect(JSON.stringify(boomBody)).not.toContain('stack');

    const appErrRes = await request(app).get('/test-app-error');
    expect(appErrRes.status).toBe(422);
    const appErrBody = appErrRes.body as ErrorResponseBody;
    expect(appErrBody.error.code).toBe('VALIDATION_ERROR');
    expect(appErrBody.error.details).toBeUndefined();
  });

  it('redacts sensitive headers and credentials from structured logs', async () => {
    const logChunks: string[] = [];
    const memoryStream = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });

    const testLogger = createLogger({
      level: 'info',
      destination: memoryStream,
    });

    const app = createApp({ logger: testLogger });

    await request(app)
      .get('/health')
      .set('Authorization', 'Bearer super-secret-jwt-token')
      .set('Cookie', 'session=super-secret-cookie')
      .set('x-api-key', 'super-secret-api-key');

    testLogger.info({ password: 'my-secret-password', token: 'raw-token' }, 'Manual test log');

    const combinedLogs = logChunks.join('\n');
    expect(combinedLogs).toContain('[REDACTED]');
    expect(combinedLogs).not.toContain('super-secret-jwt-token');
    expect(combinedLogs).not.toContain('super-secret-cookie');
    expect(combinedLogs).not.toContain('super-secret-api-key');
    expect(combinedLogs).not.toContain('my-secret-password');
    expect(combinedLogs).not.toContain('raw-token');
  });

  it('preserves exact raw request bytes for POST /api/payments/webhook while parsing regular JSON routes', async () => {
    const rawWebhookPayload = '{\n  "event":  "payment.captured" ,\n  "amount": 49900\n}';
    let receivedRawBody: string | null = null;
    let receivedIsBuffer = false;
    let regularJsonBody: unknown = null;

    const appWithTestRoutes = createApp({
      registerTestRoutes: (instance) => {
        instance.post('/api/payments/webhook', (req, res) => {
          receivedIsBuffer = Buffer.isBuffer(req.body);
          receivedRawBody = receivedIsBuffer ? (req.body as Buffer).toString('utf8') : null;
          res.status(200).json({ received: true });
        });
        instance.post('/test-regular-json', (req, res) => {
          regularJsonBody = req.body;
          res.status(200).json({ ok: true });
        });
      },
    });

    const webhookRes = await request(appWithTestRoutes)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(rawWebhookPayload);

    expect(webhookRes.status).toBe(200);
    expect(receivedIsBuffer).toBe(true);
    expect(receivedRawBody).toBe(rawWebhookPayload);

    const regularRes = await request(appWithTestRoutes)
      .post('/test-regular-json')
      .send({ orderId: 'ord_123', amount: 49900 });

    expect(regularRes.status).toBe(200);
    expect(regularJsonBody).toEqual({ orderId: 'ord_123', amount: 49900 });

    const defaultApp = createApp();
    const unmountedRes = await request(defaultApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(rawWebhookPayload);
    expect(unmountedRes.status).toBe(404);
  });

  it('emits exactly one service key per JSON log entry for worker logger and preserves redaction', () => {
    const logChunks: string[] = [];
    const memoryStream = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });

    const workerTestLogger = createLogger({
      level: 'info',
      service: 'tomato-live-worker',
      destination: memoryStream,
    });

    workerTestLogger.info({ secret: 'top-secret' }, 'Worker log test');

    const rawLine = logChunks.join('').trim();
    const serviceKeyMatches = rawLine.match(/"service":/g) ?? [];
    expect(serviceKeyMatches).toHaveLength(1);

    const parsed = JSON.parse(rawLine) as { service: string; secret: string };
    expect(parsed.service).toBe('tomato-live-worker');
    expect(parsed.secret).toBe('[REDACTED]');
    expect(rawLine).not.toContain('top-secret');
  });
});
