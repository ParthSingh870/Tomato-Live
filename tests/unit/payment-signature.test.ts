import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '../../src/modules/payments/payment-signature.js';
import {
  normalizePaymentAmountPaise,
  paymentWebhookBodySchema,
} from '../../src/modules/payments/payment.schemas.js';
import { AppError } from '../../src/shared/errors/app-error.js';

const TEST_SECRET = 'unit_test_webhook_secret_12345';
const FIXED_NOW = 1_700_000_000;
const TOLERANCE = 300;

function signRaw(rawBody: Buffer, timestamp: number, secret: string = TEST_SECRET): string {
  const payload = Buffer.concat([Buffer.from(`${String(timestamp)}.`, 'utf8'), rawBody]);
  const mac = createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${String(timestamp)},v1=${mac}`;
}

describe('Payment webhook signature verification (25 cases)', () => {
  const sampleBody = Buffer.from(
    JSON.stringify({
      id: 'evt_unit_001',
      type: 'payment.succeeded',
      data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 530 },
    }),
    'utf8',
  );

  it('1. accepts valid signature', () => {
    const header = signRaw(sampleBody, FIXED_NOW);
    const verified = verifyWebhookSignature({
      rawHeaders: ['X-Signature', header],
      signatureHeader: header,
      rawBody: sampleBody,
      secret: TEST_SECRET,
      toleranceSeconds: TOLERANCE,
      nowSeconds: FIXED_NOW,
    });
    expect(verified.timestampSeconds).toBe(FIXED_NOW);
    expect(verified.signedAt.toISOString()).toBe(new Date(FIXED_NOW * 1000).toISOString());
  });

  it('2. rejects incorrect secret', () => {
    const header = signRaw(sampleBody, FIXED_NOW, 'wrong_secret');
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('3. rejects missing signature header', () => {
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: [],
        signatureHeader: undefined,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('4. rejects missing timestamp', () => {
    const header = 'v1=' + 'a'.repeat(64);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('5. rejects missing v1', () => {
    const header = `t=${String(FIXED_NOW)}`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('6. rejects invalid non-numeric timestamp', () => {
    const header = `t=notanumber,v1=${'a'.repeat(64)}`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('7. rejects negative timestamp', () => {
    const header = `t=-100,v1=${'a'.repeat(64)}`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('8. rejects excessively old timestamp', () => {
    const oldTs = FIXED_NOW - TOLERANCE - 60;
    const header = signRaw(sampleBody, oldTs);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('9. rejects excessively future timestamp', () => {
    const futureTs = FIXED_NOW + TOLERANCE + 60;
    const header = signRaw(sampleBody, futureTs);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('10. accepts exact allowed time boundary', () => {
    const pastBoundary = signRaw(sampleBody, FIXED_NOW - TOLERANCE);
    expect(
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', pastBoundary],
        signatureHeader: pastBoundary,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW - TOLERANCE);

    const futureBoundary = signRaw(sampleBody, FIXED_NOW + TOLERANCE);
    expect(
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', futureBoundary],
        signatureHeader: futureBoundary,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW + TOLERANCE);
  });

  it('11. rejects immediately outside time boundary', () => {
    const pastOutside = signRaw(sampleBody, FIXED_NOW - TOLERANCE - 1);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', pastOutside],
        signatureHeader: pastOutside,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);

    const futureOutside = signRaw(sampleBody, FIXED_NOW + TOLERANCE + 1);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', futureOutside],
        signatureHeader: futureOutside,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('12. rejects incorrect digest length', () => {
    const header = `t=${String(FIXED_NOW)},v1=abcd`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('13. rejects invalid hexadecimal characters', () => {
    const header = `t=${String(FIXED_NOW)},v1=${'z'.repeat(64)}`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('14. rejects duplicate timestamps', () => {
    const valid = signRaw(sampleBody, FIXED_NOW);
    const header = `t=${String(FIXED_NOW)},${valid}`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('15. rejects duplicate v1 signature components', () => {
    const valid = signRaw(sampleBody, FIXED_NOW);
    const header = `${valid},v1=${'b'.repeat(64)}`;
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('16. rejects duplicate X-Signature headers', () => {
    const valid = signRaw(sampleBody, FIXED_NOW);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', valid, 'x-signature', valid],
        signatureHeader: `${valid}, ${valid}`,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('17. accepts harmless surrounding whitespace', () => {
    const mac = createHmac('sha256', TEST_SECRET)
      .update(Buffer.concat([Buffer.from(`${String(FIXED_NOW)}.`, 'utf8'), sampleBody]))
      .digest('hex');
    const header = `  t = ${String(FIXED_NOW)} , v1 = ${mac}  `;
    expect(
      verifyWebhookSignature({
        rawHeaders: ['x-signature', header],
        signatureHeader: header,
        rawBody: sampleBody,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW);
  });

  it('18. rejects body changed after signing', () => {
    const header = signRaw(sampleBody, FIXED_NOW);
    const altered = Buffer.from(sampleBody.toString('utf8').replace('530', '531'), 'utf8');
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: altered,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('19. rejects JSON property order changed after signing', () => {
    const raw1 = Buffer.from(
      '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"11111111-1111-4111-8111-111111111111","amount":530}}',
      'utf8',
    );
    const raw2 = Buffer.from(
      '{"type":"payment.succeeded","id":"evt_1","data":{"amount":530,"order_id":"11111111-1111-4111-8111-111111111111"}}',
      'utf8',
    );
    const header = signRaw(raw1, FIXED_NOW);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: raw2,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('20. rejects whitespace changed after signing', () => {
    const raw1 = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"amount":530}}');
    const raw2 = Buffer.from(
      '{ "id": "evt_1", "type": "payment.succeeded", "data": { "amount": 530 } }',
    );
    const header = signRaw(raw1, FIXED_NOW);
    expect(() =>
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: raw2,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }),
    ).toThrow(AppError);
  });

  it('21. verifies UTF-8 non-ASCII payload bytes accurately', () => {
    const utf8Body = Buffer.from(
      '{"id":"evt_utf8","type":"payment.succeeded","data":{"order_id":"11111111-1111-4111-8111-111111111111","amount":530,"note":"₹530 थाली"}}',
      'utf8',
    );
    const header = signRaw(utf8Body, FIXED_NOW);
    expect(
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: utf8Body,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW);
  });

  it('22. verifies newline-preserving raw body', () => {
    const multiline = Buffer.from('{\n  "id": "evt_nl",\n  "amount": 530\n}\n', 'utf8');
    const header = signRaw(multiline, FIXED_NOW);
    expect(
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: multiline,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW);
  });

  it('23. verifies empty request body signature (fails later JSON parsing, not byte signing)', () => {
    const empty = Buffer.alloc(0);
    const header = signRaw(empty, FIXED_NOW);
    expect(
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: empty,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW);
  });

  it('24. verifies signature on malformed JSON (controller rejects JSON.parse)', () => {
    const badJson = Buffer.from('{"id": "evt_bad", broken', 'utf8');
    const header = signRaw(badJson, FIXED_NOW);
    expect(
      verifyWebhookSignature({
        rawHeaders: ['X-Signature', header],
        signatureHeader: header,
        rawBody: badJson,
        secret: TEST_SECRET,
        toleranceSeconds: TOLERANCE,
        nowSeconds: FIXED_NOW,
      }).timestampSeconds,
    ).toBe(FIXED_NOW);
  });

  it('25. validates unsupported event type schema vs business check', () => {
    const parsed = paymentWebhookBodySchema.safeParse({
      id: 'evt_25',
      type: 'payment.failed',
      data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 530 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('payment.failed');
    }
  });

  it('normalizes RUPEES and PAISE numeric and string payment amounts and rejects invalid formats', () => {
    expect(normalizePaymentAmountPaise(530, 'RUPEES')).toBe(53000);
    expect(normalizePaymentAmountPaise(19.99, 'RUPEES')).toBe(1999);
    expect(normalizePaymentAmountPaise('530', 'RUPEES')).toBe(53000);
    expect(normalizePaymentAmountPaise('530.00', 'RUPEES')).toBe(53000);
    expect(normalizePaymentAmountPaise('530.5', 'RUPEES')).toBe(53050);
    expect(normalizePaymentAmountPaise('530.25', 'RUPEES')).toBe(53025);
    expect(normalizePaymentAmountPaise(53000, 'PAISE')).toBe(53000);
    expect(normalizePaymentAmountPaise('53000', 'PAISE')).toBe(53000);

    for (const bad of [
      '530.001',
      '5.3e2',
      '',
      ' ',
      '0',
      '-1',
      'NaN',
      'Infinity',
      '530abc',
      ' 530',
      '530 ',
    ]) {
      expect(() => normalizePaymentAmountPaise(bad, 'RUPEES')).toThrow(AppError);
    }

    expect(() => normalizePaymentAmountPaise(530.5, 'PAISE')).toThrow(AppError);
    expect(() => normalizePaymentAmountPaise('530.5', 'PAISE')).toThrow(AppError);
    expect(() => normalizePaymentAmountPaise(1.005, 'RUPEES')).toThrow(AppError);
  });

  it('rejects leading/trailing whitespace and invalid opaque provider event IDs', () => {
    for (const badId of ['', ' ', ' evt_1', 'evt_1 ', 'evt\n1', 'a'.repeat(256)]) {
      const res = paymentWebhookBodySchema.safeParse({
        id: badId,
        type: 'payment.succeeded',
        data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 530 },
      });
      expect(res.success).toBe(false);
    }

    const ok = paymentWebhookBodySchema.safeParse({
      id: 'Evt_Case_1',
      type: 'payment.succeeded',
      data: { order_id: '11111111-1111-4111-8111-111111111111', amount: '530.00' },
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.id).toBe('Evt_Case_1');
    }
  });
});
