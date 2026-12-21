import type { Client, Pool } from 'pg';

type Queryable = Client | Pool;

interface InvariantCheck {
  id: string;
  description: string;
  sql: string;
}

const INVARIANT_CHECKS: InvariantCheck[] = [
  {
    id: 'I1',
    description: 'No order has more than one active claim (holds_slot IS TRUE)',
    sql: `SELECT order_id, count(*)::int AS cnt FROM dispatch_offers WHERE holds_slot IS TRUE GROUP BY order_id HAVING count(*) > 1`,
  },
  {
    id: 'I2',
    description: 'No rider exceeds capacity (active_load + reserved <= capacity)',
    sql: `SELECT id, capacity, reserved, active_load FROM riders WHERE active_load + reserved > capacity`,
  },
  {
    id: 'I3',
    description: 'No rider has negative reserved or active_load',
    sql: `SELECT id, reserved, active_load FROM riders WHERE reserved < 0 OR active_load < 0`,
  },
  {
    id: 'I4',
    description: 'Rider reserved counter equals actual PENDING offers',
    sql: `SELECT r.id, r.reserved, COALESCE(p.cnt, 0)::int AS actual_pending
          FROM riders r
          LEFT JOIN (SELECT rider_id, count(*) AS cnt FROM dispatch_offers WHERE status = 'PENDING' GROUP BY 1) p ON p.rider_id = r.id
          WHERE r.reserved <> COALESCE(p.cnt, 0)`,
  },
  {
    id: 'I5',
    description: 'Rider active_load counter equals actual ACCEPTED offers',
    sql: `SELECT r.id, r.active_load, COALESCE(a.cnt, 0)::int AS actual_accepted
          FROM riders r
          LEFT JOIN (SELECT rider_id, count(*) AS cnt FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY 1) a ON a.rider_id = r.id
          WHERE r.active_load <> COALESCE(a.cnt, 0)`,
  },
  {
    id: 'I6',
    description: 'CANCELLED orders have no active claims',
    sql: `SELECT o.id FROM orders o WHERE o.status = 'CANCELLED' AND EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE)`,
  },
  {
    id: 'I7',
    description: 'DELIVERED orders have no active claims',
    sql: `SELECT o.id FROM orders o WHERE o.status = 'DELIVERED' AND EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.holds_slot IS TRUE)`,
  },
  {
    id: 'I8',
    description: 'PICKED_UP orders have an ACCEPTED assignment',
    sql: `SELECT o.id FROM orders o WHERE o.status = 'PICKED_UP' AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'ACCEPTED')`,
  },
  {
    id: 'I9',
    description: 'Successful payments match order totals',
    sql: `SELECT id, total_paise, paid_amount_paise FROM orders WHERE payment_status = 'SUCCEEDED' AND (paid_amount_paise IS NULL OR paid_amount_paise <> total_paise)`,
  },
  {
    id: 'I10',
    description: 'Active offers (PENDING/ACCEPTED) have holds_slot TRUE',
    sql: `SELECT id, status, holds_slot FROM dispatch_offers WHERE status IN ('PENDING', 'ACCEPTED') AND holds_slot IS DISTINCT FROM TRUE`,
  },
  {
    id: 'I11',
    description: 'Terminal offers have holds_slot NULL',
    sql: `SELECT id, status, holds_slot FROM dispatch_offers WHERE status NOT IN ('PENDING', 'ACCEPTED') AND holds_slot IS NOT NULL`,
  },
  {
    id: 'I12',
    description:
      'No accepted offer (including COMPLETED or later CANCELLED) was accepted at or after expiration',
    sql: `SELECT id, status, accepted_at, expires_at
          FROM dispatch_offers
          WHERE (accepted_at IS NOT NULL AND accepted_at >= expires_at)
             OR (status IN ('ACCEPTED', 'COMPLETED') AND accepted_at IS NULL)`,
  },
  {
    id: 'I13',
    description: 'No order outside READY has a dispatch retry schedule',
    sql: `SELECT id, status, next_dispatch_at FROM orders WHERE status <> 'READY' AND next_dispatch_at IS NOT NULL`,
  },
  {
    id: 'I14',
    description: 'Orders progressed beyond PLACED (except CANCELLED) have successful payment',
    sql: `SELECT id, status, payment_status FROM orders WHERE status NOT IN ('PLACED', 'CANCELLED') AND payment_status <> 'SUCCEEDED'`,
  },
  {
    id: 'I15',
    description: 'Expired or cancelled offers do not hold a slot',
    sql: `SELECT id, status, holds_slot FROM dispatch_offers WHERE status IN ('EXPIRED', 'CANCELLED', 'REJECTED', 'COMPLETED') AND holds_slot IS NOT NULL`,
  },
];

export async function assertAllInvariantsHold(db: Queryable): Promise<void> {
  const violations: Array<{ id: string; description: string; rows: unknown[] }> = [];

  for (const check of INVARIANT_CHECKS) {
    const res = await db.query(check.sql);
    if (res.rows.length > 0) {
      violations.push({
        id: check.id,
        description: check.description,
        rows: res.rows,
      });
    }
  }

  if (violations.length > 0) {
    throw new Error(`Database invariant violations detected: ${JSON.stringify(violations)}`);
  }
}
