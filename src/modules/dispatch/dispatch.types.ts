import type {
  DispatchJobData,
  DispatchJobSource,
} from '../../infrastructure/queue/dispatch-job.schemas.js';

export interface DispatchPublishInput {
  orderId: string;
  source: DispatchJobSource;
}

export type DispatchPublishResult =
  | {
      accepted: true;
      queueName: string;
      jobId: string | undefined;
      deduplicationId: string;
    }
  | {
      accepted: false;
      queueName: string;
      deduplicationId: string;
      errorName: string;
      message: string;
    };

export interface DispatchJobMeta {
  jobId: string | undefined;
  attempt: number;
}

export type DispatchProcessor = (data: DispatchJobData, meta: DispatchJobMeta) => Promise<unknown>;

export interface DispatchScheduleSnapshot {
  dueOrderIds: string[];
  orphanOrderIds: string[];
  expiredOfferOrderIds: string[];
  allOrderIds: string[];
}

export type ReconcileTickOutcome = 'ok' | 'scan_failed' | 'publish_degraded' | 'skipped_overlap';

export interface ReconcileTickResult {
  outcome: ReconcileTickOutcome;
  scheduledCount: number;
  publishedCount: number;
  publicationFailureCount: number;
  skippedCount: number;
  skippedDueToOverlap: boolean;
  reconciliationLatencyMs: number;
  errorName?: string;
}
