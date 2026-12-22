import type { PrismaClient } from '../../generated/prisma/client.js';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';

export interface RiderCapacityRecord {
  id: string;
  capacity: number;
  reserved: number;
  activeLoad: number;
}

export interface RiderAvailabilityRepositoryOptions {
  prisma?: PrismaClient;
}

export function isRiderCapacityEligible(rider: RiderCapacityRecord): boolean {
  return (
    rider.capacity > 0 &&
    rider.reserved >= 0 &&
    rider.activeLoad >= 0 &&
    rider.reserved + rider.activeLoad < rider.capacity
  );
}

export class RiderAvailabilityRepository {
  private readonly prisma?: PrismaClient | undefined;

  constructor(options: RiderAvailabilityRepositoryOptions = {}) {
    this.prisma = options.prisma;
  }

  private getDb(): PrismaClient {
    return this.prisma ?? getPrismaClient();
  }

  public async findRiderCapacities(
    riderIds: ReadonlyArray<string>,
  ): Promise<Map<string, RiderCapacityRecord>> {
    const normalized = Array.from(new Set(riderIds.map((id) => id.toLowerCase())));
    if (normalized.length === 0) {
      return new Map();
    }

    const rows = await this.getDb().rider.findMany({
      where: { id: { in: normalized } },
      select: {
        id: true,
        capacity: true,
        reserved: true,
        activeLoad: true,
      },
    });

    return new Map(rows.map((r) => [r.id.toLowerCase(), r]));
  }
}

export const riderAvailabilityRepository = new RiderAvailabilityRepository();
