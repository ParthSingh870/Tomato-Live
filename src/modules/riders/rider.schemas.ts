import { z } from 'zod';
import { AppError } from '../../shared/errors/app-error.js';
import type { Coordinates } from './rider-location.types.js';

// Redis GEOADD supports latitudes in [-85.05112878, 85.05112878] and longitudes in [-180, 180].
export const REDIS_GEO_MAX_LAT = 85.05112878;
export const REDIS_GEO_MIN_LAT = -85.05112878;
export const REDIS_GEO_MAX_LNG = 180;
export const REDIS_GEO_MIN_LNG = -180;

export const riderIdParamSchema = z.object({
  id: z.uuid('Invalid rider ID').transform((v) => v.toLowerCase()),
});

const latSchema = z
  .number()
  .min(REDIS_GEO_MIN_LAT, `lat must be >= ${String(REDIS_GEO_MIN_LAT)}`)
  .max(REDIS_GEO_MAX_LAT, `lat must be <= ${String(REDIS_GEO_MAX_LAT)}`);

const lngSchema = z
  .number()
  .min(REDIS_GEO_MIN_LNG, `lng must be >= ${String(REDIS_GEO_MIN_LNG)}`)
  .max(REDIS_GEO_MAX_LNG, `lng must be <= ${String(REDIS_GEO_MAX_LNG)}`);

export const updateRiderLocationBodySchema = z.looseObject({
  lat: latSchema.optional(),
  lng: lngSchema.optional(),
  latitude: latSchema.optional(),
  longitude: lngSchema.optional(),
});

export const riderLocationResponseSchema = z.object({
  rider_id: z.uuid(),
  online: z.boolean(),
  location: z.object({
    lat: z.number(),
    lng: z.number(),
  }),
  last_seen_at: z.iso.datetime(),
});

export function assertValidRedisGeoCoordinates(lat: number, lng: number): void {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < REDIS_GEO_MIN_LAT ||
    lat > REDIS_GEO_MAX_LAT ||
    lng < REDIS_GEO_MIN_LNG ||
    lng > REDIS_GEO_MAX_LNG
  ) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Coordinates out of Redis GEO bounds (lat [${String(REDIS_GEO_MIN_LAT)}, ${String(REDIS_GEO_MAX_LAT)}], lng [-180, 180])`,
    });
  }
}

export function parseRiderLocationBody(rawBody: unknown): Coordinates {
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid rider location payload',
    });
  }

  const parsed = updateRiderLocationBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid coordinates',
      details: parsed.error.issues,
    });
  }

  const { lat, latitude, lng, longitude } = parsed.data;

  if (lat !== undefined && latitude !== undefined && lat !== latitude) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Conflicting lat and latitude aliases provided',
    });
  }
  if (lng !== undefined && longitude !== undefined && lng !== longitude) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Conflicting lng and longitude aliases provided',
    });
  }

  const resolvedLat = lat ?? latitude;
  const resolvedLng = lng ?? longitude;

  if (resolvedLat === undefined || resolvedLng === undefined) {
    throw new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Both lat and lng coordinates are required',
    });
  }

  return {
    lat: Object.is(resolvedLat, -0) ? 0 : resolvedLat,
    lng: Object.is(resolvedLng, -0) ? 0 : resolvedLng,
  };
}
