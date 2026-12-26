import { performance } from 'node:perf_hooks';
import type { Logger } from 'pino';
import { env } from '../../config/env.js';
import { logger as defaultLogger } from '../../config/logger.js';
import type { DelayReason } from '../../generated/prisma/client.js';
import { getRedisClient } from '../../infrastructure/redis/redis-client.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import {
  riderLocationRepository as defaultRiderLocationRepo,
  type RiderLocationRepository,
} from '../riders/rider-location.repository.js';
import { EtaSpeedTracker, sharedEtaSpeedTracker } from '../tracking/eta.service.js';
import { buildDeterministicFallbackAnswer } from './support-fallback.js';
import {
  classifyProviderFailure,
  GeminiSupportLlmClient,
  type SupportLlmClient,
} from './support-gemini.client.js';
import {
  classifySupportIntent,
  getRequiredSectionsForIntent,
  getRequiredToolForSection,
  renderAuthoritativeSupportAnswer,
  sanitizeUserQuestion,
  validateStructuredLlmPlan,
} from './support-grounding.js';
import { SUPPORT_RATE_LIMIT_LUA, SUPPORT_RATE_LIMIT_LUA_SHA1 } from './support-rate-limit.lua.js';
import { SupportRequestFactsContext } from './support-tools.js';
import {
  buildSupportOrderFingerprint,
  supportRepository as defaultSupportRepo,
  type SupportRepository,
} from './support.repository.js';
import type {
  AdminDelayOrderItem,
  AdminDelaysResponse,
  SupportAskResponse,
  SupportToolCallMetric,
} from './support.types.js';

export interface SupportServiceOptions {
  repository?: SupportRepository;
  riderLocationRepository?: RiderLocationRepository;
  llmClient?: SupportLlmClient | null;
  speedTracker?: EtaSpeedTracker;
  logger?: Logger;
  redisKeyPrefix?: string;
  llmProvider?: 'gemini' | 'disabled';
  geminiApiKey?: string;
  geminiModel?: string;
  timeoutMs?: number;
  rateLimitMax?: number;
  rateLimitWindowSeconds?: number;
}

export class SupportService {
  private readonly repository: SupportRepository;
  private readonly riderLocationRepo: RiderLocationRepository;
  private readonly customLlmClient?: SupportLlmClient | null | undefined;
  private readonly speedTracker: EtaSpeedTracker;
  private readonly logger: Logger;
  private readonly redisKeyPrefix: string;
  private readonly llmProvider: 'gemini' | 'disabled';
  private readonly geminiApiKey?: string | undefined;
  private readonly geminiModel: string;
  private readonly timeoutMs: number;
  private readonly rateLimitMax: number;
  private readonly rateLimitWindowSeconds: number;

  constructor(options: SupportServiceOptions = {}) {
    this.repository = options.repository ?? defaultSupportRepo;
    this.riderLocationRepo = options.riderLocationRepository ?? defaultRiderLocationRepo;
    this.customLlmClient = options.llmClient;
    this.speedTracker = options.speedTracker ?? sharedEtaSpeedTracker;
    this.logger = options.logger ?? defaultLogger;
    this.redisKeyPrefix = options.redisKeyPrefix ?? env.REDIS_KEY_PREFIX;
    this.llmProvider = options.llmProvider ?? env.LLM_PROVIDER;
    this.geminiApiKey = options.geminiApiKey ?? env.GEMINI_API_KEY;
    this.geminiModel = options.geminiModel ?? env.GEMINI_MODEL;
    this.timeoutMs = options.timeoutMs ?? env.AI_SUPPORT_TIMEOUT_MS;
    this.rateLimitMax = options.rateLimitMax ?? env.AI_SUPPORT_RATE_LIMIT_MAX;
    this.rateLimitWindowSeconds =
      options.rateLimitWindowSeconds ?? env.AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS;
  }

  private resolveLlmClient(): SupportLlmClient | null {
    if (this.customLlmClient !== undefined) {
      return this.customLlmClient;
    }
    if (this.llmProvider === 'disabled' || !this.geminiApiKey) {
      return null;
    }
    return new GeminiSupportLlmClient(this.geminiApiKey);
  }

  private async checkRateLimit(userId: string): Promise<'ALLOWED' | 'REDIS_UNAVAILABLE'> {
    const key = `${this.redisKeyPrefix}:support:ratelimit:${userId.toLowerCase()}`;
    let count: number;
    let ttlSeconds: number;
    try {
      const redis = getRedisClient();
      let reply: unknown;
      try {
        reply = await redis.evalsha(
          SUPPORT_RATE_LIMIT_LUA_SHA1,
          1,
          key,
          String(this.rateLimitWindowSeconds),
        );
      } catch (shaErr) {
        const msg = shaErr instanceof Error ? shaErr.message : '';
        if (!msg.includes('NOSCRIPT')) {
          throw shaErr;
        }
        reply = await redis.eval(
          SUPPORT_RATE_LIMIT_LUA,
          1,
          key,
          String(this.rateLimitWindowSeconds),
        );
      }
      if (Array.isArray(reply)) {
        count = Number(reply[0]);
        const rawTtl = Number(reply[1]);
        ttlSeconds = Math.max(
          1,
          Math.ceil(Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : this.rateLimitWindowSeconds),
        );
      } else {
        count = Number(reply);
        ttlSeconds = Math.max(1, Math.ceil(this.rateLimitWindowSeconds));
      }
    } catch {
      // Fail closed on LLM usage if Redis is unavailable (fallback still serves grounded DB facts)
      return 'REDIS_UNAVAILABLE';
    }

    if (count > this.rateLimitMax) {
      throw new AppError({
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Support request rate limit exceeded; please try again shortly',
        headers: {
          'Retry-After': String(ttlSeconds),
        },
      });
    }
    return 'ALLOWED';
  }

  public async askSupport(input: {
    orderId: string;
    question: string;
    actor: AuthenticatedPrincipal;
    requestId: string;
  }): Promise<SupportAskResponse> {
    const tStart = performance.now();
    const orderId = input.orderId.toLowerCase();

    if (input.actor.role !== 'CUSTOMER' && input.actor.role !== 'ADMIN') {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Only the owning customer or an admin can access order support',
      });
    }

    const initialFacts = await this.repository.getOrderFacts(orderId);
    if (!initialFacts) {
      throw new AppError({
        statusCode: 404,
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    }

    if (
      input.actor.role === 'CUSTOMER' &&
      initialFacts.customerId.toLowerCase() !== input.actor.id.toLowerCase()
    ) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You are not allowed to access support for this order',
      });
    }

    const sanitizedQuestion = sanitizeUserQuestion(input.question);
    const intent = classifySupportIntent(sanitizedQuestion);

    const rateLimitStatus = await this.checkRateLimit(input.actor.id);
    const llmClient = rateLimitStatus === 'ALLOWED' ? this.resolveLlmClient() : null;

    let activeOrderFacts = initialFacts;
    const initialFingerprint = buildSupportOrderFingerprint(initialFacts);
    let factsContext = new SupportRequestFactsContext({
      order: activeOrderFacts,
      riderLocationRepo: this.riderLocationRepo,
      speedTracker: this.speedTracker,
    });

    let answer = '';
    let source: 'llm' | 'fallback' = 'fallback';
    let usedModel: string | null = null;
    let executedToolsCopy: SupportToolCallMetric[] = [];
    let modelTools: string[] = [];
    const supplementaryTools: string[] = [];
    let providerStatus: number | null = null;
    let providerLatencyMs: number | null = null;
    let failureCategory: string | null = llmClient ? null : 'LLM_DISABLED';

    if (llmClient) {
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => {
        controller.abort(new Error('PROVIDER_TIMEOUT'));
      }, this.timeoutMs);
      timeoutTimer.unref();

      let llmResult: { rawPlanJson: string; model: string } | null = null;
      const tProviderStart = performance.now();
      try {
        llmResult = await Promise.race([
          llmClient.generateAnswer({
            question: sanitizedQuestion,
            factsContext,
            timeoutMs: this.timeoutMs,
            model: this.geminiModel,
            abortSignal: controller.signal,
          }),
          new Promise<never>((_, reject) => {
            if (controller.signal.aborted) {
              reject(new Error('PROVIDER_TIMEOUT'));
              return;
            }
            controller.signal.addEventListener(
              'abort',
              () => {
                reject(new Error('PROVIDER_TIMEOUT'));
              },
              { once: true },
            );
          }),
        ]);
        providerLatencyMs = Math.max(0, Math.round(performance.now() - tProviderStart));
        providerStatus = 200;
      } catch (err) {
        providerLatencyMs = Math.max(0, Math.round(performance.now() - tProviderStart));
        if (err instanceof AppError) {
          clearTimeout(timeoutTimer);
          throw err;
        }
        const classified = classifyProviderFailure(err);
        providerStatus = classified.http_status;
        failureCategory = classified.category;
        this.logger.warn(
          {
            order_id: orderId,
            errName: err instanceof Error ? err.name : 'Error',
            provider_status: providerStatus,
            provider_latency_ms: providerLatencyMs,
            failure_category: failureCategory,
          },
          'Gemini support call failed; serving deterministic fallback',
        );
      } finally {
        clearTimeout(timeoutTimer);
        executedToolsCopy = [...factsContext.toolsCalled];
        modelTools = executedToolsCopy.map((t) => t.name);
      }

      // Always refresh authoritative order facts after provider execution (success or failure)
      const freshFacts = await this.repository.getOrderFacts(orderId);
      if (!freshFacts) {
        throw new AppError({
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found',
        });
      }
      const freshFingerprint = buildSupportOrderFingerprint(freshFacts);
      const stateChanged = freshFingerprint !== initialFingerprint;
      activeOrderFacts = freshFacts;
      const modelExecutedTools = factsContext.getExecutedToolNames();
      factsContext = new SupportRequestFactsContext({
        order: activeOrderFacts,
        riderLocationRepo: this.riderLocationRepo,
        speedTracker: this.speedTracker,
      });

      if (stateChanged) {
        failureCategory = failureCategory ?? 'FINGERPRINT_CHANGED';
      } else if (llmResult) {
        const [riderLoc, eta, delay] = await Promise.all([
          factsContext.getRiderLocationFacts(),
          factsContext.getEtaFacts(),
          factsContext.getDelayClassification(),
        ]);
        const validation = validateStructuredLlmPlan({
          rawJson: llmResult.rawPlanJson,
          executedTools: modelExecutedTools,
          order: activeOrderFacts,
          riderLocation: riderLoc,
          eta,
          delay,
          expectedIntent: intent,
        });
        if (validation.ok) {
          const requiredSections = getRequiredSectionsForIntent(intent);
          const mergedSections = [...validation.plan.factual_sections];
          for (const sec of requiredSections) {
            if (!mergedSections.includes(sec)) {
              const reqTool = getRequiredToolForSection(sec);
              if (!modelExecutedTools.has(reqTool)) {
                await factsContext.executeTool(reqTool, {});
                supplementaryTools.push(reqTool);
                const latestAdded = factsContext.toolsCalled[factsContext.toolsCalled.length - 1];
                if (latestAdded) {
                  executedToolsCopy.push(latestAdded);
                }
                modelExecutedTools.add(reqTool);
              }
              mergedSections.push(sec);
            }
          }
          const rendered = renderAuthoritativeSupportAnswer({
            plan: {
              ...validation.plan,
              factual_sections: mergedSections,
            },
            order: activeOrderFacts,
            riderLocation: riderLoc,
            eta,
            delay,
            intent,
          });
          if (rendered.trim().length > 0) {
            answer = rendered;
            source = 'llm';
            usedModel = llmResult.model;
          } else {
            failureCategory = 'EMPTY_RENDERED_ANSWER';
            this.logger.warn(
              { order_id: orderId, failure_category: failureCategory },
              'Rendered LLM support answer was empty; falling back to deterministic response',
            );
          }
        } else {
          failureCategory = 'VALIDATION_REJECTED';
          this.logger.warn(
            { order_id: orderId, reasons: validation.reasons, failure_category: failureCategory },
            'Rejected ungrounded structured LLM plan; falling back to deterministic response',
          );
        }
      }
    }

    const [riderLoc, eta, delay] = await Promise.all([
      factsContext.getRiderLocationFacts(),
      factsContext.getEtaFacts(),
      factsContext.getDelayClassification(),
    ]);

    if (source === 'fallback') {
      answer = buildDeterministicFallbackAnswer({
        order: activeOrderFacts,
        riderLocation: riderLoc,
        eta,
        delay,
        intent,
        question: sanitizedQuestion,
      });
      usedModel = null;
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - tStart));

    this.logger.info(
      {
        order_id: activeOrderFacts.orderId,
        request_id: input.requestId,
        source,
        model: usedModel,
        provider_status: providerStatus,
        provider_latency_ms: providerLatencyMs,
        latency_ms: latencyMs,
        model_tools: modelTools,
        supplementary_tools: supplementaryTools,
        failure_category: failureCategory,
      },
      'Support inquiry completed',
    );

    try {
      await this.repository.createSupportLog({
        orderId: activeOrderFacts.orderId,
        userId: input.actor.id,
        intent,
        question: sanitizedQuestion,
        answer,
        source: source === 'llm' ? 'LLM' : 'FALLBACK',
        model: usedModel,
        toolsCalled: executedToolsCopy,
        latencyMs,
      });
    } catch (err) {
      this.logger.warn(
        { order_id: activeOrderFacts.orderId, errName: err instanceof Error ? err.name : 'Error' },
        'Failed to persist SupportLog row; returning grounded support response',
      );
    }

    return {
      order_id: activeOrderFacts.orderId,
      answer,
      facts: {
        status: activeOrderFacts.status,
        payment_status: activeOrderFacts.paymentStatus,
        refund_status: activeOrderFacts.refundStatus,
        eta_minutes: eta.minutes,
        delay_reason: delay.delayReason,
      },
      tools_called: executedToolsCopy,
      source,
      model: usedModel,
      request_id: input.requestId,
    };
  }

  public async getAdminDelays(input: {
    page: number;
    pageSize: number;
  }): Promise<AdminDelaysResponse> {
    const { orders, hasMore } = await this.repository.listActiveOrdersPage({
      page: input.page,
      pageSize: input.pageSize,
    });

    const assignedRiderIds = Array.from(
      new Set(
        orders
          .map((o) => o.assignedRiderId?.toLowerCase() ?? null)
          .filter((id): id is string => id !== null),
      ),
    );
    const locMap = new Map<
      string,
      Awaited<ReturnType<RiderLocationRepository['getLatestLocation']>>
    >();
    if (assignedRiderIds.length > 0) {
      if (typeof this.riderLocationRepo.getLatestLocationsBatch === 'function') {
        try {
          const batch = await this.riderLocationRepo.getLatestLocationsBatch(assignedRiderIds);
          for (const latest of batch) {
            locMap.set(latest.riderId.toLowerCase(), latest);
          }
        } catch {
          // Handled per-order as LOCATION_UNAVAILABLE
        }
      } else {
        await Promise.all(
          assignedRiderIds.map(async (riderId) => {
            try {
              const latest = await this.riderLocationRepo.getLatestLocation(riderId);
              locMap.set(riderId, latest);
            } catch {
              // Handled per-order as LOCATION_UNAVAILABLE
            }
          }),
        );
      }
    }

    const countsByReason: Partial<Record<DelayReason, number>> = {};
    const items: AdminDelayOrderItem[] = [];

    for (const order of orders) {
      const ctx = new SupportRequestFactsContext({
        order,
        riderLocationRepo: {
          getLatestLocation: (rid: string) => {
            const cached = locMap.get(rid.toLowerCase());
            if (!cached) {
              return Promise.reject(new Error('Location unavailable'));
            }
            return Promise.resolve(cached);
          },
        } as unknown as RiderLocationRepository,
        speedTracker: this.speedTracker,
      });

      const delay = await ctx.getDelayClassification();
      countsByReason[delay.delayReason] = (countsByReason[delay.delayReason] ?? 0) + 1;
      items.push({
        order_id: order.orderId,
        status: order.status,
        delay_reason: delay.delayReason,
        confidence: delay.confidence,
        evidence: delay.evidence,
      });
    }

    return {
      page: input.page,
      page_size: input.pageSize,
      total_on_page: items.length,
      has_more: hasMore,
      counts_scope: 'page',
      counts_by_reason: countsByReason,
      orders: items,
    };
  }
}

export const supportService = new SupportService();
