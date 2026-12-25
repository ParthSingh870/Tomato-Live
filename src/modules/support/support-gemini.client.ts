import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  FunctionCallingConfigMode,
  FunctionResponse,
  GoogleGenAI,
  Type,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Schema,
} from '@google/genai';
import {
  getSupportToolDeclarations,
  SupportRequestFactsContext,
  SupportToolError,
} from './support-tools.js';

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
const MAX_GENERATION_REQUESTS = 3;

const SYSTEM_INSTRUCTION =
  'You are Tomato Live customer support. You MUST call the provided read-only tools first to gather authoritative facts. ' +
  'On your final turn, output ONLY valid JSON matching the requested schema. ' +
  'Every factual section must correspond to a tool you executed. ' +
  'Never invent statuses, payment success, refund completion/timelines, ETAs, traffic/weather causes, rider names, phone numbers, GPS coordinates, or discounts.';

const FINAL_PLAN_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: [
        'ORDER_STATUS',
        'DELAY_INQUIRY',
        'PAYMENT_REFUND',
        'TRACKING_LOCATION',
        'ETA_INQUIRY',
        'CANCELLATION',
      ],
    },
    language: {
      type: Type.STRING,
      enum: ['en', 'hi', 'hinglish'],
    },
    factual_sections: {
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
        enum: ['STATUS', 'PAYMENT', 'REFUND', 'RIDER', 'ETA', 'DELAY', 'TIMELINE'],
      },
    },
    explanation_category: {
      type: Type.STRING,
      enum: [
        'NORMAL_PROGRESS',
        'AWAITING_PAYMENT',
        'PREP_OR_ACCEPTANCE_DELAY',
        'DISPATCH_DELAY',
        'RIDER_DELAY',
        'IN_TRANSIT',
        'COMPLETED',
        'CANCELLED',
        'UNAVAILABLE_INFO',
      ],
    },
    summary_note: {
      type: Type.STRING,
    },
  },
  required: ['intent', 'language', 'factual_sections', 'explanation_category', 'summary_note'],
};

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

function classifyVerifyError(err: unknown): {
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
              ...(verifyStatsFile ? { retryOptions: { attempts: 1 } } : {}),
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
        const classified = classifyVerifyError(err);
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
    const contents: Content[] = [{ role: 'user', parts: [{ text: input.question }] }];

    // Turn 1: mandatory tool calling
    checkAborted(input.abortSignal);
    let requestCount = 1;
    const res1 = await generate({
      model: input.model,
      contents: [...contents],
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
    const modelContent1 = res1.candidates?.[0]?.content;
    if (calls1.length === 0) {
      throw new Error('NO_TOOL_CALL_ON_FIRST_TURN');
    }
    if (calls1.length > MAX_TOOL_CALLS_PER_TURN) {
      throw new SupportToolError(
        'EXCESSIVE_TOOL_CALLS',
        `Model requested ${String(calls1.length)} tools in one turn (max ${String(MAX_TOOL_CALLS_PER_TURN)})`,
      );
    }
    if (!modelContent1) {
      throw new Error('INVALID_MODEL_RESPONSE');
    }

    const responseParts1 = [];
    for (const call of calls1) {
      checkAborted(input.abortSignal);
      const toolOutput = await input.factsContext.executeTool(call.name ?? '', call.args);
      responseParts1.push({
        functionResponse: Object.assign(new FunctionResponse(), {
          ...(call.id ? { id: call.id } : {}),
          name: call.name ?? '',
          response: { result: toolOutput },
        }),
      });
    }
    contents.push(modelContent1);
    contents.push({ role: 'user', parts: responseParts1 });

    // Turn 2: structured final answer (2 requests total) OR one optional extra tool round
    checkAborted(input.abortSignal);
    requestCount += 1;
    const res2 = await generate({
      model: input.model,
      contents: [...contents],
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools,
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } },
        responseMimeType: 'application/json',
        responseSchema: FINAL_PLAN_RESPONSE_SCHEMA,
        temperature: 0,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      },
    });
    checkAborted(input.abortSignal);

    const calls2 = res2.functionCalls ?? [];
    if (calls2.length === 0) {
      const rawPlanJson = (res2.text ?? '').trim();
      if (!rawPlanJson) {
        throw new Error('EMPTY_RESPONSE');
      }
      return {
        rawPlanJson,
        model: res2.modelVersion ?? input.model,
      };
    }

    // Optional Turn 2 tool execution -> Turn 3 final structured answer (max 3 requests)
    if (calls2.length > MAX_TOOL_CALLS_PER_TURN) {
      throw new SupportToolError(
        'EXCESSIVE_TOOL_CALLS',
        `Model requested ${String(calls2.length)} tools in turn 2 (max ${String(MAX_TOOL_CALLS_PER_TURN)})`,
      );
    }
    const modelContent2 = res2.candidates?.[0]?.content;
    if (!modelContent2) {
      throw new Error('INVALID_MODEL_RESPONSE');
    }

    const responseParts2 = [];
    for (const call of calls2) {
      checkAborted(input.abortSignal);
      const toolOutput = await input.factsContext.executeTool(call.name ?? '', call.args);
      responseParts2.push({
        functionResponse: Object.assign(new FunctionResponse(), {
          ...(call.id ? { id: call.id } : {}),
          name: call.name ?? '',
          response: { result: toolOutput },
        }),
      });
    }
    contents.push(modelContent2);
    contents.push({ role: 'user', parts: responseParts2 });

    if (requestCount >= MAX_GENERATION_REQUESTS) {
      throw new Error('MAX_GENERATION_REQUESTS_EXCEEDED');
    }
    checkAborted(input.abortSignal);
    const finalRes = await generate({
      model: input.model,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools,
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } },
        responseMimeType: 'application/json',
        responseSchema: FINAL_PLAN_RESPONSE_SCHEMA,
        temperature: 0,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      },
    });
    checkAborted(input.abortSignal);

    const rawPlanJson = (finalRes.text ?? '').trim();
    if (!rawPlanJson) {
      throw new Error('EMPTY_RESPONSE');
    }

    return {
      rawPlanJson,
      model: finalRes.modelVersion ?? input.model,
    };
  }
}
