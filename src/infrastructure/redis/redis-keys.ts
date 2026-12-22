import { env } from '../../config/env.js';

export interface RiderRedisKeys {
  prefix: string;
  geoKey: string;
  lastSeenKey: string;
  locationKey: (riderId: string) => string;
  locationKeyPrefix: string;
  locationPattern: string;
}

export function createRiderRedisKeys(prefix: string = env.REDIS_KEY_PREFIX): RiderRedisKeys {
  const cleanPrefix = prefix.trim();
  const locationKeyPrefix = `${cleanPrefix}:{riders}:location:`;
  return {
    prefix: cleanPrefix,
    geoKey: `${cleanPrefix}:{riders}:geo`,
    lastSeenKey: `${cleanPrefix}:{riders}:last-seen`,
    locationKey: (riderId: string) => `${locationKeyPrefix}${riderId.toLowerCase()}`,
    locationKeyPrefix,
    locationPattern: `${locationKeyPrefix}*`,
  };
}
