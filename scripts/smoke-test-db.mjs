import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

let spCounter = 0;
async function expectDbError(label, expectedCode, fn) {
  const sp = `sp_${++spCounter}`;
  await client.query(`SAVEPOINT ${sp}`);
  try {
    await fn();
    assert.fail(`${label}: expected DB error ${expectedCode} but succeeded`);
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    const pgCode = err?.code;
    assert.equal(
      pgCode,
      expectedCode,
      `${label}: expected code ${expectedCode}, got ${pgCode} (${err?.message})`,
    );
    console.log(`PASS: ${label} -> rejected with ${pgCode}`);
  } finally {
    await client.query(`RELEASE SAVEPOINT ${sp}`);
  }
}

function pass(label) {
  console.log(`PASS: ${label}`);
}

try {
  await client.query('BEGIN');

  const custUserId = randomUUID();
  const restUserId = randomUUID();
  const riderUserId = randomUUID();
  const rider2UserId = randomUUID();
  const orderHash = 'a'.repeat(64);

  // 1. Valid customer creation
  await client.query(
    `INSERT INTO users (id, role, display_name) VALUES ($1, 'CUSTOMER', 'Test Customer')`,
    [custUserId],
  );
  await client.query(
    `INSERT INTO customers (id, role, home_lat, home_lng) VALUES ($1, 'CUSTOMER', 12.9716, 77.5946)`,
    [custUserId],
  );
  pass('1. Valid customer creation');

  // 2. Valid restaurant creation
  await client.query(
    `INSERT INTO users (id, role, display_name) VALUES ($1, 'RESTAURANT', 'Test Rest User')`,
    [restUserId],
  );
  await client.query(
    `INSERT INTO restaurants (id, role, name, lat, lng, avg_prep_minutes) VALUES ($1, 'RESTAURANT', 'Test Kitchen', 12.972, 77.595, 15)`,
    [restUserId],
  );
  pass('2. Valid restaurant creation');

  // 3. Valid rider creation
  await client.query(
    `INSERT INTO users (id, role, display_name) VALUES ($1, 'RIDER', 'Rider One')`,
    [riderUserId],
  );
  await client.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'RIDER', 1)`, [
    riderUserId,
  ]);
  await client.query(
    `INSERT INTO users (id, role, display_name) VALUES ($1, 'RIDER', 'Rider Two')`,
    [rider2UserId],
  );
  await client.query(`INSERT INTO riders (id, role, capacity) VALUES ($1, 'RIDER', 1)`, [
    rider2UserId,
  ]);
  pass('3. Valid rider creation');

  // 4. Valid PLACED order creation
  const order1Id = randomUUID();
  await client.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, $3, 'idem-1', $4, 25000, 12.972, 77.595, 12.9716, 77.5946)`,
    [order1Id, custUserId, restUserId, orderHash],
  );
  pass('4. Valid PLACED order creation');

  // 5. Direct READY order insertion rejected
  await expectDbError('5. Direct READY order insertion rejected', 'TL004', () =>
    client.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, status, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, $3, 'idem-bad-ready', $4, 'READY', 25000, 12.972, 77.595, 12.9716, 77.5946)`,
      [randomUUID(), custUserId, restUserId, orderHash],
    ),
  );

  // 6. Incorrect successful payment amount rejected
  await expectDbError('6. Incorrect successful payment amount rejected', '23514', () =>
    client.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 24999 WHERE id = $1`,
      [order1Id],
    ),
  );

  // 7. Partially populated payment fields rejected
  await expectDbError('7. Partially populated payment fields rejected', '23514', () =>
    client.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = NULL WHERE id = $1`,
      [order1Id],
    ),
  );

  // 8. Unpaid order acceptance rejected
  await expectDbError('8. Unpaid order acceptance rejected', '23514', () =>
    client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [order1Id]),
  );

  // 9. Duplicate customer idempotency key rejected
  await expectDbError('9. Duplicate customer idempotency key rejected', '23505', () =>
    client.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1, $2, $3, 'idem-1', $4, 25000, 12.972, 77.595, 12.9716, 77.5946)`,
      [randomUUID(), custUserId, restUserId, orderHash],
    ),
  );

  // 10. Valid paid order can become ACCEPTED
  await client.query(
    `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 25000 WHERE id = $1`,
    [order1Id],
  );
  await client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [order1Id]);
  pass('10. Valid paid order can become ACCEPTED');

  // 11. ACCEPTED can become READY
  await client.query(`UPDATE orders SET status = 'READY' WHERE id = $1`, [order1Id]);
  const readyRow = await client.query(
    `SELECT ready_at, next_dispatch_at FROM orders WHERE id = $1`,
    [order1Id],
  );
  assert.ok(readyRow.rows[0].ready_at !== null);
  assert.ok(readyRow.rows[0].next_dispatch_at !== null);
  pass('11. ACCEPTED can become READY');

  // 12. Pending offer reserves capacity
  const offer1Id = randomUUID();
  await client.query(
    `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m)
     VALUES ($1, $2, $3, 0, 1, 450)`,
    [offer1Id, order1Id, riderUserId],
  );
  const riderAfterOffer = await client.query(
    `SELECT reserved, active_load FROM riders WHERE id = $1`,
    [riderUserId],
  );
  assert.deepEqual(riderAfterOffer.rows[0], { reserved: 1, active_load: 0 });
  pass('12. Pending offer reserves capacity');

  // 13. Second active offer for the same order rejected
  await expectDbError('13. Second active offer for the same order rejected', '23505', () =>
    client.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1, $2, $3, 0, 2, 600)`,
      [randomUUID(), order1Id, rider2UserId],
    ),
  );

  // Prepare a second READY order to test rider 1 capacity overflow
  const order2Id = randomUUID();
  await client.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, $3, 'idem-2', $4, 15000, 12.972, 77.595, 12.9716, 77.5946)`,
    [order2Id, custUserId, restUserId, orderHash],
  );
  await client.query(
    `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 15000 WHERE id = $1`,
    [order2Id],
  );
  await client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [order2Id]);
  await client.query(`UPDATE orders SET status = 'READY' WHERE id = $1`, [order2Id]);

  // 14. Rider capacity overflow rejected
  await expectDbError('14. Rider capacity overflow rejected', '23514', () =>
    client.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1, $2, $3, 0, 1, 500)`,
      [randomUUID(), order2Id, riderUserId],
    ),
  );

  // 15. Offer acceptance transfers reserved to active capacity
  await client.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [offer1Id]);
  const riderAfterAccept = await client.query(
    `SELECT reserved, active_load FROM riders WHERE id = $1`,
    [riderUserId],
  );
  assert.deepEqual(riderAfterAccept.rows[0], { reserved: 0, active_load: 1 });
  pass('15. Offer acceptance transfers reserved to active capacity');

  // 16. Pickup requires an accepted assignment (order2 has none)
  await expectDbError('16. Pickup requires an accepted assignment', 'TL005', () =>
    client.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [order2Id]),
  );

  // Complete order1 delivery
  await client.query(`UPDATE orders SET status = 'PICKED_UP' WHERE id = $1`, [order1Id]);
  await client.query(`UPDATE dispatch_offers SET status = 'COMPLETED' WHERE id = $1`, [offer1Id]);
  await client.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [order1Id]);
  const riderAfterDeliver = await client.query(
    `SELECT reserved, active_load FROM riders WHERE id = $1`,
    [riderUserId],
  );
  assert.deepEqual(riderAfterDeliver.rows[0], { reserved: 0, active_load: 0 });
  pass('17. Delivery releases active capacity');

  // 18. Cancelled order cannot receive a new offer
  await client.query(
    `UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Customer cancelled', cancelled_by_role = 'CUSTOMER' WHERE id = $1`,
    [order2Id],
  );
  await expectDbError('18. Cancelled order cannot receive a new offer', 'TL003', () =>
    client.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m)
       VALUES ($1, $2, $3, 0, 1, 500)`,
      [randomUUID(), order2Id, riderUserId],
    ),
  );

  // 19. Expired offer acceptance rejected
  const order3Id = randomUUID();
  await client.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, $3, 'idem-3', $4, 18000, 12.972, 77.595, 12.9716, 77.5946)`,
    [order3Id, custUserId, restUserId, orderHash],
  );
  await client.query(
    `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 18000 WHERE id = $1`,
    [order3Id],
  );
  await client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [order3Id]);
  await client.query(`UPDATE orders SET status = 'READY' WHERE id = $1`, [order3Id]);
  const shortOfferId = randomUUID();
  await client.query(
    `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m, ttl_ms)
     VALUES ($1, $2, $3, 0, 1, 300, 1000)`,
    [shortOfferId, order3Id, riderUserId],
  );
  await new Promise((r) => setTimeout(r, 1150));
  await expectDbError('19. Expired offer acceptance rejected', 'TL001', () =>
    client.query(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`, [shortOfferId]),
  );

  // 20. Counter values remain consistent after transaction rollback
  await client.query('SAVEPOINT sp_rollback_check');
  const riderBeforeRollback = await client.query(
    `SELECT reserved, active_load FROM riders WHERE id = $1`,
    [rider2UserId],
  );
  assert.deepEqual(riderBeforeRollback.rows[0], { reserved: 0, active_load: 0 });
  await client
    .query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m)
     VALUES ($1, $2, $3, 0, 1, 200)`,
      [randomUUID(), order3Id, rider2UserId],
    )
    .catch(() => {});
  // Wait: order3 already has shortOfferId holding a slot, so insert on order3 fails with 23505!
  // Let's test rollback on rider2 with a fresh READY order4!
  await client.query('ROLLBACK TO SAVEPOINT sp_rollback_check');
  await client.query('SAVEPOINT sp_rollback_check_2');
  const order4Id = randomUUID();
  await client.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, idempotency_key, request_hash, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, $3, 'idem-4', $4, 18000, 12.972, 77.595, 12.9716, 77.5946)`,
    [order4Id, custUserId, restUserId, orderHash],
  );
  await client.query(
    `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = clock_timestamp(), paid_amount_paise = 18000 WHERE id = $1`,
    [order4Id],
  );
  await client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [order4Id]);
  await client.query(`UPDATE orders SET status = 'READY' WHERE id = $1`, [order4Id]);
  await client.query(
    `INSERT INTO dispatch_offers (id, order_id, rider_id, dispatch_round, candidate_rank, distance_m)
     VALUES ($1, $2, $3, 0, 1, 200)`,
    [randomUUID(), order4Id, rider2UserId],
  );
  const riderMidTx = await client.query(`SELECT reserved, active_load FROM riders WHERE id = $1`, [
    rider2UserId,
  ]);
  assert.deepEqual(riderMidTx.rows[0], { reserved: 1, active_load: 0 });
  await client.query('ROLLBACK TO SAVEPOINT sp_rollback_check_2');
  const riderPostRollback = await client.query(
    `SELECT reserved, active_load FROM riders WHERE id = $1`,
    [rider2UserId],
  );
  assert.deepEqual(riderPostRollback.rows[0], { reserved: 0, active_load: 0 });
  pass('20. Counter values remain consistent after transaction rollback');

  console.log('ALL 20 DATABASE SMOKE TESTS PASSED');
} finally {
  await client.query('ROLLBACK');
  client.release();
  await pool.end();
}
