import { env } from './config/env.js';
import { createLogger } from './config/logger.js';

const workerLogger = createLogger({
  level: env.LOG_LEVEL,
  service: 'tomato-live-worker',
});

function main(): void {
  workerLogger.info(
    {
      environment: env.NODE_ENV,
    },
    'Queue infrastructure is not configured yet (Phase 1 foundation). Exiting cleanly.',
  );
  process.exit(0);
}

main();
