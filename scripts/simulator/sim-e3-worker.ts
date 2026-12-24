import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function main(): Promise<void> {
  const { createBusinessDispatchProcessor } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.processor.js')).href
  )) as typeof import('../../src/modules/dispatch/dispatch.processor.js');
  const { DispatchService } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.service.js')).href
  )) as typeof import('../../src/modules/dispatch/dispatch.service.js');
  const { DispatchWorkerRunner } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.worker.js')).href
  )) as typeof import('../../src/modules/dispatch/dispatch.worker.js');
  const { DispatchRepository } = (await import(
    pathToFileURL(resolve('dist/modules/dispatch/dispatch.repository.js')).href
  )) as typeof import('../../src/modules/dispatch/dispatch.repository.js');
  const { RiderLocationRepository } = (await import(
    pathToFileURL(resolve('dist/modules/riders/rider-location.repository.js')).href
  )) as typeof import('../../src/modules/riders/rider-location.repository.js');
  const { RiderSearchService } = (await import(
    pathToFileURL(resolve('dist/modules/riders/rider-search.service.js')).href
  )) as typeof import('../../src/modules/riders/rider-search.service.js');

  const prefix = process.env['SIM_E3_BULL_PREFIX'];
  if (!prefix) {
    throw new Error('SIM_E3_BULL_PREFIX is required');
  }

  const dispatchService = new DispatchService({
    repository: new DispatchRepository(),
    riderSearchService: new RiderSearchService({
      locationRepository: new RiderLocationRepository(),
    }),
  });
  const baseProcessor = createBusinessDispatchProcessor({ dispatchService });

  const worker = new DispatchWorkerRunner({
    prefix,
    concurrency: 1,
    lockDurationMs: 2_000,
    stalledIntervalMs: 500,
    maxStalledCount: 2,
    processor: async (data, meta) => {
      const result = await baseProcessor(data, meta);
      // Pause after real PostgreSQL commit and BEFORE BullMQ acknowledges job completion
      if (typeof process.send === 'function') {
        process.send({ type: 'E3_COMMITTED_BEFORE_ACK', orderId: data.orderId, jobId: meta.jobId });
        await new Promise<void>(() => {
          // Intentionally block until parent terminates this child with SIGKILL
        });
      }
      return result;
    },
  });

  await worker.start();
  if (typeof process.send === 'function') {
    process.send({ type: 'E3_WORKER_READY' });
  }
}

await main();
