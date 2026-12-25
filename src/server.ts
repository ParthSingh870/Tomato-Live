import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { closePrismaClient } from './infrastructure/database/prisma.js';
import { closeRedisClient } from './infrastructure/redis/redis-client.js';
import { closeSharedDispatchPublisher } from './modules/dispatch/dispatch.publisher.js';
import { startRiderLocationCleanupLifecycle } from './modules/riders/rider-cleanup.lifecycle.js';
import { trackingService } from './modules/tracking/tracking.service.js';

export interface GracefulShutdownOptions {
  closeServer: () => Promise<void>;
  closeDatabase: () => Promise<void>;
  closeRedis: () => Promise<void>;
  onComplete?: (exitCode: number) => void;
  timeoutMs?: number;
}

export function createShutdownHandler(options: GracefulShutdownOptions) {
  let isShuttingDown = false;
  let activePromise: Promise<void> | null = null;

  return function handleShutdown(signal: string): Promise<void> {
    if (isShuttingDown && activePromise) {
      return activePromise;
    }
    isShuttingDown = true;

    logger.info({ signal }, 'Shutdown signal received, closing server and connections');

    const timeoutMs = options.timeoutMs ?? 10_000;
    const forceExitTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      options.onComplete?.(1);
    }, timeoutMs);
    forceExitTimer.unref();

    activePromise = (async () => {
      let exitCode = 0;
      try {
        await options.closeServer();
        await Promise.all([options.closeDatabase(), options.closeRedis()]);
        logger.info('HTTP server and infrastructure connections closed cleanly');
      } catch (err) {
        exitCode = 1;
        logger.error({ err }, 'Error during graceful shutdown');
      } finally {
        clearTimeout(forceExitTimer);
        options.onComplete?.(exitCode);
      }
    })();

    return activePromise;
  };
}

if (env.NODE_ENV !== 'test') {
  const app = createApp();
  const cleanupLifecycle = startRiderLocationCleanupLifecycle();

  const server = app.listen(env.PORT, '0.0.0.0', () => {
    logger.info(
      {
        host: '0.0.0.0',
        port: env.PORT,
        environment: env.NODE_ENV,
      },
      'Tomato Live API server listening',
    );
  });

  const shutdown = createShutdownHandler({
    closeServer: () =>
      new Promise<void>((resolve, reject) => {
        cleanupLifecycle.stop();
        void trackingService
          .shutdown()
          .catch(() => undefined)
          .finally(() => {
            server.close((err) => {
              if (err) {
                reject(err);
                return;
              }
              resolve();
            });
          });
      }),
    closeDatabase: closePrismaClient,
    closeRedis: async () => {
      await Promise.all([closeSharedDispatchPublisher(), closeRedisClient()]);
    },
    onComplete: (code) => process.exit(code),
  });

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}
