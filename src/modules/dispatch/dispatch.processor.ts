import type { Logger } from 'pino';
import { logger as defaultLogger } from '../../config/logger.js';
import type { DispatchProcessor } from './dispatch.types.js';
import {
  dispatchService as defaultDispatchService,
  type DispatchService,
} from './dispatch.service.js';

export interface CreateDispatchProcessorOptions {
  dispatchService?: DispatchService;
  logger?: Logger;
}

export function createBusinessDispatchProcessor(
  options: CreateDispatchProcessorOptions = {},
): DispatchProcessor {
  const service = options.dispatchService ?? defaultDispatchService;
  const log = options.logger ?? defaultLogger;

  return async (data, meta) => {
    try {
      return await service.dispatchOrder(data.orderId, {
        jobId: meta.jobId,
        attempt: meta.attempt,
      });
    } catch (err) {
      log.error(
        {
          order_id: data.orderId,
          job_id: meta.jobId,
          attempt: meta.attempt,
          errName: err instanceof Error ? err.name : 'Error',
        },
        'Unexpected error in dispatch job processor',
      );
      throw err;
    }
  };
}
