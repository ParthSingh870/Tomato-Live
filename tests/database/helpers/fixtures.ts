import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';

export async function createCustomer(client: Client, displayName = 'Customer'): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO users (id, role, display_name) VALUES ($1, 'CUSTOMER', $2)`, [
    id,
    displayName,
  ]);
  await client.query(
    `INSERT INTO customers (id, role, home_lat, home_lng) VALUES ($1, 'CUSTOMER', 12.9716, 77.5946)`,
    [id],
  );
  return id;
}

export async function createRestaurant(client: Client, name = 'Test Restaurant'): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO users (id, role, display_name) VALUES ($1, 'RESTAURANT', $2)`, [
    id,
    name,
  ]);
  await client.query(
    `INSERT INTO restaurants (id, role, name, lat, lng, avg_prep_minutes) VALUES ($1, 'RESTAURANT', $2, 12.972, 77.595, 15)`,
    [id, name],
  );
  return id;
}

export async function createRider(
  client: Client,
  capacity = 2,
  displayName = 'Rider',
): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO users (id, role, display_name) VALUES ($1, 'RIDER', $2)`, [
    id,
    displayName,
  ]);
  await client.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'RIDER', $2)`, [
    id,
    capacity,
  ]);
  return id;
}

export async function createPlacedOrder(
  client: Client,
  customerId: string,
  restaurantId: string,
  options: { idempotencyKey?: string; requestHash?: string; totalPaise?: number } = {},
): Promise<string> {
  const id = randomUUID();
  const idempotencyKey = options.idempotencyKey ?? `idem-${id}`;
  const requestHash = options.requestHash ?? 'a'.repeat(64);
  const totalPaise = options.totalPaise ?? 25_000;

  await client.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, $3, $4, $5, $6, 12.972, 77.595, 12.9716, 77.5946)`,
    [id, customerId, restaurantId, idempotencyKey, requestHash, totalPaise],
  );
  return id;
}

export async function markOrderPaid(
  client: Client,
  orderId: string,
  amountPaise = 25_000,
): Promise<void> {
  await client.query(
    `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = $2 WHERE id = $1`,
    [orderId, amountPaise],
  );
}

export async function advanceOrderToReady(
  client: Client,
  customerId: string,
  restaurantId: string,
  totalPaise = 25_000,
): Promise<string> {
  const orderId = await createPlacedOrder(client, customerId, restaurantId, { totalPaise });
  await markOrderPaid(client, orderId, totalPaise);
  await client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [orderId]);
  await client.query(`UPDATE orders SET status = 'READY' WHERE id = $1`, [orderId]);
  return orderId;
}

export async function createPendingOffer(
  client: Client,
  orderId: string,
  riderId: string,
  options: { ttlMs?: number; dispatchRound?: number; candidateRank?: number } = {},
): Promise<{ offerId: string; expiresAt: Date }> {
  const res = await client.query<{ id: string; expires_at: Date }>(
    `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms)
     VALUES ($1, $2, $3, $4, 400, $5)
     RETURNING id, expires_at`,
    [
      orderId,
      riderId,
      options.dispatchRound ?? 0,
      options.candidateRank ?? 1,
      options.ttlMs ?? 30_000,
    ],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to insert pending offer');
  }
  return { offerId: row.id, expiresAt: row.expires_at };
}
