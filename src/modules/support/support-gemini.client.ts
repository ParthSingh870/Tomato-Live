import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from '@google/genai';
import {
  classifySupportIntent,
  detectQuestionLanguage,
  type LlmStructuredPlan,
} from './support-grounding.js';
import {
  getSupportToolDeclarations,
  SupportRequestFactsContext,
  SupportToolError,
  validateToolArgs,
} from './support-tools.js';
import type {
  SupportDelayClassification,
  SupportFactualSection,
  SupportOrderFacts,
  SupportToolName,
} from './support.types.js';

export type GenerateContentFn = (
  params: GenerateContentParameters,
) => Promise<GenerateContentResponse>;

export interface SupportLlmCallInput {
  question: string;
  factsContext: SupportRequestFactsContext;
  timeoutMs: number;
  model: string;
  abortSignal?: AbortSignal;
}

export interface SupportLlmCallResult {
  rawPlanJson: string;
  model: string;
}

export interface SupportLlmClient {
  generateAnswer(input: SupportLlmCallInput): Promise<SupportLlmCallResult>;
}

const MAX_TOOL_CALLS_PER_TURN = 5;

const SYSTEM_INSTRUCTION =
  'You are Tomato Live customer support. Select and call the read-only tools needed to gather authoritative facts for the customer question. ' +
  'Never invent statuses, payment success, refund completion/timelines, ETAs, traffic/weather causes, rider names, phone numbers, GPS coordinates, or discounts.';

const TOOL_TO_SECTIONS: Record<SupportToolName, SupportFactualSection[]> = {
  getOrderStatus: ['STATUS', 'PAYMENT', 'REFUND'],
  getRiderLocation: ['RIDER'],
  getEstimatedArrival: ['ETA'],
  getOrderTimeline: ['TIMELINE'],
  getDelayReason: ['DELAY'],
};

function deriveExplanationCategory(
  order: SupportOrderFacts,
  delay: SupportDelayClassification,
): LlmStructuredPlan['explanation_category'] {
  if (order.status === 'CANCELLED') return 'CANCELLED';
  if (order.status === 'DELIVERED') return 'COMPLETED';
  if (order.paymentStatus === 'PENDING') return 'AWAITING_PAYMENT';
  if (delay.delayReason !== 'NONE') {
    if (order.status === 'PLACED' || order.status === 'ACCEPTED') {
      return 'PREP_OR_ACCEPTANCE_DELAY';
    }
    if (order.status === 'READY') return 'DISPATCH_DELAY';
    return 'RIDER_DELAY';
  }
  if (order.status === 'PICKED_UP') return 'IN_TRANSIT';
  return 'NORMAL_PROGRESS';
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('PROVIDER_TIMEOUT');
  }
}

type VerifyErrorCategory =
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_QUOTA_EXHAUSTED'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_INVALID_REQUEST'
  | 'PROVIDER_UNKNOWN_ERROR'
  | 'CAMPAIGN_BUDGET_EXHAUSTED';

export function classifyProviderFailure(err: unknown): {
  category: VerifyErrorCategory;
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

interface VerifyAttemptEvent {
  attempt: number;
  turn: number;
  latency_ms: number;
  status: 'ok' | 'error';
  error_category: VerifyErrorCategory | null;
  http_status: number | null;
  prompt_tokens: number | null;
  candidates_tokens: number | null;
  total_tokens: number | null;
}

interface VerifyStatsFile {
  attempts: number;
  max_attempts: number;
  budget_exceeded: boolean;
  events: VerifyAttemptEvent[];
}

function recordVerifyBudgetBeforeCall(statsPath: string, maxAttempts: number): number {
  let current: VerifyStatsFile = {
    attempts: 0,
    max_attempts: maxAttempts,
    budget_exceeded: false,
    events: [],
  };
  if (existsSync(statsPath)) {
    current = JSON.parse(readFileSync(statsPath, 'utf8')) as VerifyStatsFile;
  }
  if (current.attempts >= maxAttempts) {
    current.budget_exceeded = true;
    writeFileSync(statsPath, JSON.stringify(current, null, 2), 'utf8');
    throw new Error('PROVIDER_BUDGET_EXHAUSTED');
  }
  current.attempts += 1;
  current.max_attempts = maxAttempts;
  writeFileSync(statsPath, JSON.stringify(current, null, 2), 'utf8');
  return current.attempts;
}

function appendVerifyAttemptEvent(statsPath: string, event: VerifyAttemptEvent): void {
  const current = JSON.parse(readFileSync(statsPath, 'utf8')) as VerifyStatsFile;
  current.events.push(event);
  writeFileSync(statsPath, JSON.stringify(current, null, 2), 'utf8');
}

export class GeminiSupportLlmClient implements SupportLlmClient {
  private readonly apiKey: string;
  private readonly customGenerateContent?: GenerateContentFn | undefined;

  constructor(apiKey: string, options?: { generateContent?: GenerateContentFn }) {
    this.apiKey = apiKey;
    this.customGenerateContent = options?.generateContent;
  }

  private getGenerateFn(timeoutMs: number): GenerateContentFn {
    const verifyStatsFile = process.env['AI_SUPPORT_VERIFY_STATS_FILE'];
    const verifyMaxAttempts = Number(process.env['AI_SUPPORT_VERIFY_MAX_ATTEMPTS'] ?? '12');

    const baseGenerate: GenerateContentFn = this.customGenerateContent
      ? this.customGenerateContent
      : (params) => {
          const ai = new GoogleGenAI({
            apiKey: this.apiKey,
            httpOptions: {
              timeout: timeoutMs,
              retryOptions: { attempts: 1 },
            },
          });
          return ai.models.generateContent(params);
        };

    if (!verifyStatsFile) {
      return baseGenerate;
    }

    let turnCounter = 0;
    return async (params) => {
      turnCounter += 1;
      const turn = turnCounter;
      const attempt = recordVerifyBudgetBeforeCall(verifyStatsFile, verifyMaxAttempts);
      const t0 = performance.now();
      try {
        const res = await baseGenerate(params);
        const latencyMs = Math.round(performance.now() - t0);
        const usage = res.usageMetadata;
        appendVerifyAttemptEvent(verifyStatsFile, {
          attempt,
          turn,
          latency_ms: latencyMs,
          status: 'ok',
          error_category: null,
          http_status: null,
          prompt_tokens: usage?.promptTokenCount ?? null,
          candidates_tokens: usage?.candidatesTokenCount ?? null,
          total_tokens: usage?.totalTokenCount ?? null,
        });
        return res;
      } catch (err) {
        const latencyMs = Math.round(performance.now() - t0);
        const classified = classifyProviderFailure(err);
        appendVerifyAttemptEvent(verifyStatsFile, {
          attempt,
          turn,
          latency_ms: latencyMs,
          status: 'error',
          error_category: classified.category,
          http_status: classified.http_status,
          prompt_tokens: null,
          candidates_tokens: null,
          total_tokens: null,
        });
        throw err;
      }
    };
  }

  public async generateAnswer(input: SupportLlmCallInput): Promise<SupportLlmCallResult> {
    checkAborted(input.abortSignal);
    const generate = this.getGenerateFn(input.timeoutMs);
    const tools = [{ functionDeclarations: getSupportToolDeclarations() }];

    // Single Gemini turn: mandatory read-only tool selection (no Turn 2 / Turn 3 round-trips)
    checkAborted(input.abortSignal);
    const res1 = await generate({
      model: input.model,
      contents: [{ role: 'user', parts: [{ text: input.question }] }],
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools,
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
        temperature: 0,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      },
    });
    checkAborted(input.abortSignal);

    const calls1 = res1.functionCalls ?? [];
    if (calls1.length === 0) {
      throw new Error('NO_TOOL_CALL_ON_FIRST_TURN');
    }
    if (calls1.length > MAX_TOOL_CALLS_PER_TURN) {
      throw new SupportToolError(
        'EXCESSIVE_TOOL_CALLS',
        `Model requested ${String(calls1.length)} tools in one turn (max ${String(MAX_TOOL_CALLS_PER_TURN)})`,
      );
    }

    const seenTools = new Set<SupportToolName>();
    for (const call of calls1) {
      checkAborted(input.abortSignal);
      const validatedName = validateToolArgs(call.name ?? '', call.args);
      if (seenTools.has(validatedName)) {
        continue;
      }
      seenTools.add(validatedName);
      await input.factsContext.executeTool(validatedName, call.args);
    }

    const factualSections: SupportFactualSection[] = [];
    for (const toolName of seenTools) {
      for (const sec of TOOL_TO_SECTIONS[toolName]) {
        if (!factualSections.includes(sec)) {
          factualSections.push(sec);
        }
      }
    }

    const order = input.factsContext.getOrder();
    const delay = await input.factsContext.getDelayClassification();
    const plan = {
      intent: classifySupportIntent(input.question),
      language: detectQuestionLanguage(input.question),
      factual_sections: factualSections,
      explanation_category: deriveExplanationCategory(order, delay),
      summary_note: 'Grounded single-turn tool selection.',
    };

    return {
      rawPlanJson: JSON.stringify(plan),
      model: res1.modelVersion ?? input.model,
    };
  }
}
