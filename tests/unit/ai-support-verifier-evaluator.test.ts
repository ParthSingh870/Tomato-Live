import { describe, expect, it } from 'vitest';
import {
  classifyProviderError,
  evaluateAiSupportVerification,
  evaluateProductionM7Gate,
  evaluateRecoveryVerification,
  type EvaluatedScenarioInput,
  type RecoveryEvaluationInput,
  type VerificationEvaluationInput,
} from '../../scripts/verify-ai-support-evaluator.js';
import { parseRequestedScenarios } from '../../scripts/verify-ai-support.js';

function makeScenario(
  id: string,
  overrides?: Partial<EvaluatedScenarioInput>,
): EvaluatedScenarioInput {
  return {
    id,
    executed: true,
    status_code: 200,
    source: 'llm',
    model: 'gemini-3.1-flash-lite',
    answer: `Grounded customer answer for ${id}.`,
    tools_called: [{ name: 'getOrderStatus', ms: 1 }],
    facts: {
      status: 'PLACED',
      payment_status: 'PENDING',
      refund_status: 'NONE',
      eta_minutes: null,
      delay_reason: 'NONE',
    },
    expected_facts: {
      status: 'PLACED',
      payment_status: 'PENDING',
      refund_status: 'NONE',
    },
    db_facts: {
      status: 'PLACED',
      payment_status: 'PENDING',
      refund_status: 'NONE',
    },
    support_log_found: true,
    support_log_sanitized: true,
    ...overrides,
  };
}

function makeValidInput(): VerificationEvaluationInput {
  return {
    scenarios: [
      makeScenario('AI1'),
      makeScenario('AI2'),
      makeScenario('AI3', { eta_matches_sse: true }),
      makeScenario('AI4'),
      makeScenario('AI5'),
      makeScenario('AI6'),
    ],
    budget: {
      support_questions_sent: 6,
      max_support_questions: 6,
      provider_attempts: 12,
      max_provider_attempts: 12,
      budget_exceeded: false,
      quota_exhausted: false,
      accounting_valid: true,
    },
    auth_and_admin_checks: {
      unauthenticated_status: 401,
      other_customer_status: 403,
      rider_forbidden_status: 403,
      restaurant_forbidden_status: 403,
      missing_order_status: 404,
      invalid_body_status: 400,
      customer_admin_delays_status: 403,
      admin_delays_status: 200,
      provider_attempts_during_auth_checks: 0,
    },
    controlled_fallback_check: {
      status_code: 200,
      source: 'fallback',
      model: null,
      answer_non_empty: true,
      facts_match_db: true,
    },
    db_invariants_passed: true,
    cleanup_errors: [],
    unexpected_child_exits: [],
  };
}

function makeValidRecoveryInput(): RecoveryEvaluationInput {
  return {
    requested_scenarios: ['AI4', 'AI5', 'AI6'],
    scenarios: [makeScenario('AI4'), makeScenario('AI5'), makeScenario('AI6')],
    budget: {
      support_questions_sent: 3,
      max_support_questions: 3,
      provider_attempts: 7,
      max_provider_attempts: 9,
      budget_exceeded: false,
      quota_exhausted: false,
      accounting_valid: true,
    },
    db_invariants_passed: true,
    cleanup_errors: [],
    unexpected_child_exits: [],
  };
}

describe('Phase 9C.1 & 9C.2 pure verification evaluator, classifier & negative controls', () => {
  it('passes when all 6 scenarios, auth checks, fallback, invariants, and cleanup succeed', () => {
    const res = evaluateAiSupportVerification(makeValidInput());
    expect(res.status).toBe('PASSED');
    expect(res.passed_scenarios).toBe(6);
    expect(res.reasons).toEqual([]);
  });

  it('classifies timeout, 429 rate-limit, quota exhaustion, and 500 errors accurately', () => {
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    expect(classifyProviderError(abortErr).category).toBe('PROVIDER_TIMEOUT');

    const err429 = Object.assign(new Error('Too many requests'), { status: 429 });
    expect(classifyProviderError(err429).category).toBe('PROVIDER_RATE_LIMITED');
    expect(classifyProviderError(err429).http_status).toBe(429);

    const quotaErr = Object.assign(new Error('You exceeded your current quota'), { status: 429 });
    expect(classifyProviderError(quotaErr).category).toBe('PROVIDER_QUOTA_EXHAUSTED');

    const err500 = Object.assign(new Error('Internal server error'), { status: 500 });
    expect(classifyProviderError(err500).category).toBe('PROVIDER_UNAVAILABLE');
    expect(classifyProviderError(err500).http_status).toBe(500);
  });

  it('rejects missing facts, missing payment/refund status, invalid status, null body, missing SupportLog, empty answer', () => {
    const missingFacts = makeValidInput();
    missingFacts.scenarios[0] = makeScenario('AI1', { facts: null });
    expect(evaluateAiSupportVerification(missingFacts).status).toBe('FAILED');

    const missingPayment = makeValidInput();
    missingPayment.scenarios[0] = makeScenario('AI1', {
      facts: { status: 'PLACED', refund_status: 'NONE', delay_reason: 'NONE', eta_minutes: null },
    });
    expect(evaluateAiSupportVerification(missingPayment).status).toBe('FAILED');

    const missingRefund = makeValidInput();
    missingRefund.scenarios[0] = makeScenario('AI1', {
      facts: {
        status: 'PLACED',
        payment_status: 'PENDING',
        delay_reason: 'NONE',
        eta_minutes: null,
      },
    });
    expect(evaluateAiSupportVerification(missingRefund).status).toBe('FAILED');

    const invalidStatus = makeValidInput();
    invalidStatus.scenarios[0] = makeScenario('AI1', {
      facts: {
        status: 'BOGUS',
        payment_status: 'PENDING',
        refund_status: 'NONE',
        delay_reason: 'NONE',
        eta_minutes: null,
      },
    });
    expect(evaluateAiSupportVerification(invalidStatus).status).toBe('FAILED');

    const nullBody = makeValidInput();
    nullBody.scenarios[1] = makeScenario('AI2', {
      facts: undefined,
      answer: '',
      source: 'unknown',
      model: null,
    });
    expect(evaluateAiSupportVerification(nullBody).status).toBe('FAILED');

    const missingLog = makeValidInput();
    missingLog.scenarios[2] = makeScenario('AI3', { support_log_found: false });
    expect(evaluateAiSupportVerification(missingLog).status).toBe('FAILED');

    const emptyAnswer = makeValidInput();
    emptyAnswer.scenarios[2] = makeScenario('AI3', { answer: '   ' });
    expect(evaluateAiSupportVerification(emptyAnswer).status).toBe('FAILED');
  });

  it('rejects missing/inconsistent provider accounting, 5 passed + 1 failed, unexpected fallback, wrong payment state', () => {
    const badAcct = makeValidInput();
    badAcct.budget.accounting_valid = false;
    expect(evaluateAiSupportVerification(badAcct).status).toBe('FAILED');

    const fivePassOneFail = makeValidInput();
    fivePassOneFail.scenarios[5] = makeScenario('AI6', { status_code: 500 });
    const res = evaluateAiSupportVerification(fivePassOneFail);
    expect(res.status).toBe('FAILED');
    expect(res.passed_scenarios).toBe(5);

    const unexpFallback = makeValidInput();
    unexpFallback.scenarios[1] = makeScenario('AI2', { source: 'fallback', model: null });
    expect(evaluateAiSupportVerification(unexpFallback).status).toBe('FAILED');

    const wrongPay = makeValidInput();
    wrongPay.scenarios[0] = makeScenario('AI1', {
      facts: {
        status: 'PLACED',
        payment_status: 'SUCCEEDED',
        refund_status: 'NONE',
        eta_minutes: null,
        delay_reason: 'NONE',
      },
    });
    expect(evaluateAiSupportVerification(wrongPay).status).toBe('FAILED');
  });

  it('rejects auth failures, duplicate sentences, internal event names, budget exceeded, cleanup failure & child exits', () => {
    const authFail = makeValidInput();
    authFail.auth_and_admin_checks.rider_forbidden_status = 200;
    expect(evaluateAiSupportVerification(authFail).status).toBe('FAILED');

    const dupSentence = makeValidInput();
    dupSentence.scenarios[4] = makeScenario('AI5', {
      answer: 'Your order has been delivered. Your order has been delivered.',
    });
    expect(evaluateAiSupportVerification(dupSentence).status).toBe('FAILED');

    const rawEvent = makeValidInput();
    rawEvent.scenarios[3] = makeScenario('AI4', {
      answer: 'Order progress: ORDER_CREATED -> OFFER_CREATED.',
    });
    expect(evaluateAiSupportVerification(rawEvent).status).toBe('FAILED');

    const budgetErr = makeValidInput();
    budgetErr.budget.provider_attempts = 13;
    budgetErr.budget.budget_exceeded = true;
    expect(evaluateAiSupportVerification(budgetErr).status).toBe('FAILED');

    const cleanupErr = makeValidInput();
    cleanupErr.cleanup_errors = ['removeRedisKeys: connection closed'];
    expect(evaluateAiSupportVerification(cleanupErr).status).toBe('FAILED');

    const childExit = makeValidInput();
    childExit.unexpected_child_exits = ['worker exited unexpectedly (code=1, signal=null)'];
    expect(evaluateAiSupportVerification(childExit).status).toBe('FAILED');
  });

  it('supports targeted recovery mode selection, strict recovery evaluator, and rejects budget/cleanup/unexpected scenarios', () => {
    expect(parseRequestedScenarios(['--scenarios', 'AI4,AI5,AI6'])).toEqual({
      mode: 'recovery',
      requested: ['AI4', 'AI5', 'AI6'],
    });
    expect(parseRequestedScenarios(['--scenarios=ai4,ai6'])).toEqual({
      mode: 'recovery',
      requested: ['AI4', 'AI6'],
    });
    expect(parseRequestedScenarios([])).toEqual({
      mode: 'full',
      requested: ['AI1', 'AI2', 'AI3', 'AI4', 'AI5', 'AI6'],
    });

    expect(evaluateRecoveryVerification(makeValidRecoveryInput()).status).toBe('PASSED');

    const recBudget = makeValidRecoveryInput();
    recBudget.budget.provider_attempts = 10;
    expect(evaluateRecoveryVerification(recBudget).status).toBe('FAILED');

    const recCleanup = makeValidRecoveryInput();
    recCleanup.cleanup_errors = ['dbEnd failed'];
    expect(evaluateRecoveryVerification(recCleanup).status).toBe('FAILED');

    const recUnexpected = makeValidRecoveryInput();
    recUnexpected.scenarios.push(makeScenario('AI1'));
    expect(evaluateRecoveryVerification(recUnexpected).status).toBe('FAILED');
  });

  it('enforces strict Phase 10D.4 M7 gate: passes valid LLM evidence and fails fallback, missing tools, missing model, wrong delay, or cleanup errors', () => {
    const validLive = makeScenario('where_is_my_order', {
      facts: {
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        refund_status: 'NONE',
        eta_minutes: 4,
        delay_reason: 'NONE',
      },
      expected_facts: {
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        refund_status: 'NONE',
        delay_reason: 'NONE',
      },
      db_facts: { status: 'PICKED_UP', payment_status: 'SUCCEEDED', refund_status: 'NONE' },
    });
    const validStale = makeScenario('why_is_my_order_late', {
      tools_called: [
        { name: 'getOrderStatus', ms: 0 },
        { name: 'getDelayReason', ms: 1 },
      ],
      facts: {
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        refund_status: 'NONE',
        eta_minutes: 4,
        delay_reason: 'RIDER_GPS_STALE',
      },
      expected_facts: {
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        refund_status: 'NONE',
        delay_reason: 'RIDER_GPS_STALE',
      },
      db_facts: { status: 'PICKED_UP', payment_status: 'SUCCEEDED', refund_status: 'NONE' },
    });

    expect(
      evaluateProductionM7Gate({
        where_is_my_order: validLive,
        why_is_my_order_late: validStale,
        db_invariants_passed: true,
        cleanup_errors: [],
      }).status,
    ).toBe('PASSED');

    // Fallback must FAIL
    expect(
      evaluateProductionM7Gate({
        where_is_my_order: { ...validLive, source: 'fallback', model: null, tools_called: [] },
        why_is_my_order_late: validStale,
        db_invariants_passed: true,
        cleanup_errors: [],
      }).status,
    ).toBe('FAILED');

    // Missing tools must FAIL even if source=llm
    expect(
      evaluateProductionM7Gate({
        where_is_my_order: { ...validLive, tools_called: [] },
        why_is_my_order_late: validStale,
        db_invariants_passed: true,
        cleanup_errors: [],
      }).status,
    ).toBe('FAILED');

    // Missing model must FAIL
    expect(
      evaluateProductionM7Gate({
        where_is_my_order: validLive,
        why_is_my_order_late: { ...validStale, model: null },
        db_invariants_passed: true,
        cleanup_errors: [],
      }).status,
    ).toBe('FAILED');

    // Wrong delay classification must FAIL
    expect(
      evaluateProductionM7Gate({
        where_is_my_order: validLive,
        why_is_my_order_late: {
          ...validStale,
          facts: { ...validStale.facts, delay_reason: 'NONE' },
        },
        db_invariants_passed: true,
        cleanup_errors: [],
      }).status,
    ).toBe('FAILED');

    // Cleanup failure or DB invariant failure must FAIL
    expect(
      evaluateProductionM7Gate({
        where_is_my_order: validLive,
        why_is_my_order_late: validStale,
        db_invariants_passed: false,
        cleanup_errors: ['non_terminal_orders=1'],
      }).status,
    ).toBe('FAILED');
  });
});
