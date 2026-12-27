import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collectDatabaseMetrics } from '../../scripts/simulator/sim-metrics.js';
import {
  advanceOrderToReady,
  createCustomer,
  createRestaurant,
  createRider,
} from './helpers/fixtures.js';
import { openTestClient, truncateTestTables } from './helpers/test-database.js';

async function getOrderReadyAt(client: Client, orderId: string): Promise<Date> {
  const res = await client.query<{ ready_at: Date }>(`SELECT ready_at FROM orders WHERE id = $1`, [
    orderId,
  ]);
  const row = res.rows[0];
  if (!row) throw new Error(`Missing order ${orderId}`);
  return row.ready_at;
}

async function insertOfferAt(
  client: Client,
  orderId: string,
  riderId: string,
  dispatchRound: number,
  offeredAt: Date,
  ttlMs = 30_000,
): Promise<string> {
  const expiresAt = new Date(offeredAt.getTime() + ttlMs);
  const res = await client.query<{ id: string }>(
    `INSERT INTO dispatch_offers (order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms, offered_at, expires_at)
     VALUES ($1, $2, $3, 1, 400, $6, $4, $5)
     RETURNING id`,
    [orderId, riderId, dispatchRound, offeredAt, expiresAt, ttlMs],
  );
  const row = res.rows[0];
  if (!row) throw new Error('Failed to insert dispatch offer');
  return row.id;
}

describe('Simulator readyToAcceptedLatencyMs PostgreSQL verification', () => {
  let client: Client;

  beforeAll(async () => {
    client = await openTestClient();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateTestTables(client);
  });

  it('distinguishes READY->firstOffer, offer->acceptance, and READY->accepted across a reassignment', async () => {
    const customerId = await createCustomer(client, 'sim_metrics_cust');
    const restaurantId = await createRestaurant(client, 'sim_metrics_rest');
    const rider1Id = await createRider(client, 2, 'sim_metrics_r1');
    const rider2Id = await createRider(client, 2, 'sim_metrics_r2');

    // Create Order 1 and Order 3 with short 1s offers so both expire naturally after 1.05s
    const order1Id = await advanceOrderToReady(client, customerId, restaurantId);
    const r1 = await getOrderReadyAt(client, order1Id);
    const offer1AId = await insertOfferAt(
      client,
      order1Id,
      rider1Id,
      0,
      new Date(r1.getTime() + 20),
      1_000,
    );

    const order3Id = await advanceOrderToReady(client, customerId, restaurantId);
    const r3 = await getOrderReadyAt(client, order3Id);
    const offer3Id = await insertOfferAt(
      client,
      order3Id,
      rider2Id,
      0,
      new Date(r3.getTime() + 25),
      1_000,
    );

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    await client.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', holds_slot = NULL WHERE id = $1`,
      [offer1AId],
    );
    await client.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', holds_slot = NULL WHERE id = $1`,
      [offer3Id],
    );

    // Order 1 second offer is accepted after reassignment
    const offer1BId = await insertOfferAt(
      client,
      order1Id,
      rider2Id,
      1,
      new Date(r1.getTime() + 1_120),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', holds_slot = TRUE WHERE id = $1`,
      [offer1BId],
    );

    // Order 2: accepted on first offer
    const order2Id = await advanceOrderToReady(client, customerId, restaurantId);
    const r2 = await getOrderReadyAt(client, order2Id);
    const offer2Id = await insertOfferAt(
      client,
      order2Id,
      rider1Id,
      0,
      new Date(r2.getTime() + 15),
    );
    await new Promise((resolve) => setTimeout(resolve, 35));
    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', holds_slot = TRUE WHERE id = $1`,
      [offer2Id],
    );

    const directPg = await client.query<{
      order_id: string;
      first_offer_ms: number;
      offer_accept_ms: number;
      ready_to_accepted_ms: number;
    }>(`
      SELECT
        o.id AS order_id,
        (EXTRACT(EPOCH FROM ((SELECT MIN(d0.offered_at) FROM dispatch_offers d0 WHERE d0.order_id = o.id) - o.ready_at)) * 1000)::double precision AS first_offer_ms,
        (EXTRACT(EPOCH FROM (d.accepted_at - d.offered_at)) * 1000)::double precision AS offer_accept_ms,
        (EXTRACT(EPOCH FROM (d.accepted_at - o.ready_at)) * 1000)::double precision AS ready_to_accepted_ms
      FROM dispatch_offers d
      JOIN orders o ON o.id = d.order_id
      WHERE d.accepted_at IS NOT NULL AND o.ready_at IS NOT NULL
      ORDER BY ready_to_accepted_ms ASC
    `);

    expect(directPg.rows).toHaveLength(2);
    const sortedReadyToAccepted = directPg.rows.map((r) =>
      Number(r.ready_to_accepted_ms.toFixed(2)),
    );
    const sortedOfferAccept = directPg.rows
      .map((r) => Number(r.offer_accept_ms.toFixed(2)))
      .sort((a, b) => a - b);

    // Reassigned Order 1's READY->accepted strictly exceeds both its firstOffer (20ms) and offer->accept
    const reassignedRow = directPg.rows.find((r) => r.order_id === order1Id);
    expect(reassignedRow).toBeDefined();
    if (!reassignedRow) throw new Error('Expected reassignedRow');
    expect(reassignedRow.ready_to_accepted_ms).toBeGreaterThan(
      reassignedRow.first_offer_ms + reassignedRow.offer_accept_ms,
    );

    const metrics = await collectDatabaseMetrics(client);
    expect(metrics.measurementErrors).toBe(0);
    expect(metrics.firstOfferLatencyMs.sampleCount).toBe(3);
    expect(metrics.offerAcceptanceLatencyMs.sampleCount).toBe(2);
    expect(metrics.offerAcceptanceLatencyMs.maxMs).toBeCloseTo(sortedOfferAccept[1] ?? 0, 1);
    expect(metrics.readyToAcceptedLatencyMs.sampleCount).toBe(2);
    expect(metrics.readyToAcceptedLatencyMs.p50Ms).toBeCloseTo(sortedReadyToAccepted[0] ?? 0, 1);
    expect(metrics.readyToAcceptedLatencyMs.p95Ms).toBeCloseTo(sortedReadyToAccepted[1] ?? 0, 1);
    expect(metrics.readyToAcceptedLatencyMs.maxMs).toBeCloseTo(sortedReadyToAccepted[1] ?? 0, 1);
  });
});
