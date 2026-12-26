import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  ensureRedisConnected,
  getLocationRedisClient,
} from '../../infrastructure/redis/redis-client.js';
import {
  createRiderRedisKeys,
  type RiderRedisKeys,
} from '../../infrastructure/redis/redis-keys.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  CLEANUP_STALE_RIDERS_LUA,
  CLEANUP_STALE_RIDERS_LUA_SHA1,
  UPDATE_LOCATION_LUA,
  UPDATE_LOCATION_LUA_SHA1,
} from './rider-location.lua.js';
import type { LatestRiderLocation, StaleRiderCleanupResult } from './rider-location.types.js';
import {
  assertValidRedisGeoCoordinates,
  REDIS_GEO_MAX_LAT,
  REDIS_GEO_MAX_LNG,
  REDIS_GEO_MIN_LAT,
  REDIS_GEO_MIN_LNG,
} from './rider.schemas.js';

export interface RiderLocationRepositoryOptions {
  redis?: Redis;
  keyPrefix?: string;
  offlineAfterSeconds?: number;
  locationTtlSeconds?: number;
}

export interface GeoRadiusCandidate {
  riderId: string;
  distanceMeters: number;
}

export function isLocationFresh(
  lastSeenMs: number,
  nowMs: number,
  offlineAfterMs: number,
): boolean {
  return (
    Number.isFinite(lastSeenMs) &&
    Number.isFinite(nowMs) &&
    Number.isFinite(offlineAfterMs) &&
    lastSeenMs <= nowMs &&
    nowMs - lastSeenMs < offlineAfterMs
  );
}

function parseRedisTimeReply(reply: unknown): number {
  if (!Array.isArray(reply) || reply.length < 2) {
    throw new Error('Unexpected Redis TIME reply');
  }
  const secs = Number(reply[0]);
  const micros = Number(reply[1]);
  if (!Number.isFinite(secs) || !Number.isFinite(micros)) {
    throw new Error('Invalid Redis TIME values');
  }
  return secs * 1000 + Math.floor(micros / 1000);
}

function toLocationUnavailableError(err: unknown): AppError {
  return new AppError({
    statusCode: 503,
    code: 'LOCATION_SERVICE_UNAVAILABLE',
    message: 'Rider location service is temporarily unavailable',
    cause: err,
  });
}

export class RiderLocationRepository {
  private readonly redisOverride?: Redis | undefined;
  private readonly keys: RiderRedisKeys;
  private readonly offlineAfterMs: number;
  private readonly locationTtlSeconds: number;

  constructor(options: RiderLocationRepositoryOptions = {}) {
    this.redisOverride = options.redis;
    this.keys = createRiderRedisKeys(options.keyPrefix ?? env.REDIS_KEY_PREFIX);
    const offlineSecs = options.offlineAfterSeconds ?? env.RIDER_OFFLINE_AFTER_SECONDS;
    this.offlineAfterMs = offlineSecs * 1000;
    this.locationTtlSeconds = options.locationTtlSeconds ?? Math.max(offlineSecs * 2, 120);
  }

  public getKeys(): RiderRedisKeys {
    return this.keys;
  }

  public getOfflineAfterMs(): number {
    return this.offlineAfterMs;
  }

  private async getRedis(): Promise<Redis> {
    return ensureRedisConnected(this.redisOverride ?? getLocationRedisClient());
  }

  private async evalLua(
    script: string,
    sha1: string,
    numKeys: number,
    args: Array<string | number>,
  ): Promise<unknown> {
    const redis = await this.getRedis();
    try {
      return await redis.evalsha(sha1, numKeys, ...args);
    } catch (err) {
      if (err instanceof Error && err.message.includes('NOSCRIPT')) {
        return await redis.eval(script, numKeys, ...args);
      }
      throw err;
    }
  }

  public async updateLocation(
    riderId: string,
    lat: number,
    lng: number,
  ): Promise<{ lastSeenMs: number; lastSeenAt: string }> {
    assertValidRedisGeoCoordinates(lat, lng);
    const normalizedId = riderId.toLowerCase();

    try {
      const reply = await this.evalLua(UPDATE_LOCATION_LUA, UPDATE_LOCATION_LUA_SHA1, 3, [
        this.keys.geoKey,
        this.keys.lastSeenKey,
        this.keys.locationKey(normalizedId),
        normalizedId,
        String(lng),
        String(lat),
        String(this.locationTtlSeconds),
      ]);

      const lastSeenMs = Number(reply);
      if (!Number.isFinite(lastSeenMs)) {
        throw new Error('Invalid timestamp returned from Redis location script');
      }

      return {
        lastSeenMs,
        lastSeenAt: new Date(lastSeenMs).toISOString(),
      };
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.warn(
        { redis_availability_failure: true, errName: err instanceof Error ? err.name : 'Error' },
        'Redis location update failed',
      );
      throw toLocationUnavailableError(err);
    }
  }

  public async getLatestLocation(riderId: string): Promise<LatestRiderLocation> {
    const results = await this.getLatestLocationsBatch([riderId]);
    const first = results[0];
    if (!first) {
      return {
        riderId: riderId.toLowerCase(),
        lat: null,
        lng: null,
        lastSeenAt: null,
        lastSeenMs: null,
        online: false,
      };
    }
    return first;
  }

  public async getLatestLocationsBatch(
    riderIds: ReadonlyArray<string>,
    nowMsOverride?: number,
  ): Promise<LatestRiderLocation[]> {
    const normalizedIds = riderIds.map((id) => id.toLowerCase());
    if (normalizedIds.length === 0) {
      return [];
    }

    try {
      const redis = await this.getRedis();
      const pipeline = redis.pipeline();
      if (nowMsOverride === undefined) {
        pipeline.time();
      }
      pipeline.zmscore(this.keys.lastSeenKey, ...normalizedIds);
      for (const id of normalizedIds) {
        pipeline.hgetall(this.keys.locationKey(id));
      }

      const replies = await pipeline.exec();
      if (!replies) {
        throw new Error('Redis pipeline returned null');
      }

      let cursor = 0;
      let nowMs: number;
      if (nowMsOverride === undefined) {
        const [timeErr, timeVal] = replies[cursor++] ?? [];
        if (timeErr) throw timeErr;
        nowMs = parseRedisTimeReply(timeVal);
      } else {
        nowMs = nowMsOverride;
      }

      const [scoreErr, scoreVal] = replies[cursor++] ?? [];
      if (scoreErr) throw scoreErr;
      if (!Array.isArray(scoreVal) || scoreVal.length !== normalizedIds.length) {
        throw new Error('Unexpected Redis ZMSCORE reply');
      }
      const scores = scoreVal as Array<string | null>;

      return normalizedIds.map((id, idx) => {
        const scoreRaw = scores[idx];
        const [hashErr, hashVal] = replies[cursor + idx] ?? [];
        if (hashErr) {
          throw hashErr;
        }
        if (hashVal === null || typeof hashVal !== 'object' || Array.isArray(hashVal)) {
          throw new Error('Unexpected Redis HGETALL reply');
        }

        const hash = hashVal as Record<string, string>;
        const scoreMs = scoreRaw !== null && scoreRaw !== undefined ? Number(scoreRaw) : Number.NaN;
        const hashMs =
          hash['last_seen_ms'] !== undefined ? Number(hash['last_seen_ms']) : Number.NaN;
        const lat = hash['lat'] !== undefined ? Number(hash['lat']) : Number.NaN;
        const lng = hash['lng'] !== undefined ? Number(hash['lng']) : Number.NaN;

        const hasValidCoords =
          Number.isFinite(lat) &&
          Number.isFinite(lng) &&
          lat >= REDIS_GEO_MIN_LAT &&
          lat <= REDIS_GEO_MAX_LAT &&
          lng >= REDIS_GEO_MIN_LNG &&
          lng <= REDIS_GEO_MAX_LNG;

        const hasMatchingPair =
          Number.isFinite(scoreMs) &&
          Number.isFinite(hashMs) &&
          scoreMs === hashMs &&
          scoreMs <= nowMs &&
          hasValidCoords;

        // If stale cleanup already ZREM'd lastSeenKey while the location hash is still within TTL,
        // preserve the trustworthy hash timestamp for OFFLINE classification without returning stale coords.
        const hasHashOnlyAfterCleanup =
          scoreRaw === null && Number.isFinite(hashMs) && hashMs <= nowMs && hasValidCoords;

        if (hasMatchingPair && isLocationFresh(scoreMs, nowMs, this.offlineAfterMs)) {
          return {
            riderId: id,
            lat,
            lng,
            lastSeenAt: new Date(scoreMs).toISOString(),
            lastSeenMs: scoreMs,
            online: true,
          };
        }

        if (hasMatchingPair || hasHashOnlyAfterCleanup) {
          const observedMs = hasMatchingPair ? scoreMs : hashMs;
          return {
            riderId: id,
            lat: null,
            lng: null,
            lastSeenAt: new Date(observedMs).toISOString(),
            lastSeenMs: observedMs,
            online: false,
          };
        }

        return {
          riderId: id,
          lat: null,
          lng: null,
          lastSeenAt: null,
          lastSeenMs: null,
          online: false,
        };
      });
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.warn(
        { redis_availability_failure: true, errName: err instanceof Error ? err.name : 'Error' },
        'Redis latest location lookup failed',
      );
      throw toLocationUnavailableError(err);
    }
  }

  public async searchGeoRadius(
    lng: number,
    lat: number,
    radiusKm: number,
    count: number,
  ): Promise<GeoRadiusCandidate[]> {
    assertValidRedisGeoCoordinates(lat, lng);

    try {
      const redis = await this.getRedis();
      const reply = await redis.call(
        'GEOSEARCH',
        this.keys.geoKey,
        'FROMLONLAT',
        String(lng),
        String(lat),
        'BYRADIUS',
        String(radiusKm),
        'km',
        'ASC',
        'WITHDIST',
        'COUNT',
        String(count),
      );

      if (!Array.isArray(reply)) {
        throw new Error('Unexpected Redis GEOSEARCH reply');
      }

      const candidates: GeoRadiusCandidate[] = [];
      for (const entry of reply) {
        if (!Array.isArray(entry) || entry.length < 2) {
          throw new Error('Unexpected Redis GEOSEARCH entry');
        }
        const id = String(entry[0]).toLowerCase();
        const distKm = Number(entry[1]);
        if (!id || !Number.isFinite(distKm) || distKm < 0) {
          throw new Error('Invalid Redis GEOSEARCH candidate values');
        }
        candidates.push({
          riderId: id,
          distanceMeters: Math.round(distKm * 1000 * 100) / 100,
        });
      }

      return candidates;
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.warn(
        { redis_availability_failure: true, errName: err instanceof Error ? err.name : 'Error' },
        'Redis GEOSEARCH failed',
      );
      throw toLocationUnavailableError(err);
    }
  }

  public async cleanupStaleRiders(
    batchSize: number = env.RIDER_LOCATION_CLEANUP_BATCH_SIZE,
  ): Promise<StaleRiderCleanupResult> {
    try {
      const reply = await this.evalLua(CLEANUP_STALE_RIDERS_LUA, CLEANUP_STALE_RIDERS_LUA_SHA1, 2, [
        this.keys.geoKey,
        this.keys.lastSeenKey,
        String(this.offlineAfterMs),
        String(batchSize),
      ]);

      if (!Array.isArray(reply) || reply.length < 3) {
        throw new Error('Unexpected Redis cleanup reply');
      }

      return {
        removed: Number(reply[0]),
        scanned: Number(reply[1]),
        nowMs: Number(reply[2]),
      };
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      throw toLocationUnavailableError(err);
    }
  }
}

export const riderLocationRepository = new RiderLocationRepository();
