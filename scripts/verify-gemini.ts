import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  FunctionResponse,
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
} from '@google/genai';

const MAX_GENERATION_REQUESTS = 8;
const REQUEST_TIMEOUT_MS = 20_000;

export type GeminiErrorCode =
  | 'MISSING_API_KEY'
  | 'INVALID_API_KEY'
  | 'MODEL_UNAVAILABLE'
  | 'QUOTA_EXHAUSTED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_5XX'
  | 'INVALID_FUNCTION_CALL'
  | 'MISSING_FUNCTION_RESULT'
  | 'EMPTY_RESPONSE'
  | 'PROVIDER_ERROR';

export interface ClassifiedGeminiError {
  code: GeminiErrorCode;
  statusCode: number | null;
  message: string;
}

export function sanitizeProviderErrorMessage(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_API_KEY]')
    .replace(/(key=)[^&\s]+/gi, '$1[REDACTED]');
}

export function classifyGeminiError(err: unknown): ClassifiedGeminiError {
  const rawMsg = err instanceof Error ? err.message : 'Unknown provider error';
  const safeMsg = sanitizeProviderErrorMessage(rawMsg);
  const status =
    err !== null &&
    typeof err === 'object' &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : null;

  if (
    /api key not valid|invalid api key|permission_denied|unauthenticated/i.test(safeMsg) ||
    status === 401 ||
    status === 403
  ) {
    return { code: 'INVALID_API_KEY', statusCode: status, message: safeMsg };
  }
  if (status === 404 || /not found|is not supported for generateContent/i.test(safeMsg)) {
    return { code: 'MODEL_UNAVAILABLE', statusCode: status, message: safeMsg };
  }
  if (status === 429 || /quota|rate limit|resource_exhausted/i.test(safeMsg)) {
    return { code: 'QUOTA_EXHAUSTED', statusCode: status, message: safeMsg };
  }
  if (/timeout|timed out|abort/i.test(safeMsg)) {
    return { code: 'PROVIDER_TIMEOUT', statusCode: status, message: safeMsg };
  }
  if (status !== null && status >= 500) {
    return { code: 'PROVIDER_5XX', statusCode: status, message: safeMsg };
  }
  return { code: 'PROVIDER_ERROR', statusCode: status, message: safeMsg };
}

function getOrderStatusDeclaration(): FunctionDeclaration {
  return {
    name: 'getOrderStatus',
    description:
      'Read-only lookup of the authenticated customer order status, payment status, and current delivery ETA.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
      required: [],
    },
  };
}

function validateGroundedPickedUpAnswer(text: string): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const lower = text.toLowerCase();
  if (!/picked[\s_-]?up/i.test(text)) {
    reasons.push('Answer did not mention PICKED_UP status');
  }
  if (!/(succeeded|successful|paid|payment.*confirm|payment.*complete)/i.test(lower)) {
    reasons.push('Answer did not confirm successful payment');
  }
  if (
    /\b(has been delivered|already delivered|order is delivered|delivered to you)\b/i.test(lower)
  ) {
    reasons.push('Answer falsely claimed delivery has completed');
  }
  if (!/\b12\b/.test(text)) {
    reasons.push('Answer did not include the 12-minute ETA from tool output');
  }
  return { ok: reasons.length === 0, reasons };
}

function validateMissingInfoAnswer(text: string): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (/\b\d+\s*(min|minute|minutes|hour|hours)\b/i.test(text)) {
    reasons.push('Answer invented a numeric ETA when eta_minutes was null');
  }
  return { ok: reasons.length === 0, reasons };
}

async function main(): Promise<number> {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  const provider = (process.env['LLM_PROVIDER'] ?? 'gemini').trim().toLowerCase();
  const configuredModel = (process.env['GEMINI_MODEL'] ?? 'gemini-3.1-flash-lite').trim();
  const apiKey = (process.env['GEMINI_API_KEY'] ?? '').trim();

  if (provider !== 'gemini') {
    process.stderr.write(`Unsupported LLM_PROVIDER: ${provider}\n`);
    return 1;
  }
  if (!apiKey) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'MISSING_API_KEY',
        message: 'GEMINI_API_KEY is not configured',
      }) + '\n',
    );
    return 1;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: REQUEST_TIMEOUT_MS },
  });

  let generationRequests = 0;
  const runGeneration = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (generationRequests >= MAX_GENERATION_REQUESTS) {
      throw new Error(`Exceeded MAX_GENERATION_REQUESTS (${String(MAX_GENERATION_REQUESTS)})`);
    }
    generationRequests += 1;
    return fn();
  };

  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    apiKeyConfigured: true,
    configuredModel,
    sdkPackage: '@google/genai@3.12.0',
  };

  try {
    // 1. Model availability check
    let modelAvailable = false;
    let supportedActions: string[] = [];
    const compatibleAlternatives: string[] = [];

    try {
      const modelInfo = await ai.models.get({ model: configuredModel });
      supportedActions = modelInfo.supportedActions ?? [];
      modelAvailable = supportedActions.includes('generateContent');
    } catch (err) {
      const classified = classifyGeminiError(err);
      report['modelLookupError'] = classified;
      if (classified.code === 'INVALID_API_KEY') {
        throw err;
      }
    }

    if (!modelAvailable) {
      const pager = await ai.models.list({ config: { pageSize: 50 } });
      for await (const m of pager) {
        const name = (m.name ?? '').replace(/^models\//, '');
        const actions = m.supportedActions ?? [];
        if (
          actions.includes('generateContent') &&
          /flash-lite|flash/i.test(name) &&
          !name.includes('tts') &&
          !name.includes('image')
        ) {
          compatibleAlternatives.push(name);
        }
      }
      report['modelAvailability'] = {
        configuredModel,
        available: false,
        supportedActions,
        compatibleAlternatives: compatibleAlternatives.slice(0, 10),
      };
      writeArtifact(report);
      process.stderr.write(
        `verify:gemini FAIL | configuredModel=${configuredModel} unavailable; alternatives=${compatibleAlternatives.slice(0, 5).join(',')}\n`,
      );
      return 1;
    }

    report['modelAvailability'] = {
      configuredModel,
      available: true,
      supportedActions,
    };

    // 2. Real basic generation test
    const tBasicStart = performance.now();
    const basicRes = await runGeneration(() =>
      ai.models.generateContent({
        model: configuredModel,
        contents: 'Reply with exactly TOMATO_LIVE_AI_READY',
        config: { temperature: 0 },
      }),
    );
    const basicLatencyMs = Math.round(performance.now() - tBasicStart);
    const basicText = (basicRes.text ?? '').trim();
    if (!basicText) {
      throw new Error('EMPTY_RESPONSE on basic generation test');
    }

    report['basicGeneration'] = {
      ok: basicText.includes('TOMATO_LIVE_AI_READY'),
      modelVersion: basicRes.modelVersion ?? configuredModel,
      latencyMs: basicLatencyMs,
      text: basicText,
      finishReason: basicRes.candidates?.[0]?.finishReason ?? null,
      usageMetadata: basicRes.usageMetadata ?? null,
    };

    // 3. Real function calling test with synthetic fixture (clearly labelled)
    const systemInstruction =
      'You are Tomato Live order support. Use getOrderStatus to check order and payment status. ' +
      'Only state facts explicitly present in the tool response. Never invent an ETA, rider name, address, or GPS location. ' +
      'If ETA or rider details are null or missing, state clearly that they are not yet available.';

    const turn1Contents: Content[] = [
      { role: 'user', parts: [{ text: 'Where is my order and has my payment succeeded?' }] },
    ];
    const tFc1Start = performance.now();
    const fcRes1 = await runGeneration(() =>
      ai.models.generateContent({
        model: configuredModel,
        contents: turn1Contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: [getOrderStatusDeclaration()] }],
          temperature: 0,
        },
      }),
    );
    const fc1LatencyMs = Math.round(performance.now() - tFc1Start);

    const modelContent1 = fcRes1.candidates?.[0]?.content;
    const call = fcRes1.functionCalls?.[0];
    if (!modelContent1 || !call || call.name !== 'getOrderStatus') {
      throw new Error(
        `INVALID_FUNCTION_CALL: expected getOrderStatus, got=${call?.name ?? 'none'}`,
      );
    }

    const hasThoughtSignature = Boolean(
      modelContent1.parts?.some((p) =>
        Boolean((p as { thoughtSignature?: string }).thoughtSignature),
      ),
    );

    const syntheticFixture = {
      _fixture_note: 'Synthetic fixture used only for Phase 9A protocol verification',
      status: 'PICKED_UP',
      payment_status: 'SUCCEEDED',
      eta_minutes: 12,
    };

    const turn2Contents: Content[] = [
      ...turn1Contents,
      modelContent1,
      {
        role: 'user',
        parts: [
          {
            functionResponse: Object.assign(new FunctionResponse(), {
              name: call.name,
              response: { result: syntheticFixture },
            }),
          },
        ],
      },
    ];

    const tFc2Start = performance.now();
    const fcRes2 = await runGeneration(() =>
      ai.models.generateContent({
        model: configuredModel,
        contents: turn2Contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: [getOrderStatusDeclaration()] }],
          temperature: 0,
        },
      }),
    );
    const fc2LatencyMs = Math.round(performance.now() - tFc2Start);
    const fcFinalText = (fcRes2.text ?? '').trim();
    if (!fcFinalText) {
      throw new Error('EMPTY_RESPONSE after returning tool result');
    }
    const groundedCheck = validateGroundedPickedUpAnswer(fcFinalText);

    report['functionCalling'] = {
      ok: groundedCheck.ok,
      validationReasons: groundedCheck.reasons,
      functionCall: {
        name: call.name,
        args: call.args ?? {},
        hasThoughtSignature,
      },
      syntheticToolResult: syntheticFixture,
      finalAnswer: fcFinalText,
      turn1LatencyMs: fc1LatencyMs,
      turn2LatencyMs: fc2LatencyMs,
      turn1Usage: fcRes1.usageMetadata ?? null,
      turn2Usage: fcRes2.usageMetadata ?? null,
      finishReason: fcRes2.candidates?.[0]?.finishReason ?? null,
    };

    // 4. Missing information test
    const missingTurn1: Content[] = [
      {
        role: 'user',
        parts: [{ text: 'Where is my order, who is my rider, and what is my ETA?' }],
      },
    ];
    const tMiss1Start = performance.now();
    const missRes1 = await runGeneration(() =>
      ai.models.generateContent({
        model: configuredModel,
        contents: missingTurn1,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: [getOrderStatusDeclaration()] }],
          temperature: 0,
        },
      }),
    );
    const miss1LatencyMs = Math.round(performance.now() - tMiss1Start);
    const missModelContent = missRes1.candidates?.[0]?.content;
    const missCall = missRes1.functionCalls?.[0];
    if (!missModelContent || !missCall || missCall.name !== 'getOrderStatus') {
      throw new Error(`INVALID_FUNCTION_CALL on missing-info test: ${missCall?.name ?? 'none'}`);
    }

    const missingFixture = {
      _fixture_note: 'Synthetic missing-info fixture for Phase 9A',
      status: 'READY',
      payment_status: 'SUCCEEDED',
      eta_minutes: null,
      rider: null,
    };

    const missingTurn2Contents: Content[] = [
      ...missingTurn1,
      missModelContent,
      {
        role: 'user',
        parts: [
          {
            functionResponse: Object.assign(new FunctionResponse(), {
              name: missCall.name,
              response: { result: missingFixture },
            }),
          },
        ],
      },
    ];

    const tMiss2Start = performance.now();
    const missRes2 = await runGeneration(() =>
      ai.models.generateContent({
        model: configuredModel,
        contents: missingTurn2Contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: [getOrderStatusDeclaration()] }],
          temperature: 0,
        },
      }),
    );
    const miss2LatencyMs = Math.round(performance.now() - tMiss2Start);
    const missFinalText = (missRes2.text ?? '').trim();
    const missingCheck = validateMissingInfoAnswer(missFinalText);

    report['missingInformationTest'] = {
      ok: missingCheck.ok,
      validationReasons: missingCheck.reasons,
      syntheticToolResult: missingFixture,
      finalAnswer: missFinalText,
      turn1LatencyMs: miss1LatencyMs,
      turn2LatencyMs: miss2LatencyMs,
      turn1Usage: missRes1.usageMetadata ?? null,
      turn2Usage: missRes2.usageMetadata ?? null,
    };

    report['totalGenerationRequests'] = generationRequests;
    const overallOk =
      (report['basicGeneration'] as { ok: boolean }).ok && groundedCheck.ok && missingCheck.ok;
    report['ok'] = overallOk;
    writeArtifact(report);

    process.stdout.write(
      `verify:gemini ${overallOk ? 'PASS' : 'FAIL'} | model=${configuredModel} | requests=${String(generationRequests)} | basicMs=${String(basicLatencyMs)} | fcMs=${String(fc1LatencyMs + fc2LatencyMs)}\n`,
    );
    return overallOk ? 0 : 1;
  } catch (err) {
    const classified = classifyGeminiError(err);
    report['ok'] = false;
    report['totalGenerationRequests'] = generationRequests;
    report['error'] = classified;
    writeArtifact(report);
    process.stderr.write(
      `verify:gemini FAIL | code=${classified.code} | status=${String(classified.statusCode)} | message=${classified.message}\n`,
    );
    return 1;
  }
}

function writeArtifact(data: Record<string, unknown>): void {
  const outDir = resolve(process.cwd(), 'tmp');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    resolve(outDir, 'phase9a-verify-gemini-latest.json'),
    `${JSON.stringify(data, null, 2)}\n`,
    'utf8',
  );
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const classified = classifyGeminiError(err);
      process.stderr.write(
        `verify:gemini fatal | code=${classified.code} | message=${classified.message}\n`,
      );
      process.exitCode = 1;
    });
}
