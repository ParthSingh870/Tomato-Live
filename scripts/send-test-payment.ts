import { createHmac, randomUUID } from 'node:crypto';
import { env } from '../src/config/env.js';
import { normalizePaymentAmountPaise } from '../src/modules/payments/payment.schemas.js';

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function parseVerifiedLocalTarget(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid target URL');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('Only local http:// targets are allowed');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing non-local target host: ${parsed.hostname}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const orderId = getArgValue(args, '--order-id');
  const amountRaw = getArgValue(args, '--amount');
  const eventId = getArgValue(args, '--event-id') ?? `evt_sim_${randomUUID()}`;
  const targetUrl =
    getArgValue(args, '--url') ?? `http://127.0.0.1:${String(env.PORT)}/api/payments/webhook`;

  if (!orderId || !amountRaw) {
    throw new Error(
      'Usage: npm run payment:simulate -- --order-id <uuid> --amount <number> [--event-id <id>] [--url http://127.0.0.1:3001/api/payments/webhook]',
    );
  }

  // Reuse the same amount normalization rules as the webhook endpoint
  normalizePaymentAmountPaise(amountRaw, env.PAYMENT_AMOUNT_UNIT);
  const amount = Number(amountRaw);

  const parsedTarget = parseVerifiedLocalTarget(targetUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: {
      order_id: orderId,
      amount,
    },
  });

  const mac = createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(
      Buffer.concat([Buffer.from(`${String(timestamp)}.`, 'utf8'), Buffer.from(body, 'utf8')]),
    )
    .digest('hex');

  const response = await fetch(parsedTarget, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': `t=${String(timestamp)},v1=${mac}`,
    },
    body,
  });

  const text = await response.text();
  console.log(
    JSON.stringify(
      {
        status: response.status,
        event_id: eventId,
        order_id: orderId,
        body: text ? (JSON.parse(text) as unknown) : null,
      },
      null,
      2,
    ),
  );

  if (!response.ok) {
    process.exitCode = 1;
  }
}

await main();
