import { randomBytes, randomUUID } from 'node:crypto';
import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import { jwtService, type JwtService } from '../auth/jwt.service.js';
import {
  evalActorsResponseSchema,
  type EvalActorsBody,
  type EvalActorsResponse,
} from './evaluation.schemas.js';

export const EVAL_DEFAULT_MENU_ITEMS = [
  { name: 'Veg Thali', pricePaise: 35_000 },
  { name: 'Paneer Roll', pricePaise: 18_000 },
  { name: 'Masala Chai', pricePaise: 3_000 },
] as const;

const METERS_PER_DEGREE_LAT = 111_320;
const DEFAULT_DISTRIBUTION_RADIUS_M = 2_000;

export interface GeoPoint {
  lat: number;
  lng: number;
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function clampLatitude(lat: number): number {
  return Math.min(90, Math.max(-90, lat));
}

function normalizeLongitude(lng: number): number {
  if (lng >= -180 && lng <= 180) {
    return lng;
  }
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 && lng > 0 ? 180 : wrapped;
}

export function samplePointWithinRadius(
  center: GeoPoint,
  radiusMeters: number,
  nextRandom: () => number,
): GeoPoint {
  // Uniformly distributed in 2D disk: r = R * sqrt(u1), theta = 2*pi*u2
  const r = radiusMeters * Math.sqrt(nextRandom());
  const theta = 2 * Math.PI * nextRandom();

  const dLat = (r * Math.cos(theta)) / METERS_PER_DEGREE_LAT;
  const targetLat = clampLatitude(center.lat + dLat);

  // Guard cos(lat) near poles to prevent division by zero
  const cosLat = Math.max(Math.abs(Math.cos((center.lat * Math.PI) / 180)), 1e-4);
  const dLng = (r * Math.sin(theta)) / (METERS_PER_DEGREE_LAT * cosLat);
  const targetLng = normalizeLongitude(center.lng + dLng);

  return {
    lat: Number(targetLat.toFixed(6)),
    lng: Number(targetLng.toFixed(6)),
  };
}

export interface EvaluationServiceDeps {
  jwt?: JwtService;
  seed?: number;
  radiusMeters?: number;
  faultInjector?: {
    afterUsersInsert?: () => Promise<void>;
    afterProfilesInsert?: () => Promise<void>;
  };
}

export async function createEvaluationActors(
  input: EvalActorsBody,
  deps: EvaluationServiceDeps = {},
): Promise<EvalActorsResponse> {
  const prisma = getPrismaClient();
  const jwt = deps.jwt ?? jwtService;
  const seed = deps.seed ?? randomBytes(4).readUInt32BE(0);
  const radiusMeters = deps.radiusMeters ?? DEFAULT_DISTRIBUTION_RADIUS_M;
  const nextRandom = createPrng(seed);

  const riderRecords = Array.from({ length: input.riders }, (_, i) => ({
    id: randomUUID(),
    role: 'RIDER' as const,
    displayName: `Eval Rider ${String(i + 1)}`,
    isEval: true,
    capacity: input.rider_capacity,
  }));

  const restaurantRecords = Array.from({ length: input.restaurants }, (_, i) => {
    const coords =
      i === 0
        ? { lat: Number(input.near.lat.toFixed(6)), lng: Number(input.near.lng.toFixed(6)) }
        : samplePointWithinRadius(input.near, radiusMeters, nextRandom);
    return {
      id: randomUUID(),
      role: 'RESTAURANT' as const,
      displayName: `Eval Restaurant ${String(i + 1)}`,
      isEval: true,
      name: `Eval Kitchen ${String(i + 1)}`,
      lat: coords.lat,
      lng: coords.lng,
    };
  });

  const customerRecords = Array.from({ length: input.customers }, (_, i) => {
    const coords = samplePointWithinRadius(input.near, radiusMeters, nextRandom);
    return {
      id: randomUUID(),
      role: 'CUSTOMER' as const,
      displayName: `Eval Customer ${String(i + 1)}`,
      isEval: true,
      homeLat: coords.lat,
      homeLng: coords.lng,
    };
  });

  const menuItemRecords = restaurantRecords.flatMap((restaurant) =>
    EVAL_DEFAULT_MENU_ITEMS.map((item) => ({
      id: randomUUID(),
      restaurantId: restaurant.id,
      name: item.name,
      pricePaise: item.pricePaise,
      isAvailable: true,
    })),
  );

  // Step 3: Sign all JWTs in memory BEFORE opening the database transaction
  const [riders, restaurants, customers] = await Promise.all([
    Promise.all(
      riderRecords.map(async (r) => ({
        id: r.id,
        token: await jwt.signToken({ sub: r.id, role: 'RIDER' }),
        capacity: r.capacity,
      })),
    ),
    Promise.all(
      restaurantRecords.map(async (r) => ({
        id: r.id,
        token: await jwt.signToken({ sub: r.id, role: 'RESTAURANT' }),
      })),
    ),
    Promise.all(
      customerRecords.map(async (c) => ({
        id: c.id,
        token: await jwt.signToken({ sub: c.id, role: 'CUSTOMER' }),
      })),
    ),
  ]);

  // Step 4: Validate generated response structure before database writes
  const responsePayload = evalActorsResponseSchema.parse({
    riders,
    restaurants,
    customers,
  });

  const allUsers = [
    ...riderRecords.map((r) => ({
      id: r.id,
      role: r.role,
      displayName: r.displayName,
      isEval: r.isEval,
    })),
    ...restaurantRecords.map((r) => ({
      id: r.id,
      role: r.role,
      displayName: r.displayName,
      isEval: r.isEval,
    })),
    ...customerRecords.map((c) => ({
      id: c.id,
      role: c.role,
      displayName: c.displayName,
      isEval: c.isEval,
    })),
  ];

  // Step 5: Atomically insert users, role profiles, and menu items
  if (allUsers.length > 0) {
    await prisma.$transaction(
      async (tx) => {
        await tx.user.createMany({ data: allUsers });

        if (deps.faultInjector?.afterUsersInsert) {
          await deps.faultInjector.afterUsersInsert();
        }

        if (riderRecords.length > 0) {
          await tx.rider.createMany({
            data: riderRecords.map((r) => ({
              id: r.id,
              role: r.role,
              capacity: r.capacity,
            })),
          });
        }

        if (restaurantRecords.length > 0) {
          await tx.restaurant.createMany({
            data: restaurantRecords.map((r) => ({
              id: r.id,
              role: r.role,
              name: r.name,
              lat: r.lat,
              lng: r.lng,
            })),
          });
        }

        if (customerRecords.length > 0) {
          await tx.customer.createMany({
            data: customerRecords.map((c) => ({
              id: c.id,
              role: c.role,
              homeLat: c.homeLat,
              homeLng: c.homeLng,
            })),
          });
        }

        if (deps.faultInjector?.afterProfilesInsert) {
          await deps.faultInjector.afterProfilesInsert();
        }

        if (menuItemRecords.length > 0) {
          await tx.menuItem.createMany({
            data: menuItemRecords,
          });
        }
      },
      { maxWait: 5_000, timeout: 10_000 },
    );
  }

  // Step 7: Return tokens only after commit succeeds
  return responsePayload;
}
