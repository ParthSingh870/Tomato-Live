import type { Content, GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { GeminiSupportLlmClient } from '../../src/modules/support/support-gemini.client.js';
import {
  SupportRequestFactsContext,
  SupportToolError,
} from '../../src/modules/support/support-tools.js';
import type { SupportOrderFacts } from '../../src/modules/support/support.types.js';

function makeOrderFacts(): SupportOrderFacts {
  const now = new Date(1_700_000_000_000);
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

describe('Phase 9B.1 GeminiSupportLlmClient Protocol & Cancellation', () => {
  it('executes 2-turn tool call + structured JSON output while preserving thoughtSignature and functionCall.id', async () => {
    const capturedCalls: GenerateContentParameters[] = [];
    let turn = 0;

    const client = new GeminiSupportLlmClient('test-key', {
      generateContent: (params) => {
        capturedCalls.push(params);
        turn += 1;
        if (turn === 1) {
          return Promise.resolve(
            fakeResponse({
              functionCalls: [{ id: 'fc-1', name: 'getOrderStatus', args: {} }],
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: { id: 'fc-1', name: 'getOrderStatus', args: {} },
                        thoughtSignature: 'sig-abc-123',
                      },
                    ],
                  },
                },
              ],
            }),
          );
        }
        return Promise.resolve(
          fakeResponse({
            text: JSON.stringify({
              intent: 'ORDER_STATUS',
              language: 'en',
              factual_sections: ['STATUS', 'PAYMENT'],
              explanation_category: 'IN_TRANSIT',
              summary_note: 'Order is picked up and payment succeeded.',
            }),
            modelVersion: 'gemini-3.1-flash-lite',
          }),
        );
      },
    });

    const ctx = new SupportRequestFactsContext({ order: makeOrderFacts() });
    const res = await client.generateAnswer({
      question: 'Where is my order?',
      factsContext: ctx,
      timeoutMs: 5_000,
      model: 'gemini-3.1-flash-lite',
    });

    expect(turn).toBe(2);
    expect(ctx.toolsCalled.map((t) => t.name)).toEqual(['getOrderStatus']);
    expect(JSON.parse(res.rawPlanJson)).toMatchObject({ intent: 'ORDER_STATUS' });

    // Verify Turn 2 preserved thoughtSignature and functionResponse.id
    const turn2Contents = capturedCalls[1]?.contents as Content[];
    const modelPart = turn2Contents[1]?.parts?.[0] as { thoughtSignature?: string };
    expect(modelPart.thoughtSignature).toBe('sig-abc-123');
    const fnRespPart = turn2Contents[2]?.parts?.[0] as {
      functionResponse?: { id?: string; name?: string };
    };
    expect(fnRespPart.functionResponse?.id).toBe('fc-1');
    expect(fnRespPart.functionResponse?.name).toBe('getOrderStatus');
  });

  it('supports parallel tool calls and an optional 2nd tool round (max 3 requests)', async () => {
    let turn = 0;
    const client = new GeminiSupportLlmClient('test-key', {
      generateContent: () => {
        turn += 1;
        if (turn === 1) {
          return Promise.resolve(
            fakeResponse({
              functionCalls: [
                { id: 'fc-a', name: 'getOrderStatus', args: {} },
                { id: 'fc-b', name: 'getEstimatedArrival', args: {} },
              ],
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      { functionCall: { id: 'fc-a', name: 'getOrderStatus', args: {} } },
                      { functionCall: { id: 'fc-b', name: 'getEstimatedArrival', args: {} } },
                    ],
                  },
                },
              ],
            }),
          );
        }
        if (turn === 2) {
          return Promise.resolve(
            fakeResponse({
              functionCalls: [{ id: 'fc-c', name: 'getDelayReason', args: {} }],
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { id: 'fc-c', name: 'getDelayReason', args: {} } }],
                  },
                },
              ],
            }),
          );
        }
        return Promise.resolve(
          fakeResponse({
            text: JSON.stringify({
              intent: 'DELAY_INQUIRY',
              language: 'en',
              factual_sections: ['STATUS', 'ETA', 'DELAY'],
              explanation_category: 'NORMAL_PROGRESS',
              summary_note: 'Order is progressing normally.',
            }),
          }),
        );
      },
    });

    const ctx = new SupportRequestFactsContext({ order: makeOrderFacts() });
    await client.generateAnswer({
      question: 'Why is my order taking time?',
      factsContext: ctx,
      timeoutMs: 5_000,
      model: 'gemini-3.1-flash-lite',
    });

    expect(turn).toBe(3);
    expect(ctx.toolsCalled.map((t) => t.name)).toEqual([
      'getOrderStatus',
      'getEstimatedArrival',
      'getDelayReason',
    ]);
  });

  it('rejects direct answers without tools, unknown tools, unexpected args, excessive tools, and empty output', async () => {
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
            candidates: [
              {
                content: { role: 'model', parts: [{ functionCall: { name: 'runSql', args: {} } }] },
              },
            ],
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
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { functionCall: { name: 'getOrderStatus', args: { order_id: 'other' } } },
                  ],
                },
              },
            ],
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
            candidates: [{ content: { role: 'model', parts: [] } }],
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

    let emptyTurn = 0;
    const emptyFinalClient = new GeminiSupportLlmClient('test-key', {
      generateContent: () => {
        emptyTurn += 1;
        if (emptyTurn === 1) {
          return Promise.resolve(
            fakeResponse({
              functionCalls: [{ name: 'getOrderStatus', args: {} }],
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { name: 'getOrderStatus', args: {} } }],
                  },
                },
              ],
            }),
          );
        }
        return Promise.resolve(fakeResponse({ text: '   ' }));
      },
    });
    await expect(
      emptyFinalClient.generateAnswer({
        question: 'Status?',
        factsContext: new SupportRequestFactsContext({ order: makeOrderFacts() }),
        timeoutMs: 5_000,
        model: 'gemini-3.1-flash-lite',
      }),
    ).rejects.toThrow('EMPTY_RESPONSE');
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
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ functionCall: { name: 'getOrderStatus', args: {} } }],
                },
              },
            ],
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
});
