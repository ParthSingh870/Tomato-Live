import type {
  DelayReason,
  OrderStatus,
  PaymentStatus,
  RefundStatus,
} from '../src/generated/prisma/client.js';
import type { SupportToolCallMetric } from '../src/modules/support/support.types.js';

export type ProviderErrorCategory =
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_QUOTA_EXHAUSTED'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_INVALID_REQUEST'
  | 'PROVIDER_UNKNOWN_ERROR'
  | 'CAMPAIGN_BUDGET_EXHAUSTED';

export function classifyProviderError(err: unknown): {
  category: ProviderErrorCategory;
  http_status: number | null;
} {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const status =
    err !== null &&
    typeof err === 'object' &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : null;

  if (/PROVIDER_BUDGET_EXHAUSTED|CAMPAIGN_BUDGET_EXHAUSTED/i.test(msg)) {
    return { category: 'CAMPAIGN_BUDGET_EXHAUSTED', http_status: status };
  }
  if (name === 'AbortError' || /PROVIDER_TIMEOUT|timeout|timed out|ETIMEDOUT|aborted/i.test(msg)) {
    return { category: 'PROVIDER_TIMEOUT', http_status: status };
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|rate limit|too many requests|quota/i.test(msg)) {
    if (/quota|billing|exceeded your current quota|insufficient_quota/i.test(msg)) {
      return { category: 'PROVIDER_QUOTA_EXHAUSTED', http_status: status ?? 429 };
    }
    return { category: 'PROVIDER_RATE_LIMITED', http_status: status ?? 429 };
  }
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    /INVALID_ARGUMENT|API key not valid|PERMISSION_DENIED/i.test(msg)
  ) {
    return { category: 'PROVIDER_INVALID_REQUEST', http_status: status };
  }
  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /UNAVAILABLE|INTERNAL|bad gateway|service unavailable/i.test(msg)
  ) {
    return { category: 'PROVIDER_UNAVAILABLE', http_status: status };
  }
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(msg)) {
    return { category: 'PROVIDER_NETWORK_ERROR', http_status: status };
  }
  return { category: 'PROVIDER_UNKNOWN_ERROR', http_status: status };
}

export interface RawResponseFacts {
  status?: unknown;
  payment_status?: unknown;
  refund_status?: unknown;
  eta_minutes?: unknown;
  delay_reason?: unknown;
}

export interface EvaluatedScenarioInput {
  id: string;
  executed: boolean;
  status_code: number;
  source: string;
  model: string | null;
  answer: string;
  tools_called: SupportToolCallMetric[];
  facts: RawResponseFacts | null | undefined;
  expected_facts: {
    status: OrderStatus;
    payment_status: PaymentStatus;
    refund_status: RefundStatus;
    delay_reason?: DelayReason;
  };
  db_facts?: {
    status: OrderStatus;
    payment_status: PaymentStatus;
    refund_status: RefundStatus;
  };
  eta_matches_sse?: boolean;
  support_log_found: boolean;
  support_log_sanitized: boolean;
}

export interface VerificationEvaluationInput {
  scenarios: EvaluatedScenarioInput[];
  budget: {
    support_questions_sent: number;
    max_support_questions: number;
    provider_attempts: number;
    max_provider_attempts: number;
    budget_exceeded: boolean;
    quota_exhausted: boolean;
    accounting_valid?: boolean;
  };
  auth_and_admin_checks: {
    unauthenticated_status: number;
    other_customer_status: number;
    rider_forbidden_status: number;
    restaurant_forbidden_status: number;
    missing_order_status: number;
    invalid_body_status: number;
    customer_admin_delays_status: number;
    admin_delays_status: number;
    provider_attempts_during_auth_checks: number;
  };
  controlled_fallback_check: {
    status_code: number;
    source: string;
    model: string | null;
    answer_non_empty: boolean;
    facts_match_db: boolean;
  };
  db_invariants_passed: boolean;
  cleanup_errors: string[];
  unexpected_child_exits: string[];
}

export interface RecoveryEvaluationInput {
  requested_scenarios: string[];
  scenarios: EvaluatedScenarioInput[];
  budget: {
    support_questions_sent: number;
    max_support_questions: number;
    provider_attempts: number;
    max_provider_attempts: number;
    budget_exceeded: boolean;
    quota_exhausted: boolean;
    accounting_valid?: boolean;
  };
  db_invariants_passed: boolean;
  cleanup_errors: string[];
  unexpected_child_exits: string[];
}

export interface VerificationEvaluationResult {
  status: 'PASSED' | 'PARTIAL_QUOTA' | 'FAILED';
  passed_scenarios: number;
  failed_scenarios: string[];
  not_run_scenarios: string[];
  reasons: string[];
}

const VALID_ORDER_STATUSES = new Set<string>([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);
const VALID_PAYMENT_STATUSES = new Set<string>(['PENDING', 'SUCCEEDED']);
const VALID_REFUND_STATUSES = new Set<string>(['NONE', 'REQUIRED']);

function hasDuplicateSentences(answer: string): boolean {
  const sentences = answer
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return new Set(sentences).size !== sentences.length;
}

function hasRawInternalEventName(answer: string): boolean {
  return /\b(?:ORDER|OFFER)_[A-Z_]+\b/.test(answer);
}

function validateScenario(s: EvaluatedScenarioInput): string[] {
  const sReasons: string[] = [];
  if (s.status_code !== 200) sReasons.push(`HTTP ${String(s.status_code)}`);
  if (s.source !== 'llm') sReasons.push(`source=${s.source}`);
  if (!s.model || s.model.trim().length === 0) sReasons.push('missing model');
  if (s.answer.trim().length === 0) sReasons.push('empty answer');
  if (hasDuplicateSentences(s.answer)) sReasons.push('duplicate sentence');
  if (hasRawInternalEventName(s.answer)) sReasons.push('raw internal event name');
  if (s.tools_called.length === 0) sReasons.push('no tools called');

  if (!s.facts || typeof s.facts !== 'object' || Array.isArray(s.facts)) {
    sReasons.push('missing or malformed facts');
  } else {
    if (typeof s.facts.status !== 'string' || !VALID_ORDER_STATUSES.has(s.facts.status)) {
      sReasons.push('invalid or missing facts.status');
    } else if (s.facts.status !== s.expected_facts.status) {
      sReasons.push(`status ${s.facts.status} !== ${s.expected_facts.status}`);
    }

    if (
      typeof s.facts.payment_status !== 'string' ||
      !VALID_PAYMENT_STATUSES.has(s.facts.payment_status)
    ) {
      sReasons.push('invalid or missing facts.payment_status');
    } else if (s.facts.payment_status !== s.expected_facts.payment_status) {
      sReasons.push(`payment ${s.facts.payment_status} !== ${s.expected_facts.payment_status}`);
    }

    if (
      typeof s.facts.refund_status !== 'string' ||
      !VALID_REFUND_STATUSES.has(s.facts.refund_status)
    ) {
      sReasons.push('invalid or missing facts.refund_status');
    } else if (s.facts.refund_status !== s.expected_facts.refund_status) {
      sReasons.push(`refund ${s.facts.refund_status} !== ${s.expected_facts.refund_status}`);
    }

    if (typeof s.facts.delay_reason !== 'string' || s.facts.delay_reason.length === 0) {
      sReasons.push('invalid or missing facts.delay_reason');
    } else if (
      s.expected_facts.delay_reason !== undefined &&
      s.facts.delay_reason !== s.expected_facts.delay_reason
    ) {
      sReasons.push(`delay ${s.facts.delay_reason} !== ${s.expected_facts.delay_reason}`);
    }

    if (s.facts.eta_minutes !== null && typeof s.facts.eta_minutes !== 'number') {
      sReasons.push('invalid facts.eta_minutes');
    }

    if (s.db_facts) {
      if (
        s.facts.status !== s.db_facts.status ||
        s.facts.payment_status !== s.db_facts.payment_status ||
        s.facts.refund_status !== s.db_facts.refund_status
      ) {
        sReasons.push('HTTP facts do not match PostgreSQL facts');
      }
    }
  }

  if (s.eta_matches_sse === false) sReasons.push('ETA mismatch vs SSE');
  if (!s.support_log_found) sReasons.push('missing SupportLog row');
  if (!s.support_log_sanitized) sReasons.push('SupportLog PII sanitization failed');
  return sReasons;
}

export function evaluateAiSupportVerification(
  input: VerificationEvaluationInput,
): VerificationEvaluationResult {
  const reasons: string[] = [];
  const failedScenarios: string[] = [];
  const notRunScenarios: string[] = [];
  let passedScenarios = 0;

  if (input.scenarios.length !== 6) {
    reasons.push(`Expected 6 scenarios, got ${String(input.scenarios.length)}`);
  }

  for (const s of input.scenarios) {
    if (!s.executed) {
      notRunScenarios.push(s.id);
      continue;
    }

    const sReasons = validateScenario(s);
    if (sReasons.length > 0) {
      failedScenarios.push(s.id);
      reasons.push(`${s.id}: ${sReasons.join(', ')}`);
    } else {
      passedScenarios += 1;
    }
  }

  if (input.budget.accounting_valid === false) {
    reasons.push('Provider attempt accounting is missing or inconsistent');
  }
  if (input.budget.support_questions_sent > input.budget.max_support_questions) {
    reasons.push('Support question budget exceeded');
  }
  if (
    input.budget.provider_attempts > input.budget.max_provider_attempts ||
    input.budget.budget_exceeded
  ) {
    reasons.push('Provider attempt budget exceeded');
  }

  const a = input.auth_and_admin_checks;
  if (a.unauthenticated_status !== 401)
    reasons.push(`unauthenticated=${String(a.unauthenticated_status)}`);
  if (a.other_customer_status !== 403)
    reasons.push(`other_customer=${String(a.other_customer_status)}`);
  if (a.rider_forbidden_status !== 403)
    reasons.push(`rider_forbidden=${String(a.rider_forbidden_status)}`);
  if (a.restaurant_forbidden_status !== 403) {
    reasons.push(`restaurant_forbidden=${String(a.restaurant_forbidden_status)}`);
  }
  if (a.missing_order_status !== 404)
    reasons.push(`missing_order=${String(a.missing_order_status)}`);
  if (a.invalid_body_status !== 400) reasons.push(`invalid_body=${String(a.invalid_body_status)}`);
  if (a.customer_admin_delays_status !== 403) {
    reasons.push(`customer_admin_delays=${String(a.customer_admin_delays_status)}`);
  }
  if (a.admin_delays_status !== 200) reasons.push(`admin_delays=${String(a.admin_delays_status)}`);
  if (a.provider_attempts_during_auth_checks !== 0) {
    reasons.push('Unauthorized/admin checks triggered provider calls');
  }

  const f = input.controlled_fallback_check;
  if (
    f.status_code !== 200 ||
    f.source !== 'fallback' ||
    f.model !== null ||
    !f.answer_non_empty ||
    !f.facts_match_db
  ) {
    reasons.push('Controlled fallback verification failed');
  }

  if (!input.db_invariants_passed) reasons.push('Database invariants failed');
  if (input.cleanup_errors.length > 0) {
    reasons.push(`Cleanup errors: ${input.cleanup_errors.join('; ')}`);
  }
  if (input.unexpected_child_exits.length > 0) {
    reasons.push(`Unexpected child exits: ${input.unexpected_child_exits.join('; ')}`);
  }

  let status: 'PASSED' | 'PARTIAL_QUOTA' | 'FAILED';
  if (input.budget.quota_exhausted && failedScenarios.length === 0 && reasons.length === 0) {
    status = 'PARTIAL_QUOTA';
  } else if (reasons.length === 0 && passedScenarios === 6 && notRunScenarios.length === 0) {
    status = 'PASSED';
  } else {
    status = 'FAILED';
  }

  return {
    status,
    passed_scenarios: passedScenarios,
    failed_scenarios: failedScenarios,
    not_run_scenarios: notRunScenarios,
    reasons,
  };
}

export function evaluateRecoveryVerification(
  input: RecoveryEvaluationInput,
): VerificationEvaluationResult {
  const reasons: string[] = [];
  const failedScenarios: string[] = [];
  const notRunScenarios: string[] = [];
  let passedScenarios = 0;

  if (input.requested_scenarios.length === 0) {
    reasons.push('No recovery scenarios requested');
  }

  for (const reqId of input.requested_scenarios) {
    const s = input.scenarios.find((x) => x.id === reqId);
    if (!s || !s.executed) {
      notRunScenarios.push(reqId);
      continue;
    }
    const sReasons = validateScenario(s);
    if (sReasons.length > 0) {
      failedScenarios.push(s.id);
      reasons.push(`${s.id}: ${sReasons.join(', ')}`);
    } else {
      passedScenarios += 1;
    }
  }

  for (const s of input.scenarios) {
    if (!input.requested_scenarios.includes(s.id) && s.executed) {
      reasons.push(`Unexpected scenario executed in recovery mode: ${s.id}`);
    }
  }

  if (input.budget.accounting_valid === false) {
    reasons.push('Provider attempt accounting is missing or inconsistent');
  }
  if (input.budget.support_questions_sent > input.budget.max_support_questions) {
    reasons.push('Recovery support question budget exceeded');
  }
  if (
    input.budget.provider_attempts > input.budget.max_provider_attempts ||
    input.budget.budget_exceeded
  ) {
    reasons.push('Recovery provider attempt budget exceeded');
  }
  if (!input.db_invariants_passed) reasons.push('Database invariants failed');
  if (input.cleanup_errors.length > 0) {
    reasons.push(`Cleanup errors: ${input.cleanup_errors.join('; ')}`);
  }
  if (input.unexpected_child_exits.length > 0) {
    reasons.push(`Unexpected child exits: ${input.unexpected_child_exits.join('; ')}`);
  }

  let status: 'PASSED' | 'PARTIAL_QUOTA' | 'FAILED';
  if (input.budget.quota_exhausted && failedScenarios.length === 0 && reasons.length === 0) {
    status = 'PARTIAL_QUOTA';
  } else if (
    reasons.length === 0 &&
    passedScenarios === input.requested_scenarios.length &&
    notRunScenarios.length === 0
  ) {
    status = 'PASSED';
  } else {
    status = 'FAILED';
  }

  return {
    status,
    passed_scenarios: passedScenarios,
    failed_scenarios: failedScenarios,
    not_run_scenarios: notRunScenarios,
    reasons,
  };
}

export interface ProductionM7GateInput {
  where_is_my_order: EvaluatedScenarioInput;
  why_is_my_order_late: EvaluatedScenarioInput;
  db_invariants_passed: boolean;
  cleanup_errors: string[];
}

export function evaluateProductionM7Gate(
  input: ProductionM7GateInput,
): VerificationEvaluationResult {
  const scenarios = [input.where_is_my_order, input.why_is_my_order_late];
  const reasons: string[] = [];
  const failedScenarios: string[] = [];
  let passedScenarios = 0;

  for (const s of scenarios) {
    if (!s.executed) {
      failedScenarios.push(s.id);
      reasons.push(`${s.id}: scenario did not execute`);
      continue;
    }
    const sReasons = validateScenario(s);
    if (sReasons.length > 0) {
      failedScenarios.push(s.id);
      reasons.push(`${s.id}: ${sReasons.join(', ')}`);
    } else {
      passedScenarios += 1;
    }
  }

  if (input.why_is_my_order_late.expected_facts.delay_reason !== 'RIDER_GPS_STALE') {
    reasons.push('why_is_my_order_late must require RIDER_GPS_STALE');
  }
  if (!input.db_invariants_passed) {
    reasons.push('Final DB invariants check failed');
  }
  if (input.cleanup_errors.length > 0) {
    reasons.push(`Cleanup errors: ${input.cleanup_errors.join('; ')}`);
  }

  const passed =
    reasons.length === 0 && failedScenarios.length === 0 && passedScenarios === scenarios.length;

  return {
    status: passed ? 'PASSED' : 'FAILED',
    passed_scenarios: passedScenarios,
    failed_scenarios: failedScenarios,
    not_run_scenarios: [],
    reasons,
  };
}
