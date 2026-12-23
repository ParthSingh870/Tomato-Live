import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { env } from './config/env.js';
import { createLogger } from './config/logger.js';
import { DispatchWorkerInfrastructure } from './modules/dispatch/dispatch.lifecycle.js';

export async function runWorkerProcess(): Promise<void> {
  const workerLogger = createLogger({
    level: env.LOG_LEVEL,
    service: 'tomato-live-worker',
  });

  const infrastructure = new DispatchWorkerInfrastructure({ logger: workerLogger });
  let keepAliveTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  const clearKeepAlive = () => {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  };

  const shutdown = (signal: string): Promise<void> => {
    if (shuttingDown && shutdownPromise) {
      return shutdownPromise;
    }
    shuttingDown = true;
    clearKeepAlive();
    workerLogger.info({ signal }, 'Worker shutdown signal received');

    const emergencyTimer = setTimeout(() => {
      workerLogger.error({ signal }, 'Worker graceful shutdown timed out after 10s, forcing exit');
      process.exit(1);
    }, 10_000);
    emergencyTimer.unref();

    shutdownPromise = (async () => {
      try {
        await infrastructure.stop();
        process.exitCode = process.exitCode ?? 0;
        workerLogger.info({ signal }, 'Worker shutdown completed cleanly');
      } catch (err) {
        process.exitCode = 1;
        workerLogger.error(
          { signal, errName: err instanceof Error ? err.name : 'Error' },
          'Error during worker shutdown',
        );
      } finally {
        clearTimeout(emergencyTimer);
      }
    })();

    return shutdownPromise;
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  const isShuttingDown = () => shuttingDown;

  try {
    await infrastructure.start();
    if (!isShuttingDown()) {
      // Lightweight referenced keep-alive timer without polling until Phase 7B starts Worker/Reconciler
      keepAliveTimer = setInterval(() => undefined, 60_000);
    }
  } catch (err) {
    workerLogger.error(
      { errName: err instanceof Error ? err.name : 'Error' },
      'Failed to start dispatch worker infrastructure',
    );
    clearKeepAlive();
    await infrastructure.stop().catch(() => undefined);
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await runWorkerProcess();
}
