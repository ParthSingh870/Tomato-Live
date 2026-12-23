import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { env } from './config/env.js';
import { createLogger } from './config/logger.js';
import {
  DispatchWorkerInfrastructure,
  type DispatchWorkerInfrastructureOptions,
} from './modules/dispatch/dispatch.lifecycle.js';

export interface RunWorkerProcessOptions {
  infrastructureOptions?: DispatchWorkerInfrastructureOptions;
  emergencyShutdownTimeoutMs?: number;
  startupCleanupTimeoutMs?: number;
  registerSignals?: boolean;
  onExit?: (code: number) => void;
}

export async function runWorkerProcess(options: RunWorkerProcessOptions = {}): Promise<void> {
  const workerLogger = createLogger({
    level: env.LOG_LEVEL,
    service: 'tomato-live-worker',
  });

  const infrastructure = new DispatchWorkerInfrastructure({
    logger: workerLogger,
    enableBusinessDispatch: true,
    ...options.infrastructureOptions,
  });
  const emergencyShutdownTimeoutMs = options.emergencyShutdownTimeoutMs ?? 15_000;
  const startupCleanupTimeoutMs = options.startupCleanupTimeoutMs ?? 5_000;
  const exitFn =
    options.onExit ??
    ((code: number) => {
      process.exit(code);
    });

  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (signal: string): Promise<void> => {
    if (shuttingDown && shutdownPromise) {
      return shutdownPromise;
    }
    shuttingDown = true;
    workerLogger.info({ signal }, 'Worker shutdown signal received');

    const emergencyTimer = setTimeout(() => {
      workerLogger.error(
        { signal, timeout_ms: emergencyShutdownTimeoutMs },
        'Worker graceful shutdown timed out; forcing exit',
      );
      exitFn(1);
    }, emergencyShutdownTimeoutMs);
    emergencyTimer.unref();

    shutdownPromise = (async () => {
      try {
        const stopRes = await infrastructure.stop();
        if (!stopRes.ok) {
          process.exitCode = 1;
          workerLogger.error(
            { signal, errors: stopRes.errors },
            'Worker shutdown completed with cleanup failures',
          );
          return;
        }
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

  if (options.registerSignals !== false) {
    process.on('SIGINT', () => {
      void shutdown('SIGINT');
    });
    process.on('SIGTERM', () => {
      void shutdown('SIGTERM');
    });
  }

  // Test-only IPC graceful shutdown hook for Windows child-process verification
  if (env.NODE_ENV === 'test' && typeof process.send === 'function') {
    process.on('message', (msg: unknown) => {
      if (msg === 'TOMATO_TEST_SHUTDOWN') {
        void shutdown('IPC_SHUTDOWN').then(() => {
          process.send?.({ type: 'TOMATO_TEST_SHUTDOWN_DONE', exitCode: process.exitCode ?? 0 });
          if (process.connected) {
            process.disconnect();
          }
        });
      }
    });
  }

  try {
    await infrastructure.start();
    if (env.NODE_ENV === 'test' && typeof process.send === 'function') {
      process.send({ type: 'TOMATO_TEST_READY' });
    }
  } catch (err) {
    workerLogger.error(
      { errName: err instanceof Error ? err.name : 'Error' },
      'Failed to start dispatch worker',
    );
    const startupEmergencyTimer = setTimeout(() => {
      workerLogger.error(
        { timeout_ms: startupCleanupTimeoutMs },
        'Worker startup-failure cleanup timed out; forcing exit',
      );
      exitFn(1);
    }, startupCleanupTimeoutMs);
    startupEmergencyTimer.unref();

    try {
      await infrastructure.stop();
    } catch {
      // ignore; exitCode is already 1
    } finally {
      clearTimeout(startupEmergencyTimer);
      if (env.NODE_ENV === 'test' && process.connected) {
        process.disconnect();
      }
      process.exitCode = 1;
    }
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await runWorkerProcess();
}
