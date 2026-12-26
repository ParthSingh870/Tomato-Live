import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiSupportLlmClient } from '../../src/modules/support/support-gemini.client.js';
import {
  SupportRequestFactsContext,
  SupportToolError,
} from '../../src/modules/support/support-tools.js';
import type { SupportOrderFacts } from '../../src/modules/support/support.types.js';

function makeOrderFacts(): SupportOrderFacts {
  const now = new Date();
  return {
    orderId: '00000000-0000-4000-8000-000000000001',
    customerId: '00000000-0000-4000-8000-000000000002',
    status: 'PICKED_UP',
    paymentStatus: 'SUCCEEDED',
    refundStatus: 'NONE',
    version: 5,
    pickupLat: 25.61,
    pickupLng: 85.12,
    dropLat: 25.63,
    dropLng: 85.12,
    avgPrepMinutes: 15,
    createdAt: now,
    paidAt: now,
    acceptedAt: now,
    readyAt: now,
    pickedUpAt: now,
    deliveredAt: null,
    cancelledAt: null,
    dispatchRound: 0,
    nextDispatchAt: null,
    latestDispatchWait: null,
    assignedRiderId: null,
    acceptedOfferId: null,
    assignedAt: null,
    latestPendingOffer: null,
    latestExpiredOfferAt: null,
    offerSummary: { totalOffers: 1, pendingOffers: 0, expiredOffers: 0, acceptedOffers: 1 },
    timeline: [],
  };
}

function fakeResponse(partial: Partial<GenerateContentResponse>): GenerateContentResponse {
  return partial as GenerateContentResponse;
}

describe('Phase 9D.1 GeminiSupportLlmClient Single-Turn Protocol & Retries', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('executes native tool selection in exactly one Gemini request and builds grounded plan JSON', async () => {
    const capturedCalls: GenerateContentParameters[] = [];
    let calls = 0;

    const client = new GeminiSupportLlmClient('test-key', {
      generateContent: (params) => {
        capturedCalls.push(params);
        calls += 1;
        return Promise.resolve(
          fakeResponse({
            functionCalls: [
              { id: 'fc-1', name: 'getOrderStatus', args: {} },
              { id: 'fc-2', name: 'getEstimatedArrival', args: {} },
            ],
            modelVersion: 'gemini-3.1-flash-lite',
          }),
        );
      },
    });

    const ctx = new SupportRequestFactsContext({
      order: { ...makeOrderFacts(), assignedRiderId: '00000000-0000-4000-8000-000000000003' },
      riderLocationRepo: {
        getLatestLocation: () =>
          Promise.resolve({
            riderId: '00000000-0000-4000-8000-000000000003',
            lat: 25.61,
            lng: 85.12,
            lastSeenAt: new Date().toISOString(),
            online: true,
          }),
      } as never,
    });
    const res = await client.generateAnswer({
      question: 'Where is my order?',
      factsContext: ctx,
      timeoutMs: 5_000,
      model: 'gemini-3.1-flash-lite',
    });

    expect(calls).toBe(1);
    expect(capturedCalls).toHaveLength(1);
    expect(ctx.toolsCalled.map((t) => t.name)).toEqual(['getOrderStatus', 'getEstimatedArrival']);
    expect(JSON.parse(res.rawPlanJson)).toMatchObject({
      intent: 'TRACKING_LOCATION',
      language: 'en',
      factual_sections: ['STATUS', 'PAYMENT', 'REFUND', 'ETA'],
      explanation_category: 'IN_TRANSIT',
    });
  });

  it('deduplicates repeated valid tool calls while still rejecting invalid arguments on duplicates', async () => {
    const client = new GeminiSupportLlmClient('test-key', {
      generateContent: () =>
        Promise.resolve(
          fakeResponse({
            functionCalls: [
              { id: 'fc-1', name: 'getOrderStatus', args: {} },
              { id: 'fc-2', name: 'getOrderStatus', args: {} },
              { id: 'fc-3', name: 'getDelayReason', args: {} },
            ],
            modelVersion: 'gemini-3.1-flash-lite',
          }),
        ),
    });

    const ctx = new SupportRequestFactsContext({
      order: { ...makeOrderFacts(), assignedRiderId: '00000000-0000-4000-8000-000000000003' },
      riderLocationRepo: {
        getLatestLocation: () =>
          Promise.resolve({
            riderId: '00000000-0000-4000-8000-000000000003',
            lat: 25.61,
            lng: 85.12,
            lastSeenAt: new Date().toISOString(),
            online: true,
          }),
      } as never,
    });
    await client.generateAnswer({
      question: 'Why is my order late?',
      factsContext: ctx,
      timeoutMs: 5_000,
      model: 'gemini-3.1-flash-lite',
    });

    expect(ctx.toolsCalled.map((t) => t.name)).toEqual(['getOrderStatus', 'getDelayReason']);

    const badDupClient = new GeminiSupportLlmClient('test-key', {
      generateContent: () =>
        Promise.resolve(
          fakeResponse({
            functionCalls: [
              { id: 'fc-1', name: 'getOrderStatus', args: {} },
              { id: 'fc-2', name: 'getOrderStatus', args: { order_id: 'forged' } },
            ],
          }),
        ),
    });

    await expect(
      badDupClient.generateAnswer({
        question: 'Why is my order late?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 5_000,
        model: 'gemini-3.1-flash-lite',
      }),
    ).rejects.toThrow(SupportToolError);
  });

  it('rejects direct answers without tools, unknown tools, unexpected args, and excessive tool calls', async () => {
    const noToolClient = new GeminiSupportLlmClient('test-key', {
      generateContent: () =>
        Promise.resolve(fakeResponse({ text: 'Delivered!', functionCalls: [] })),
    });
    await expect(
      noToolClient.generateAnswer({
        question: 'Status?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 5_000,
        model: 'gemini-3.1-flash-lite',
      }),
    ).rejects.toThrow('NO_TOOL_CALL_ON_FIRST_TURN');

    const unknownToolClient = new GeminiSupportLlmClient('test-key', {
      generateContent: () =>
        Promise.resolve(
          fakeResponse({
            functionCalls: [{ name: 'runSql', args: {} }],
          }),
        ),
    });
    await expect(
      unknownToolClient.generateAnswer({
        question: 'Status?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 5_000,
        model: 'gemini-3.1-flash-lite',
      }),
    ).rejects.toThrow(SupportToolError);

    const badArgsClient = new GeminiSupportLlmClient('test-key', {
      generateContent: () =>
        Promise.resolve(
          fakeResponse({
            functionCalls: [{ name: 'getOrderStatus', args: { order_id: 'other' } }],
          }),
        ),
    });
    await expect(
      badArgsClient.generateAnswer({
        question: 'Status?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 5_000,
        model: 'gemini-3.1-flash-lite',
      }),
    ).rejects.toThrow(SupportToolError);

    const excessiveClient = new GeminiSupportLlmClient('test-key', {
      generateContent: () =>
        Promise.resolve(
          fakeResponse({
            functionCalls: Array.from({ length: 6 }, () => ({ name: 'getOrderStatus', args: {} })),
          }),
        ),
    });
    await expect(
      excessiveClient.generateAnswer({
        question: 'Status?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 5_000,
        model: 'gemini-3.1-flash-lite',
      }),
    ).rejects.toThrow('max 5');
  });

  it('passes AbortSignal and stops immediately without extra requests when cancelled', async () => {
    const controller = new AbortController();
    let calls = 0;
    let sawSignal = false;

    const client = new GeminiSupportLlmClient('test-key', {
      generateContent: (params) => {
        calls += 1;
        sawSignal = Boolean(params.config?.abortSignal);
        controller.abort(new Error('PROVIDER_TIMEOUT'));
        return Promise.resolve(
          fakeResponse({
            functionCalls: [{ name: 'getOrderStatus', args: {} }],
          }),
        );
      },
    });

    await expect(
      client.generateAnswer({
        question: 'Where is my order?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 100,
        model: 'gemini-3.1-flash-lite',
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow('PROVIDER_TIMEOUT');

    expect(sawSignal).toBe(true);
    expect(calls).toBe(1);
  });

  it('disables hidden SDK retries on HTTP 429 and 503 (attempts: 1)', async () => {
    for (const status of [429, 503]) {
      let fetchCalls = 0;
      vi.stubGlobal('fetch', () => {
        fetchCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: status, message: 'Provider error' } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      });

      const client = new GeminiSupportLlmClient('test-key');
      await expect(
        client.generateAnswer({
          question: 'Where is my order?',
          factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
          timeoutMs: 5_000,
          model: 'gemini-3.1-flash-lite',
        }),
      ).rejects.toThrow();

      expect(fetchCalls).toBe(1);
    }
  });
});
