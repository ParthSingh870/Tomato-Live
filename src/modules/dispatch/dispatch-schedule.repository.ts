import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import type { DispatchScheduleSnapshot } from './dispatch.types.js';

export interface DispatchScheduleRepositoryOptions {
  prisma?: PrismaClient;
}

export class DispatchScheduleRepository {
  private readonly prismaOverride?: PrismaClient | undefined;

  constructor(options: DispatchScheduleRepositoryOptions = {}) {
    this.prismaOverride = options.prisma;
  }

  private getPrisma(): PrismaClient {
    return this.prismaOverride ?? getPrismaClient();
  }

  /**
   * Read-only discovery of due READY orders, orphaned READY orders (NULL next_dispatch_at
   * without active claim), and expired PENDING offers using a stable PostgreSQL clock cutoff.
   * Acquires no row locks and performs no mutations.
   */
  public async findSchedulingCandidates(batchSize: number): Promise<DispatchScheduleSnapshot> {
    const prisma = this.getPrisma();

    const [clockRow] = await prisma.$queryRaw<Array<{ cutoff: Date }>>(
      Prisma.sql`SELECT clock_timestamp() AS cutoff`,
    );
    const cutoffIso = (clockRow?.cutoff ?? new Date()).toISOString();

    // Query A1: READY orders with due next_dispatch_at and no active holds_slot claim
    const dueRows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT o.id
      FROM orders o
      WHERE o.status = 'READY'
        AND o.next_dispatch_at IS NOT NULL
        AND o.next_dispatch_at <= ${cutoffIso}::timestamptz
        AND NOT EXISTS (
          SELECT 1
          FROM dispatch_offers do2
          WHERE do2.order_id = o.id
            AND do2.holds_slot = TRUE
        )
      ORDER BY o.next_dispatch_at ASC, o.ready_at ASC NULLS LAST, o.id ASC
      LIMIT ${batchSize}::int
    `);

    // Query A2: Orphaned READY orders with NULL next_dispatch_at and no active claim
    const orphanRows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT o.id
      FROM orders o
      WHERE o.status = 'READY'
        AND o.next_dispatch_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM dispatch_offers do2
          WHERE do2.order_id = o.id
            AND do2.holds_slot = TRUE
        )
      ORDER BY o.ready_at ASC NULLS LAST, o.id ASC
      LIMIT ${batchSize}::int
    `);

    // Query B: Expired PENDING dispatch offers returning their order IDs
    const expiredOfferRows = await prisma.$queryRaw<Array<{ orderId: string }>>(Prisma.sql`
      SELECT doff.order_id AS "orderId"
      FROM dispatch_offers doff
      WHERE doff.status = 'PENDING'
        AND doff.expires_at <= ${cutoffIso}::timestamptz
      ORDER BY doff.expires_at ASC, doff.id ASC
      LIMIT ${batchSize}::int
    `);

    const dueOrderIds = dueRows.map((r) => r.id.toLowerCase());
    const orphanOrderIds = orphanRows.map((r) => r.id.toLowerCase());
    const expiredOfferOrderIds = expiredOfferRows.map((r) => r.orderId.toLowerCase());

    const seen = new Set<string>();
    const allOrderIds: string[] = [];
    // Publication priority: 1) expired pending offers, 2) due READY orders, 3) orphan READY orders
    for (const id of [...expiredOfferOrderIds, ...dueOrderIds, ...orphanOrderIds]) {
      if (!seen.has(id)) {
        seen.add(id);
        allOrderIds.push(id);
      }
    }

    return {
      dueOrderIds,
      orphanOrderIds,
      expiredOfferOrderIds,
      allOrderIds,
    };
  }
}

export const dispatchScheduleRepository = new DispatchScheduleRepository();
