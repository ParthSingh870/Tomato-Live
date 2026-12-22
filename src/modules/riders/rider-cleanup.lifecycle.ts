import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  riderLocationRepository as defaultRepo,
  type RiderLocationRepository,
} from './rider-location.repository.js';

export interface RiderCleanupLifecycleOptions {
  repository?: RiderLocationRepository;
  intervalSeconds?: number;
  batchSize?: number;
}

export interface RiderCleanupLifecycle {
  stop: () => void;
}

export function startRiderLocationCleanupLifecycle(
  options: RiderCleanupLifecycleOptions = {},
): RiderCleanupLifecycle {
  const repository = options.repository ?? defaultRepo;
  const intervalMs =
    (options.intervalSeconds ?? env.RIDER_LOCATION_CLEANUP_INTERVAL_SECONDS) * 1000;
  const batchSize = options.batchSize ?? env.RIDER_LOCATION_CLEANUP_BATCH_SIZE;

  let isRunning = false;
  let lastErrorLogAt = 0;

  const timer = setInterval(() => {
    if (isRunning) {
      return;
    }
    isRunning = true;

    void repository
      .cleanupStaleRiders(batchSize)
      .then((res) => {
        if (res.removed > 0) {
          logger.debug(
            { cleanup_removed: res.removed, cleanup_scanned: res.scanned },
            'Cleaned up stale rider locations',
          );
        }
      })
      .catch((err: unknown) => {
        const now = Date.now();
        if (now - lastErrorLogAt >= 60_000) {
          lastErrorLogAt = now;
          logger.warn(
            { errName: err instanceof Error ? err.name : 'Error' },
            'Rider location cleanup skipped due to Redis unavailability',
          );
        }
      })
      .finally(() => {
        isRunning = false;
      });
  }, intervalMs);

  timer.unref();

  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
