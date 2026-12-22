import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error.js';

export interface VerifyWebhookSignatureInput {
  rawHeaders: string[];
  signatureHeader: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}

export interface VerifiedWebhookSignature {
  timestampSeconds: number;
  signedAt: Date;
}

export function verifyWebhookSignature(
  input: VerifyWebhookSignatureInput,
): VerifiedWebhookSignature {
  let headerCount = 0;
  for (let i = 0; i < input.rawHeaders.length; i += 2) {
    if (input.rawHeaders[i]?.toLowerCase() === 'x-signature') {
      headerCount += 1;
    }
  }

  if (headerCount > 1 || !input.signatureHeader || input.signatureHeader.trim() === '') {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_SIGNATURE',
      message: 'Invalid webhook signature',
    });
  }

  const parts = input.signatureHeader.split(',');
  let tStr: string | undefined;
  let v1Str: string | undefined;

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part === '') {
      throw new AppError({
        statusCode: 401,
        code: 'INVALID_SIGNATURE',
        message: 'Invalid webhook signature',
      });
    }

    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      throw new AppError({
        statusCode: 401,
        code: 'INVALID_SIGNATURE',
        message: 'Invalid webhook signature',
      });
    }

    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (tStr !== undefined) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_SIGNATURE',
          message: 'Invalid webhook signature',
        });
      }
      tStr = val;
    } else if (key === 'v1') {
      if (v1Str !== undefined) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_SIGNATURE',
          message: 'Invalid webhook signature',
        });
      }
      v1Str = val;
    } else {
      throw new AppError({
        statusCode: 401,
        code: 'INVALID_SIGNATURE',
        message: 'Invalid webhook signature',
      });
    }
  }

  if (!tStr || !v1Str || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1Str)) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_SIGNATURE',
      message: 'Invalid webhook signature',
    });
  }

  const timestampSeconds = Number(tStr);
  if (!Number.isSafeInteger(timestampSeconds)) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_SIGNATURE',
      message: 'Invalid webhook signature',
    });
  }

  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > input.toleranceSeconds) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_SIGNATURE',
      message: 'Webhook timestamp outside allowed tolerance',
    });
  }

  const signedPayload = Buffer.concat([Buffer.from(`${tStr}.`, 'utf8'), input.rawBody]);
  const expectedDigest = createHmac('sha256', input.secret).update(signedPayload).digest();
  const suppliedDigest = Buffer.from(v1Str, 'hex');

  if (
    expectedDigest.length !== suppliedDigest.length ||
    !timingSafeEqual(expectedDigest, suppliedDigest)
  ) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_SIGNATURE',
      message: 'Invalid webhook signature',
    });
  }

  return {
    timestampSeconds,
    signedAt: new Date(timestampSeconds * 1000),
  };
}
